"""Local-weights-only Marian source-context candidate comparison.

No worker/backend registration or service changes. Real MT timings are separate
from an explicitly simulated text-arrival schedule. No audio, E2E latency or
automatic semantic acceptance is produced. Run neural calls only in the
operator's separately authorized bounded CPU comparison window.
"""
from __future__ import annotations

import argparse
import json
import math
import os
from pathlib import Path
import re
import time

from . import benchmark as common
from . import mt_benchmark as baseline
from .hardware_probe import GpuSampler, package_versions, probe_hardware
from .tts_benchmark import GpuEvidence, failure
from .streaming_mt import ASRDelta, BEAM_SIZE, MTScope, SentenceMTContext


SCHEMA = 'emergmesh.mt-context-benchmark.v1'
MODES = ('whole_text', 'sentence_context')
# New original test texts are released as CC0-1.0. They are structural/meaning
# probes, not translated references, recorded speech or measured ASR chunks.
BOUNDARY_FIXTURES = (
    ('en-boundary-numbers', 'en', 'uk',
     ('Dr. Smith has 3.', '14 units. Is that correct?! Please do not start.')),
    ('ru-boundary-abbreviation', 'ru', 'en',
     ('Рис. 2 показывает значение 3,14.', ' Не начинайте! Вы меня слышите?')),
    ('uk-boundary-time', 'uk', 'en',
     ('Проф. Коваленко прийде о 12:30.', ' Ви мене чуєте? Не починайте!')),
)


class ScheduleClock:
    """Virtual text schedule; explicitly not a capture/playback clock."""
    def __init__(self): self.value = 0.
    def __call__(self): return self.value


def build_cases(texts, *, include_observed=False, fleurs=None, include_boundaries=False, pairs=None):
    original, experiments, provenance = baseline.build_cases(texts,
        include_diagnostics=include_observed, fleurs_path=fleurs)
    cases = [dict(row, chunks=(row['text'],), joiners=('',))
             for row in original if row['group'] == 'fixed_cc0']
    for row in experiments:
        text = ' '.join(row['chunks'])
        cases.append({'id': row['id'], 'language': row['language'], 'target': row['target'],
            'text': text, 'text_sha256': common.sha256(text.encode()), 'chunks': row['chunks'],
            'joiners': tuple('' if i == 0 else ' ' for i in range(len(row['chunks']))),
            'group': 'observed_asr_chunks', 'provenance': row['provenance'],
            'translation_reference': None})
    if include_boundaries:
        for identifier, source, target, chunks in BOUNDARY_FIXTURES:
            text = ''.join(chunks)
            cases.append({'id': identifier, 'language': source, 'target': target, 'text': text,
                'text_sha256': common.sha256(text.encode()), 'chunks': chunks, 'joiners': tuple('' for _ in chunks),
                'group': 'original_boundary_fixture',
                'provenance': {'kind': 'original_project_test_text', 'license': 'CC0-1.0',
                               'recorded_audio': False, 'measured_asr_boundary': False},
                'translation_reference': None})
    selected = set(pairs or baseline.PAIRS)
    if not selected or selected - baseline.PAIRS:
        raise ValueError('only the existing six direct language pairs are supported')
    return [case for case in cases if case['language'] + ':' + case['target'] in selected], provenance


def lexical_target_diagnostics(text, language):
    """Observations only; does not execute or certify the Holos frontend."""
    return {'digits_present': bool(re.search(r'\d', text)),
            'latin_letters_present': bool(re.search(r'[A-Za-z]', text)),
            'question_mark_present': '?' in text, 'exclamation_mark_present': '!' in text,
            'holos_uk_known_lexical_conflict': language == 'uk' and bool(re.search(r'\d|[A-Za-z]', text)),
            'full_tts_frontend_exercised': False, 'linguistic_quality_score': None}


