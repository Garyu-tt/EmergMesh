"""Offline MT stage comparison; never changes the running EmergMesh profile.

Nine licensed CC0 texts are translated into each other language (18 cases),
with beam 1/4 and resident models. Optional diagnostics compare observed short
prefixes with full licensed source text and bounded cumulative-prefix decoding.
No BLEU/reference score is invented. Native calls require an external process
memory/runtime limit; the optional deadline is checked between calls only.

M2M100 prefix API follows CTranslate2 v4.4.0 docs/guides/transformers.md and
Transformers v4.46.3 tokenization_m2m_100.py. One shared tokenizer is mutable;
its src_lang -> encode -> translate -> decode sequence is protected by a lock.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import threading
import time

from . import benchmark as common
from .hardware_probe import GpuSampler, package_versions, probe_hardware
from .tts_benchmark import GpuEvidence, failure, load_texts

SCHEMA = 'emergmesh.mt-benchmark.v1'
LANGUAGES = ('ru', 'uk', 'en')
PAIRS = frozenset(f'{source}:{target}' for source in LANGUAGES for target in LANGUAGES if source != target)
MAX_INPUT_TOKENS = 512
MAX_OUTPUT_TOKENS = 384
MAX_FORCED_TOKENS = 128
HERE = Path(__file__).parent
DEFAULT_M2M = Path('/opt/emergmesh-speech/r02/models/mt/m2m100-418m')
TOKENIZER_FILES = frozenset(('config.json', 'tokenizer_config.json', 'tokenizer.json',
    'special_tokens_map.json', 'added_tokens.json', 'source.spm', 'target.spm',
    'sentencepiece.bpe.model', 'vocab.json', 'emergmesh-source.json'))
PREFIX_API = 'https://raw.githubusercontent.com/OpenNMT/CTranslate2/v4.4.0/docs/guides/transformers.md'

# These are observed ASR outputs, not corrected transcripts or translation gold.
EXPERIMENTS = (
    {'id': 'observed_ru_china', 'language': 'ru', 'target': 'en',
     'sample_id': 'fleurs_ru_1819_10000611681338527501',
     'chunks': ('В древнем Китае использовали', 'уникальный способ обозначения'),
     'observation': '2026-12-18 network-context rerun; observed ASR chunks'},
    {'id': 'observed_ru_scientific', 'language': 'ru', 'target': 'en',
     'sample_id': 'fleurs_ru_1926_10008070632189747443',
     'chunks': ('Во всех научных', 'вопросах, включая психологию,'),
     'observation': '2026-12-18 Windows WASAPI translation pass, parent report; observed ASR chunks'},
)


def build_cases(texts_path, *, include_diagnostics=False, fleurs_path=None):
    manifest_hash, entries = load_texts(Path(texts_path))
    if len(entries) != 9 or any(sum(row['language'] == language for row in entries) != 3 for language in LANGUAGES):
        raise ValueError('the fixed MT comparison requires three texts per RU/UK/EN language')
    if any(row['license']['id'] != 'CC0-1.0' for row in entries):
        raise ValueError('the fixed comparison corpus must retain its CC0 text license')
    cases = []
    for row in entries:
        for target in LANGUAGES:
            if target == row['language']:
                continue
            cases.append({'id': row['id'] + '-to-' + target, 'language': row['language'],
                          'target': target, 'text': row['text'], 'text_sha256': row['sha256'],
                          'group': 'fixed_cc0', 'scenario': row.get('scenario'),
                          'provenance': {'kind': 'licensed_fixed_text', 'text_id': row['id'],
                                         'manifest_sha256': manifest_hash, 'license': row['license']},
                          'translation_reference': None})
    experiments, provenance = [], {'fixed_manifest_sha256': manifest_hash}
    if include_diagnostics:
        path = Path(fleurs_path or HERE / 'corpus/fleurs_smoke/manifest.json').resolve(strict=True)
        raw = common._read_bounded(path, 1024 * 1024)
        document = json.loads(raw)
        if document.get('schema') != 'emergmesh.voice-corpus.v1':
            raise ValueError('diagnostics require the licensed FLEURS source manifest')
        samples = {row['id']: row for row in document['samples']}
        wanted = {item['sample_id'] for item in EXPERIMENTS} | {'fleurs_en_1904_1003119935936341070'}
        references = {}
        for identifier in wanted:
            row = samples[identifier]
            reference = row['reference']
            if common.sha256(reference.encode()) != common._digest(row['reference_sha256'], 'reference hash'):
                raise ValueError('diagnostic source reference hash mismatch')
            consent = row['consent']
            proof_path = common._local_path(path.parent, consent['file'], 'license evidence')
            proof = common._read_bounded(proof_path, 256 * 1024)
            if common.sha256(proof) != common._digest(consent['sha256'], 'license evidence hash'):
                raise ValueError('diagnostic license evidence hash mismatch')
            license_info = json.loads(proof)
            if (consent.get('basis') != 'licensed_dataset' or license_info.get('license') != 'CC-BY-4.0'
                    or row['source'].get('dataset') != 'google/fleurs'):
                raise ValueError('unapproved diagnostic source provenance')
            references[identifier] = (reference, {'kind': 'licensed_dataset_text', 'dataset': 'google/fleurs',
                'sample_id': identifier, 'dataset_revision': row['source']['revision'],
                'source_manifest_sha256': common.sha256(raw), 'reference_sha256': row['reference_sha256'],
                'license': 'CC-BY-4.0', 'license_evidence_sha256': common.sha256(proof),
                'attribution': license_info['attribution'], 'metadata_url': row['source']['metadata_url']})
        diagnostics = (
            ('china', 'fleurs_ru_1819_10000611681338527501', 'ru', 'en', 'В древнем Китае использовали'),
            ('however', 'fleurs_en_1904_1003119935936341070', 'en', 'uk', 'However...'),
        )
        for name, identifier, language, target, prefix in diagnostics:
            reference, origin = references[identifier]
            for variant, text in (('observed_prefix', prefix), ('full_source_reference', reference)):
                cases.append({'id': name + '-' + variant, 'language': language, 'target': target,
                              'text': text, 'text_sha256': common.sha256(text.encode()),
                              'group': 'prefix_full_diagnostic', 'scenario': variant,
                              'provenance': dict(origin, text_variant=variant,
                                  observation='2026-12-18 network-context ASR output' if variant == 'observed_prefix' else None),
                              'translation_reference': None})
        for item in EXPERIMENTS:
            _, origin = references[item['sample_id']]
            experiments.append(dict(item, provenance=dict(origin, kind='observed_ASR_chunks_derived_from_licensed_source',
                                                            observation=item['observation']),
                                    chunk_sha256=[common.sha256(text.encode()) for text in item['chunks']]))
        provenance['fleurs_manifest_sha256'] = common.sha256(raw)
    return cases, experiments, provenance


def local_directory(value, base=None):
    if not isinstance(value, (str, Path)) or '://' in str(value):
        raise ValueError('an existing local model/tokenizer directory is required')
    path = Path(value).expanduser()
    path = (path if path.is_absolute() or base is None else base / path).resolve(strict=True)
    if not path.is_dir():
        raise ValueError('model/tokenizer path is not a directory')
    return path


def model_specs(args):
    if args.backend == 'marian':
        if args.device != 'cpu' or args.compute_type not in (None, 'int8'):
            raise ValueError('this Marian baseline is CPU INT8 only')
        path = Path(args.config).resolve(strict=True)
        raw = common._read_bounded(path, 128 * 1024)
        document = json.loads(raw)
        if document.get('schema') != 'emergmesh.voice.models.v2' or set(document.get('mt', {})) != PAIRS:
            raise ValueError('existing worker config must contain all six direct Marian pairs')
        specs = {}
        for pair, item in document['mt'].items():
            if item.get('device', 'cpu') != 'cpu' or item.get('compute_type', 'int8') != 'int8':
                raise ValueError('Marian comparison config must use CPU INT8')
            specs[pair] = {'model_path': str(local_directory(item['model_path'], path.parent)),
                           'tokenizer_path': str(local_directory(item['tokenizer_path'], path.parent))}
        return specs, {'config_sha256': common.sha256(raw)}
    return {'shared': {'model_path': str(local_directory(args.model_path)),
                       'tokenizer_path': str(local_directory(args.tokenizer_path))}}, {'config_sha256': None}


def inventories(specs):
    """Flat bounded scans; exclude unused Torch checkpoints from tokenizer dirs."""
    seen, records = set(), []
    for spec in specs.values():
        for kind, field in (('ct2_model', 'model_path'), ('tokenizer', 'tokenizer_path')):
            root = Path(spec[field])
            if (kind, root) in seen:
                continue
            seen.add((kind, root))
            children = list(root.iterdir())
            if len(children) > 64:
                raise ValueError('model directory exceeds flat file budget')
            paths = [path for path in children if path.is_file() and
                     (kind == 'ct2_model' or path.name in TOKENIZER_FILES)]
            if not paths or (kind == 'ct2_model' and not (root / 'model.bin').is_file()):
                raise ValueError('missing local model/tokenizer assets')
            files, total = [], 0
            for path in sorted(paths):
                if path.is_symlink():
                    raise ValueError('benchmark model assets must not redirect through symlinks')
                digest, size = hashlib.sha256(), 0
                with path.open('rb') as stream:
                    while block := stream.read(1024 * 1024):
                        size += len(block)
                        total += len(block)
                        if size > 4 * 1024**3 or total > 8 * 1024**3:
                            raise ValueError('MT inventory exceeds byte budget')
                        digest.update(block)
                files.append({'path': path.name, 'bytes': size, 'sha256': digest.hexdigest()})
            records.append({'kind': kind, 'path': str(root), 'files': files, 'total_bytes': total})
    return records


def translate_call(tokenizer, translator, text, beam, *, language_token=None, forced_tokens=()):
    if not isinstance(text, str) or not 1 <= len(text) <= 4000 or beam not in (1, 4):
        raise ValueError('translation text/beam outside benchmark bounds')
    previous = list(forced_tokens)
    if (len(previous) > MAX_FORCED_TOKENS or any(not isinstance(token, str) for token in previous)
            or tokenizer.eos_token in previous):
        raise ValueError('forced lexical prefix exceeds budget or contains EOS')
    started = time.monotonic_ns()
    ids = tokenizer.encode(text, add_special_tokens=True)
    if not 1 <= len(ids) <= MAX_INPUT_TOKENS:
        raise ValueError('input exceeds tokenizer token budget')
    source_tokens = tokenizer.convert_ids_to_tokens(ids)
    prefix = ([language_token] if language_token is not None else []) + previous
    options = dict(beam_size=beam, max_decoding_length=MAX_OUTPUT_TOKENS, asynchronous=False)
    if prefix:
        options['target_prefix'] = [prefix]
    encoded = time.monotonic_ns()
    result = translator.translate_batch([source_tokens], **options)
    translated = time.monotonic_ns()
    hypothesis = list(result[0].hypotheses[0])
    if hypothesis[:len(prefix)] != prefix:
        raise ValueError('model result does not preserve the exact forced target prefix')
    if len(hypothesis) > MAX_OUTPUT_TOKENS + len(prefix) + 2:
        raise ValueError('native decoder exceeded output token budget')
    lexical = hypothesis[1:] if language_token is not None else hypothesis
    end_tokens = lexical.count(tokenizer.eos_token)
    lexical = [token for token in lexical if token != tokenizer.eos_token]
    new_tokens = lexical[len(previous):]
    output = tokenizer.decode(tokenizer.convert_tokens_to_ids(lexical), skip_special_tokens=True).strip()
    new_text = tokenizer.decode(tokenizer.convert_tokens_to_ids(new_tokens), skip_special_tokens=True).strip()
    ended = time.monotonic_ns()
    if not output or len(output) > 16000:
        raise ValueError('model produced empty or oversized translation')
    return {'output_text': output, 'output_sha256': common.sha256(output.encode()),
            'target_tokens': lexical, 'new_target_tokens': new_tokens,
            'new_text_preview': new_text, 'forced_target_prefix': prefix,
            'input_token_count': len(source_tokens), 'output_token_count': len(lexical),
            'end_tokens_removed_from_reusable_prefix': end_tokens,
            'encode_ms': (encoded-started)/1e6, 'native_translate_ms': (translated-encoded)/1e6,
            'decode_ms': (ended-translated)/1e6,
            'decoder_limit_tokens': MAX_OUTPUT_TOKENS,
            'quality_score': None, 'semantic_acceptance': 'not_evaluated'}


class MarianResident:
    def __init__(self, specs, args):
        import ctranslate2
        from transformers import MarianTokenizer
        self.lock, self.models, self.loads = threading.Lock(), {}, []
        for pair, spec in sorted(specs.items()):
            started = time.monotonic_ns()
            tokenizer = MarianTokenizer.from_pretrained(spec['tokenizer_path'], local_files_only=True,
                                                        trust_remote_code=False)
            model = ctranslate2.Translator(spec['model_path'], device='cpu', compute_type='int8',
                                          inter_threads=1, intra_threads=args.cpu_threads)
            self.models[pair] = (tokenizer, model)
            self.loads.append({'model_key': pair, 'elapsed_ms': (time.monotonic_ns()-started)/1e6,
                               'requested_compute_type': 'int8', 'effective_compute_type': getattr(model, 'compute_type', None)})

    def model_key(self, case):
        return case['language'] + ':' + case['target']

    def translate(self, case, beam, forced_tokens=()):
        with self.lock:
            tokenizer, model = self.models[self.model_key(case)]
            return translate_call(tokenizer, model, case['text'], beam, forced_tokens=forced_tokens)


class M2MResident:
    def __init__(self, specs, args):
        import ctranslate2
        from transformers import M2M100Tokenizer
        spec = specs['shared']
        self.lock = threading.Lock()
        started = time.monotonic_ns()
        self.tokenizer = M2M100Tokenizer.from_pretrained(spec['tokenizer_path'], local_files_only=True,
                                                        trust_remote_code=False)
        self.model = ctranslate2.Translator(spec['model_path'], device=args.device,
            device_index=args.device_index, compute_type=args.compute_type or ('int8_float32' if args.device == 'cuda' else 'int8'),
            inter_threads=1, intra_threads=args.cpu_threads)
        self.loads = [{'model_key': 'shared', 'elapsed_ms': (time.monotonic_ns()-started)/1e6,
                       'effective_compute_type': getattr(self.model, 'compute_type', None)}]

    def model_key(self, case):
        return 'shared'

    def translate(self, case, beam, forced_tokens=()):
        if case['language'] not in LANGUAGES or case['target'] not in LANGUAGES:
            raise ValueError('unsupported benchmark language')
        with self.lock:
            self.tokenizer.src_lang = case['language']
            language_token = self.tokenizer.lang_code_to_token[case['target']]
            return translate_call(self.tokenizer, self.model, case['text'], beam,
                                  language_token=language_token, forced_tokens=forced_tokens)


ENGINES = {'marian': MarianResident, 'm2m100': M2MResident}


def measure(engine, case, beam, *, forced_tokens=()):
    started = time.monotonic_ns()
    try:
        values = engine.translate(case, beam, forced_tokens)
    except Exception as exc:
        values = {'status': 'failed', 'error': failure(exc), 'output_text': None, 'quality_score': None}
    else:
        values.update(status='ok', error=None)
    ended = time.monotonic_ns()
    return {**values, 'started_monotonic_ns': started, 'ended_monotonic_ns': ended,
            'total_translation_ms': (ended-started)/1e6,
            'measurement_scope': 'mt_stage_only_including_tokenization_and_decode',
            'end_to_end_latency_ms': None, 'real_audio_path_verified': False}


def compare_incremental(engine, experiment, beam, mode, perform):
    """Bounded two-chunk experiment, never a runtime strategy selection."""
    if mode not in ('stateless_deltas', 'cumulative_forced_prefix'):
        raise ValueError('unknown MT context experiment')
    if (not 1 <= len(experiment['chunks']) <= 4 or
            any(not isinstance(chunk, str) or not 1 <= len(chunk) <= 1000 for chunk in experiment['chunks'])):
        raise ValueError('incremental experiment exceeds text/chunk budget')
    previous, parts, steps = [], [], []
    for index, chunk in enumerate(experiment['chunks']):
        cumulative = ' '.join(experiment['chunks'][:index+1])
        case = {'id': experiment['id'] + '-step-' + str(index), 'language': experiment['language'],
                'target': experiment['target'], 'text': cumulative if mode == 'cumulative_forced_prefix' else chunk,
                'group': 'incremental_diagnostic', 'provenance': experiment['provenance']}
        case['text_sha256'] = common.sha256(case['text'].encode())
        prefix = previous if mode == 'cumulative_forced_prefix' else []
        result = perform(case, beam, prefix, index)
        steps.append(result)
        if result['status'] != 'ok':
            break
        if mode == 'cumulative_forced_prefix':
            previous = result['target_tokens']
        parts.append(result['output_text'])
    complete = len(steps) == len(experiment['chunks']) and all(step['status'] == 'ok' for step in steps)
    return {'status': 'ok' if complete else 'failed', 'mode': mode, 'steps': len(steps),
            'joined_translation': (parts[-1] if mode == 'cumulative_forced_prefix' else ' '.join(parts)) if parts else None,
            'join_method': 'decode complete accumulated target tokens' if mode == 'cumulative_forced_prefix'
                           else 'join independently decoded delta texts with one space',
            'new_text_preview_caveat': 'Decoding token suffix alone can hide a subword boundary; token lists are authoritative.',
            'earlier_target_tokens_can_be_retracted': False, 'quality_score': None,
            'semantic_acceptance': 'manual_comparison_required', 'runtime_profile_changed': False}


def run(args):
    cases, experiments, provenance = build_cases(args.texts, include_diagnostics=args.include_diagnostics,
                                                fleurs_path=args.fleurs_manifest)
    plan = {'backend': args.backend, 'cases_per_beam': len(cases), 'fixed_cc0_cases': 18,
            'beams': args.beams, 'repetitions': args.repetitions,
            'expected_warm_measurements': len(cases)*len(args.beams)*args.repetitions,
            'incremental_experiments': len(experiments), 'runtime_profile_changed': False,
            'device': args.device, 'device_index': args.device_index,
            'compute_type': args.compute_type or ('int8_float32' if args.device == 'cuda' else 'int8'),
            'provenance': provenance, 'end_to_end_latency_ms': None}
    if args.plan:
        print(json.dumps(plan, ensure_ascii=False))
        return 0
    out = Path(args.out).expanduser().resolve()
    out.mkdir(parents=True, exist_ok=False)
    log = common.JsonlWriter(out / 'measurements.jsonl')
    def emit(event, **fields):
        log.emit(event, schema=SCHEMA, **fields)
    failed, sampler, gpu = False, None, None
    warm_results, incremental_completed = [], 0
    begin = time.monotonic()
    try:
        # Offline controls are set before Transformers/CT2 imports. No package or
        # checkpoint is installed and no existing service configuration is read
        # beyond the selected local model paths/configuration hashes.
        os.environ['HF_HUB_OFFLINE'] = '1'
        os.environ['TRANSFORMERS_OFFLINE'] = '1'
        os.environ['HF_HUB_DISABLE_TELEMETRY'] = '1'
        emit('run_start', **plan, warmup_runs_per_resident_model_per_beam=args.warmup,
             source_sha256=common.sha256(Path(__file__).read_bytes()),
             cold_definition='first inference per resident model; prior hash scan warms file cache; CUDA context uncontrolled',
             resource_limits='external process MemoryMax/runtime watchdog required; this CLI changes neither',
             deadline_scope='checked between calls only; native model calls are not safely preempted',
             cuda_visible_devices=os.environ.get('CUDA_VISIBLE_DEVICES'),
             hardware_index_note='runtime device index is remapped by CUDA_VISIBLE_DEVICES; GPU samples retain physical indices',
             acceptance_status='not_evaluated')
        specs, config_evidence = model_specs(args)
        emit('inputs', **config_evidence, inventories=inventories(specs), cases=cases, experiments=experiments,
             packages=package_versions(include_all=True), hardware=probe_hardware(False),
             prefix_api=PREFIX_API, gpu_scope='sampled whole-device values include other processes; no pooled VRAM')
        gpu = GpuEvidence(emit)
        with GpuSampler(gpu.sample, args.gpu_interval) as sampler:
            gpu.begin('model_load')
            started = time.monotonic_ns()
            try:
                engine = ENGINES[args.backend](specs, args)
            except Exception as exc:
                emit('model_load', status='failed', elapsed_ms=(time.monotonic_ns()-started)/1e6,
                     error=failure(exc), observed_gpu_peaks=gpu.finish())
                raise
            emit('model_load', status='ok', elapsed_ms=(time.monotonic_ns()-started)/1e6,
                 resident_models=len(engine.loads), individual_loads=engine.loads, observed_gpu_peaks=gpu.finish())
            def perform(case, beam, prefix=(), *, phase='warm', repetition=0, label=None):
                if time.monotonic()-begin > args.max_seconds:
                    raise TimeoutError('MT run reached its between-call deadline')
                identifier = label or f'{phase}-{repetition}-beam{beam}-{case["id"]}'
                emit('measurement_start', measurement_id=identifier, case_id=case['id'], beam=beam, phase=phase)
                gpu.begin(identifier)
                result = measure(engine, case, beam, forced_tokens=prefix)
                result['observed_gpu_peaks'] = gpu.finish()
                emit('measurement', measurement_id=identifier, case_id=case['id'], group=case['group'],
                     source_language=case['language'], target_language=case['target'],
                     source_text=case['text'], text_sha256=case['text_sha256'], beam=beam,
                     phase=phase, repetition=repetition, **result)
                if result['status'] != 'ok':
                    raise RuntimeError('translation failed; stop before reusing a possibly failed native context')
                if phase == 'warm':
                    warm_results.append({'beam': beam, 'pair': case['language'] + ':' + case['target'],
                                         'group': case['group'], 'elapsed_ms': result['total_translation_ms']})
                return result
            first_cases = {}
            for case in cases:
                first_cases.setdefault(engine.model_key(case), case)
            for case in first_cases.values():
                perform(case, args.beams[0], phase='cold_first_inference')
                for beam in args.beams:
                    for repetition in range(args.warmup):
                        perform(case, beam, phase='warmup', repetition=repetition)
            for repetition in range(args.repetitions):
                for beam in args.beams:
                    for case in cases:
                        perform(case, beam, repetition=repetition)
            for experiment in experiments:
                for beam in args.beams:
                    for mode in ('stateless_deltas', 'cumulative_forced_prefix'):
                        def one_step(case, selected_beam, prefix, index):
                            return perform(case, selected_beam, prefix, phase='incremental_diagnostic',
                                label=f'{experiment["id"]}-beam{beam}-{mode}-step{index}')
                        result = compare_incremental(engine, experiment, beam, mode, one_step)
                        emit('incremental_summary', experiment_id=experiment['id'], beam=beam,
                             provenance=experiment['provenance'], **result)
                        incremental_completed += result['status'] == 'ok'
        failed = bool(sampler.failure)
    except BaseException as exc:
        failed = True
        emit('run_error', error=failure(exc))
    finally:
        groups = []
        for beam in args.beams:
            for pair in sorted(PAIRS):
                rows = [row for row in warm_results if row['beam'] == beam and row['pair'] == pair and row['group'] == 'fixed_cc0']
                timings = [row['elapsed_ms'] for row in rows]
                groups.append({'beam': beam, 'pair': pair, 'n': len(timings),
                               'mt_ms_p50': common.percentile_nearest_rank(timings, 50),
                               'mt_ms_p95': common.percentile_nearest_rank(timings, 95),
                               'small_sample_warning': len(timings) < 20})
        summary = {'completed': not failed, 'warm_count': len(warm_results),
                   'expected_warm_count': plan['expected_warm_measurements'], 'fixed_cc0_groups': groups,
                   'incremental_comparisons_completed': incremental_completed,
                   'expected_incremental_comparisons': len(experiments)*len(args.beams)*2,
                   'percentile_method': 'nearest_rank', 'semantic_acceptance': 'manual_comparison_required',
                   'bleu': None, 'quality_score_reason': 'no translation gold designated for these cases',
                   'end_to_end_latency_ms': None, 'runtime_profile_changed': False}
        emit('summary', **summary)
        if gpu is not None:
            emit('gpu_summary', devices=list(gpu.all_peaks.values()), memory_pooling_assumed=False,
                 sampling_error=sampler.failure if sampler else None)
        emit('run_end', completed=not failed, elapsed_s=time.monotonic()-begin,
             acceptance_status='not_evaluated', runtime_profile_changed=False)
        log.close()
        (out / 'summary.json').write_text(json.dumps(summary, ensure_ascii=False, indent=2)+'\n', encoding='utf-8')
    return 1 if failed else 0


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--backend', choices=('marian', 'm2m100'), required=True)
    parser.add_argument('--config', help='existing worker model JSON, required for Marian run')
    parser.add_argument('--model-path', default=str(DEFAULT_M2M / 'ct2'))
    parser.add_argument('--tokenizer-path', default=str(DEFAULT_M2M / 'source'))
    parser.add_argument('--texts', default=str(HERE / 'corpus/tts_fixed/manifest.json'))
    parser.add_argument('--fleurs-manifest', default=str(HERE / 'corpus/fleurs_smoke/manifest.json'))
    parser.add_argument('--include-diagnostics', action='store_true')
    parser.add_argument('--beams', type=int, nargs='+', choices=(1, 4), default=[1, 4])
    parser.add_argument('--device', choices=('cpu', 'cuda'), default='cpu')
    parser.add_argument('--device-index', type=int, default=0)
    parser.add_argument('--compute-type', choices=('int8', 'int8_float32'))
    parser.add_argument('--cpu-threads', type=int, default=2)
    parser.add_argument('--warmup', type=int, default=1)
    parser.add_argument('--repetitions', type=int, default=1)
    parser.add_argument('--gpu-interval', type=float, default=.25)
    parser.add_argument('--max-seconds', type=int, default=300)
    parser.add_argument('--out', help='NEW private output directory; never overwritten')
    parser.add_argument('--plan', action='store_true', help='corpus/schedule only; no model/hardware/runtime calls')
    args = parser.parse_args(argv)
    if (len(args.beams) != len(set(args.beams)) or not 1 <= args.cpu_threads <= 4
            or not 0 <= args.device_index <= 7 or not 0 <= args.warmup <= 3
            or not 1 <= args.repetitions <= 3 or not math.isfinite(args.gpu_interval)
            or not .1 <= args.gpu_interval <= 10 or not 10 <= args.max_seconds <= 1800):
        parser.error('benchmark settings outside bounded budgets or duplicate beam values')
    if args.backend == 'marian' and (args.device != 'cpu' or args.compute_type not in (None, 'int8')):
        parser.error('Marian comparison requires CPU INT8')
    if not args.plan and (not args.out or (args.backend == 'marian' and not args.config)):
        parser.error('--out and, for Marian, --config are required unless --plan')
    return run(args)


if __name__ == '__main__':
    raise SystemExit(main())