def sentence_context(case, perform, *, hop_seconds=.6, previews=False):
    """Run actual native callbacks, with separately labeled virtual arrivals."""
    clock = ScheduleClock()
    context = SentenceMTContext(MTScope(case['id'], 'incoming', 0, case['language'], case['target']), clock=clock)
    commits, preview_rows, native_costs = [], [], []
    next_call = 0
    role = 'source_unit'
    def translate(text, source, target):
        nonlocal next_call
        selected = dict(case, id=case['id'] + '-request-' + str(next_call), text=text,
                        text_sha256=common.sha256(text.encode()), language=source, target=target)
        result = perform(selected, BEAM_SIZE, (), role)
        next_call += 1
        if result['status'] != 'ok':
            raise RuntimeError('native context translation failed; no successful comparison claimed')
        count, limit = result.get('output_token_count'), result.get('decoder_limit_tokens')
        if type(count) is int and type(limit) is int and count >= limit:
            raise RuntimeError('native decoder reached its token limit; refuse potentially truncated audio commit')
        native_costs.append({'role': role, 'total_translation_ms': result.get('total_translation_ms'),
                             'native_translate_ms': result.get('native_translate_ms')})
        return result['output_text']
    for index, chunk in enumerate(case['chunks']):
        clock.value = index * hop_seconds
        context.push(ASRDelta(index, chunk, case['language'], joiner=case['joiners'][index],
                              utterance_end=index == len(case['chunks'])-1))
        role = 'source_unit'
        while (prepared := context.prepare_next(translate)) is not None:
            commit = context.claim_for_tts(prepared, expected_scope=context.scope)
            unit = prepared.unit
            commits.append({'number': unit.number, 'source_text': unit.text,
                'source_sha256': common.sha256(unit.text.encode()),
                'character_start': unit.character_start, 'character_end': unit.character_end,
                'source_sequences': list(unit.source_sequences),
                'source_span_precision': 'text_only_no_audio_timestamps',
                'boundary_reason': unit.boundary_reason, 'incomplete_source_risk': unit.incomplete_source_risk,
                'source_question': unit.question, 'source_exclamation': unit.exclamation,
                'translated_text': prepared.translated_text,
                'translation_callback_ms': prepared.translation_ms,
                'simulated_text_buffer_wait_ms': (unit.boundary_available_at-unit.first_received_at)*1000,
                'claim_policy': commit.delivery_contract, 'audio_forwarded': False,
                'target_diagnostics': lexical_target_diagnostics(prepared.translated_text, case['target'])})
        if previews and index < len(case['chunks'])-1:
            role = 'uncommitted_preview'
            preview = context.preview(translate)
            if preview is not None:
                preview_rows.append({'revision': preview.revision, 'source_text': preview.source_text,
                                     'translated_text': preview.translated_text, 'playable': False})
    # Idempotent explicit drain cannot duplicate the last source unit.
    context.finish()
    if context.prepare_next(translate) is not None or context.status()['pending_characters']:
        raise AssertionError('candidate left unreported source after final input')
    compact = lambda value: re.sub(r'\s', '', value)
    dispatched = ''.join(row['source_text'] for row in commits)
    exact = compact(dispatched) == compact(case['text'])
    if not exact:
        raise AssertionError('source dispatch changed lexical characters')
    joined = ' '.join(row['translated_text'] for row in commits)
    return {'status': 'ok', 'mode': 'sentence_context', 'joined_translation': joined,
        'source_units': commits, 'source_dispatch_ignoring_whitespace_exact': exact,
        'source_dispatch_is_not_translated_meaning_coverage': True,
        'uncommitted_previews': preview_rows, 'source_unit_count': len(commits),
        'explicit_incomplete_flushes': sum(row['incomplete_source_risk'] for row in commits),
        'buffering_clock': 'simulated_text_arrivals_not_recording_or_live_audio',
        'text_hop_seconds': hop_seconds, 'forced_target_prefix_used': False,
        'automatic_partial_commit': False, 'audio_generated': False,
        'semantic_acceptance': 'manual_comparison_required', 'quality_score': None,
        'end_to_end_latency_ms': None, 'code_switch_quality_verified': False,
        'target_diagnostics': lexical_target_diagnostics(joined, case['target']),
        'native_costs': native_costs,
        'total_actual_mt_ms_including_optional_previews': (
            sum(row['total_translation_ms'] for row in native_costs)
            if native_costs and all(type(row['total_translation_ms']) in (int,float)
                                   for row in native_costs) else None)}


def run(args):
    cases, provenance = build_cases(args.texts, include_observed=args.include_observed,
        fleurs=args.fleurs_manifest, include_boundaries=args.include_boundaries, pairs=args.pairs)
    comparisons_per_repeat = len(cases)*2 + sum(case['group']=='observed_asr_chunks' for case in cases)*2
    plan = {'cases': len(cases), 'pairs': sorted({c['language']+':'+c['target'] for c in cases}),
        'beam': BEAM_SIZE, 'modes': list(MODES), 'repetitions': args.repetitions,
        'comparisons_per_repetition': comparisons_per_repeat,
        'observed_chunks_additional_modes': ['stateless_deltas','cumulative_forced_prefix'],
        'provenance': provenance, 'runtime_profile_changed': False, 'gpu_models_loaded': False,
        'preview_diagnostics': args.preview_diagnostics, 'text_hop_seconds': args.text_hop_seconds,
        'text_arrivals_are_simulated': True, 'audio_generated': False, 'end_to_end_latency_ms': None}
    if args.plan:
        print(json.dumps(plan, ensure_ascii=False))
        return 0
    os.umask(0o077)
    out = Path(args.out).expanduser().resolve()
    out.mkdir(parents=True, exist_ok=False)
    log = common.JsonlWriter(out/'measurements.jsonl')
    def emit(event, **fields): log.emit(event, schema=SCHEMA, **fields)
    started, failed, sampler, gpu = time.monotonic(), False, None, None
    summaries, calls = [], []
    try:
        os.environ.update(HF_HUB_OFFLINE='1', TRANSFORMERS_OFFLINE='1', HF_HUB_DISABLE_TELEMETRY='1')
        emit('run_start', **plan, resource_limit='external3GiB_CPU2_runtime300s_supervisor_required',
             cooperative_deadline_only=True, source_hashes={p.name:common.sha256(p.read_bytes()) for p in
                (Path(__file__),Path(__file__).with_name('streaming_mt.py'),Path(baseline.__file__))},
             semantic_acceptance='not_evaluated')
        specs, config_evidence = baseline.model_specs(args)
        specs = {key:value for key,value in specs.items() if key in plan['pairs']}
        emit('inputs', cases=cases, **config_evidence, inventories=baseline.inventories(specs),
             packages=package_versions(include_all=True), hardware=probe_hardware(False),
             model_device='cpu', requested_compute_type='int8',
             gpu_scope='whole_device_sampling_includes_other_services_no_MT_gpu_allocation_claim')
        gpu = GpuEvidence(emit)
        with GpuSampler(gpu.sample,args.gpu_interval) as sampler:
            gpu.begin('model_load'); begin=time.monotonic_ns()
            try: engine=baseline.MarianResident(specs,args)
            except Exception as error:
                emit('model_load',status='failed',elapsed_ms=(time.monotonic_ns()-begin)/1e6,
                     error=failure(error),observed_gpu_peaks=gpu.finish()); raise
            emit('model_load',status='ok',elapsed_ms=(time.monotonic_ns()-begin)/1e6,
                 individual_loads=engine.loads,resident_models=len(engine.loads),observed_gpu_peaks=gpu.finish())
            serial=0
            def perform(case, beam=BEAM_SIZE, prefix=(), role='source_unit', *, phase='warm', mode='candidate'):
                nonlocal serial
                if time.monotonic()-started>args.max_seconds:
                    raise TimeoutError('MT context between-call deadline reached')
                identifier=f'{phase}-{serial}-{case["id"]}';serial+=1
                emit('native_request_start',measurement_id=identifier,role=role,mode=mode,phase=phase)
                gpu.begin(identifier)
                result=baseline.measure(engine,case,beam,forced_tokens=prefix)
                peaks=gpu.finish()
                emit('native_measurement',measurement_id=identifier,case_id=case['id'],role=role,mode=mode,phase=phase,
                     source_language=case['language'],target_language=case['target'],source_text=case['text'],
                     source_text_sha256=case['text_sha256'],beam=beam,observed_gpu_peaks=peaks,**result)
                calls.append({'phase':phase,'mode':mode,'role':role,'status':result['status'],
                              'translation_ms':result['total_translation_ms']})
                if result['status']!='ok':raise RuntimeError('native MT failed; stop before reuse')
                return result
            first={}
            for case in cases:first.setdefault(case['language']+':'+case['target'],case)
            for case in first.values():
                perform(case,role='whole_source',phase='cold_first_inference')
                for _ in range(args.warmup):perform(case,role='whole_source',phase='warmup')
            for repetition in range(args.repetitions):
                for case in cases:
                    result=perform(case,role='whole_source',mode='whole_text')
                    row={'case_id':case['id'],'group':case['group'],'repetition':repetition,
                        'mode':'whole_text','joined_translation':result['output_text'],
                        'total_translation_ms':result['total_translation_ms'],'status':result['status'],
                        'target_diagnostics':lexical_target_diagnostics(result['output_text'],case['target']),
                        'semantic_acceptance':'manual_comparison_required','quality_score':None,'end_to_end_latency_ms':None}
                    emit('comparison',**row);summaries.append(row)
                    def contextual(selected,beam,prefix,role):
                        return perform(selected,beam,prefix,role,mode='sentence_context')
                    row=dict(case_id=case['id'],group=case['group'],repetition=repetition,
                             **sentence_context(case,contextual,hop_seconds=args.text_hop_seconds,
                                                previews=args.preview_diagnostics))
                    emit('comparison',**row);summaries.append(row)
                    if case['group']=='observed_asr_chunks':
                        experiment={'id':case['id'],'language':case['language'],'target':case['target'],
                                    'chunks':case['chunks'],'provenance':case['provenance']}
                        for mode in ('stateless_deltas','cumulative_forced_prefix'):
                            def previous(selected,beam,prefix,index):
                                return perform(selected,beam,prefix,'legacy_fragment_'+str(index),mode=mode)
                            row=dict(case_id=case['id'],group=case['group'],repetition=repetition,
                                     **baseline.compare_incremental(engine,experiment,BEAM_SIZE,mode,previous))
                            emit('comparison',**row);summaries.append(row)
        if sampler.failure:raise RuntimeError('GPU telemetry sampler failed; inspect recorded sampling error')
    except BaseException as error:
        failed=True;emit('run_error',error=failure(error))
    finally:
        summary={'completed':not failed,'completed_comparisons':len(summaries),
            'expected_comparisons':comparisons_per_repeat*args.repetitions,
            'native_call_count':len(calls),'native_failures':sum(row['status']!='ok' for row in calls),
            'semantic_acceptance':'not_evaluated','quality_score':None,'bleu':None,
            'candidate_integrated_into_worker':False,'runtime_profile_changed':False,
            'audio_generated':False,'end_to_end_latency_ms':None,
            'simulated_buffering_not_combined_with_native_time':True,
            'elapsed_wall_seconds':time.monotonic()-started}
        if summary['completed_comparisons']!=summary['expected_comparisons']:summary['completed']=False;failed=True
        emit('summary',**summary)
        if gpu is not None:emit('gpu_summary',devices=list(gpu.all_peaks.values()),memory_pooling_assumed=False,
                               sampling_error=sampler.failure if sampler else None)
        log.close();(out/'summary.json').write_text(json.dumps(summary,ensure_ascii=False,indent=2)+'\n')
    return 1 if failed else 0


def main(argv=None):
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config')
    parser.add_argument('--texts',default=str(baseline.HERE/'corpus/tts_fixed/manifest.json'))
    parser.add_argument('--fleurs-manifest',default=str(baseline.HERE/'corpus/fleurs_smoke/manifest.json'))
    parser.add_argument('--include-observed',action='store_true')
    parser.add_argument('--include-boundaries',action='store_true')
    parser.add_argument('--preview-diagnostics',action='store_true')
    parser.add_argument('--pairs',nargs='+',choices=sorted(baseline.PAIRS))
    parser.add_argument('--cpu-threads',type=int,default=2)
    parser.add_argument('--warmup',type=int,default=1)
    parser.add_argument('--repetitions',type=int,default=1)
    parser.add_argument('--text-hop-seconds',type=float,default=.6)
    parser.add_argument('--gpu-interval',type=float,default=.25)
    parser.add_argument('--max-seconds',type=int,default=300)
    parser.add_argument('--out')
    parser.add_argument('--plan',action='store_true')
    args=parser.parse_args(argv)
    args.backend,args.device,args.compute_type='marian','cpu','int8'
    if (not 1<=args.cpu_threads<=4 or not 0<=args.warmup<=3 or not 1<=args.repetitions<=3
            or not math.isfinite(args.text_hop_seconds) or not .1<=args.text_hop_seconds<=2
            or not math.isfinite(args.gpu_interval) or not .1<=args.gpu_interval<=10
            or not 10<=args.max_seconds<=1800 or (args.pairs and len(args.pairs)!=len(set(args.pairs)))):
        parser.error('candidate comparison settings exceed bounded budgets')
    if not args.plan and (not args.config or not args.out):parser.error('--config and NEW --out are required for native runs')
    return run(args)


if __name__=='__main__':raise SystemExit(main())
