"""MT benchmark contract tests using stubs; no model, GPU or translation claims."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import redirect_stdout
import io
import json
from pathlib import Path
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest import mock

from labs.voice_translation import mt_benchmark as b


class Tokenizer:
    eos_token = '</s>'
    lang_code_to_token = {'ru': '__ru__', 'uk': '__uk__', 'en': '__en__'}

    def __init__(self):
        self.src_lang = 'en'

    def encode(self, text, add_special_tokens=True):
        assert add_special_tokens
        return ['source:' + self.src_lang, text, self.eos_token]

    def convert_ids_to_tokens(self, ids):
        return list(ids)

    def convert_tokens_to_ids(self, tokens):
        return list(tokens)

    def decode(self, tokens, skip_special_tokens=True):
        assert skip_special_tokens
        return ' '.join(token for token in tokens if token != self.eos_token)


class Translator:
    def __init__(self, extension=('new', '</s>')):
        self.calls, self.extension = [], extension

    def translate_batch(self, sources, **kwargs):
        self.calls.append((sources, kwargs))
        prefix = kwargs.get('target_prefix', [[]])[0]
        return [SimpleNamespace(hypotheses=[[*prefix, *self.extension]])]


class CorpusTests(unittest.TestCase):
    def test_fixed_corpus_has_eighteen_cases_and_no_invented_translation_gold(self):
        cases, experiments, evidence = b.build_cases(b.HERE / 'corpus/tts_fixed/manifest.json')
        self.assertEqual(len(cases), 18)
        self.assertEqual(experiments, [])
        self.assertEqual({row['language'] + ':' + row['target'] for row in cases}, b.PAIRS)
        for pair in b.PAIRS:
            self.assertEqual(sum(row['language'] + ':' + row['target'] == pair for row in cases), 3)
        self.assertTrue(all(row['translation_reference'] is None for row in cases))
        self.assertTrue(all(row['provenance']['license']['id'] == 'CC0-1.0' for row in cases))

    def test_diagnostics_preserve_source_provenance_and_actual_observed_chunks(self):
        cases, experiments, evidence = b.build_cases(b.HERE / 'corpus/tts_fixed/manifest.json',
                                                     include_diagnostics=True)
        self.assertEqual(len(cases), 22)
        self.assertEqual(len(experiments), 2)
        self.assertIn('fleurs_manifest_sha256', evidence)
        prefix = next(row for row in cases if row['id'] == 'however-observed_prefix')
        full = next(row for row in cases if row['id'] == 'however-full_source_reference')
        self.assertEqual(prefix['text'], 'However...')
        self.assertTrue(full['text'].startswith('However, due to the slow communication channels'))
        self.assertEqual(prefix['provenance']['license'], 'CC-BY-4.0')
        self.assertEqual(experiments[1]['chunks'], ('Во всех научных', 'вопросах, включая психологию,'))

    def test_plan_never_imports_models_or_probes_hardware(self):
        with mock.patch.object(b, 'model_specs', side_effect=AssertionError('model path access')), \
             mock.patch.object(b, 'probe_hardware', side_effect=AssertionError('hardware call')), \
             mock.patch.object(b, 'GpuSampler', side_effect=AssertionError('GPU call')), \
             redirect_stdout(io.StringIO()) as output:
            self.assertEqual(b.main(['--backend', 'm2m100', '--plan', '--include-diagnostics']), 0)
        plan = json.loads(output.getvalue())
        self.assertEqual(plan['expected_warm_measurements'], 44)
        self.assertFalse(plan['runtime_profile_changed'])
        self.assertIsNone(plan['end_to_end_latency_ms'])


class PrefixTests(unittest.TestCase):
    def test_m2m_target_prefix_and_eos_handling_match_official_ct2_contract(self):
        tokenizer, model = Tokenizer(), Translator()
        tokenizer.src_lang = 'ru'
        result = b.translate_call(tokenizer, model, 'test input', 4,
                                  language_token='__uk__', forced_tokens=['already'])
        source, options = model.calls[0]
        self.assertEqual(source[0][0], 'source:ru')
        self.assertEqual(options['target_prefix'], [['__uk__', 'already']])
        self.assertFalse(options['asynchronous'])
        self.assertEqual(options['beam_size'], 4)
        self.assertEqual(result['target_tokens'], ['already', 'new'])
        self.assertEqual(result['new_target_tokens'], ['new'])
        self.assertEqual(result['output_text'], 'already new')
        self.assertNotIn('__uk__', result['target_tokens'])
        self.assertEqual(result['end_tokens_removed_from_reusable_prefix'], 1)

    def test_wrong_returned_language_prefix_is_rejected_not_blindly_removed(self):
        class WrongModel:
            def translate_batch(self, *_args, **_kwargs):
                return [SimpleNamespace(hypotheses=[['__ru__', 'incorrect language']])]
        with self.assertRaisesRegex(ValueError, 'exact forced target prefix'):
            b.translate_call(Tokenizer(), WrongModel(), 'input', 1, language_token='__uk__')

    def test_forced_eos_or_excessive_prefix_fails_before_native_model_call(self):
        model = Translator()
        for prefix in (['</s>'], ['token'] * 129):
            with self.subTest(prefix_length=len(prefix)), self.assertRaises(ValueError):
                b.translate_call(Tokenizer(), model, 'input', 1, forced_tokens=prefix)
        self.assertEqual(model.calls, [])

    def test_cumulative_experiment_reuses_exact_tokens_without_eos_and_decodes_whole_result(self):
        seen = []
        tokenizer = Tokenizer()

        class Model:
            def translate_batch(self, sources, **options):
                prefix = options.get('target_prefix', [[]])[0]
                seen.append((sources[0][1], list(prefix)))
                extension = ['questions,', 'including', 'psychology'] if prefix else ['All', 'scientific']
                return [SimpleNamespace(hypotheses=[[*prefix, *extension, '</s>']])]

        model = Model()
        experiment = dict(b.EXPERIMENTS[1], provenance={'kind': 'synthetic_contract_test'})
        def perform(case, beam, prefix, index):
            return dict(b.translate_call(tokenizer, model, case['text'], beam, forced_tokens=prefix), status='ok')
        result = b.compare_incremental(None, experiment, 1, 'cumulative_forced_prefix', perform)
        self.assertEqual(seen, [('Во всех научных', []),
                               ('Во всех научных вопросах, включая психологию,', ['All', 'scientific'])])
        self.assertEqual(result['joined_translation'], 'All scientific questions, including psychology')
        self.assertFalse(result['earlier_target_tokens_can_be_retracted'])
        self.assertIsNone(result['quality_score'])


class SharedModelTests(unittest.TestCase):
    def test_m2m_loads_one_model_and_tokenizer_for_all_six_pairs(self):
        tokenizer, translator = Tokenizer(), Translator()
        tokenizer_class = SimpleNamespace(from_pretrained=mock.Mock(return_value=tokenizer))
        translator_factory = mock.Mock(return_value=translator)
        args = SimpleNamespace(device='cpu', device_index=0, compute_type='int8', cpu_threads=2)
        with mock.patch.dict('sys.modules', {'ctranslate2': SimpleNamespace(Translator=translator_factory),
                                             'transformers': SimpleNamespace(M2M100Tokenizer=tokenizer_class)}):
            engine = b.M2MResident({'shared': {'model_path': '/fixture/ct2', 'tokenizer_path': '/fixture/source'}}, args)
            for pair in sorted(b.PAIRS):
                source, target = pair.split(':')
                engine.translate({'language': source, 'target': target, 'text': 'fixture'}, 1)
        self.assertEqual(translator_factory.call_count, 1)
        self.assertEqual(tokenizer_class.from_pretrained.call_count, 1)
        self.assertTrue(tokenizer_class.from_pretrained.call_args.kwargs['local_files_only'])
        self.assertFalse(tokenizer_class.from_pretrained.call_args.kwargs['trust_remote_code'])
        self.assertEqual(len(translator.calls), 6)
        for (sources, kwargs), pair in zip(translator.calls, sorted(b.PAIRS)):
            source, target = pair.split(':')
            self.assertEqual(sources[0][0], 'source:' + source)
            self.assertEqual(kwargs['target_prefix'][0][0], '__' + target + '__')

    def test_shared_tokenizer_cannot_change_source_language_during_another_translation(self):
        entered, release = threading.Event(), threading.Event()
        tokenizer = Tokenizer()

        class BlockingModel(Translator):
            def translate_batch(self, sources, **kwargs):
                if sources[0][0] == 'source:ru':
                    entered.set()
                    release.wait(2)
                    if tokenizer.src_lang != 'ru':
                        raise RuntimeError('source language raced with another call')
                return super().translate_batch(sources, **kwargs)

        engine = b.M2MResident.__new__(b.M2MResident)
        engine.lock, engine.tokenizer, engine.model = threading.Lock(), tokenizer, BlockingModel()
        with ThreadPoolExecutor(max_workers=2) as pool:
            first = pool.submit(engine.translate, {'language': 'ru', 'target': 'en', 'text': 'first'}, 1)
            try:
                self.assertTrue(entered.wait(1))
                second = pool.submit(engine.translate, {'language': 'uk', 'target': 'ru', 'text': 'second'}, 4)
                time.sleep(.025)
                self.assertEqual(tokenizer.src_lang, 'ru')
            finally:
                release.set()
            self.assertTrue(first.result(1)['output_text'])
            self.assertTrue(second.result(1)['output_text'])


class RunFailureTests(unittest.TestCase):
    def test_complete_stub_schedule_keeps_fixed_and_incremental_results_separate(self):
        class Engine:
            def __init__(self, *_):
                self.loads = [{'model_key': 'shared', 'elapsed_ms': 0}]
            def model_key(self, case):
                return 'shared'
            def translate(self, case, beam, prefix):
                tokens = list(prefix) + ['fixture-only-output']
                return {'output_text': ' '.join(tokens), 'target_tokens': tokens,
                        'new_target_tokens': ['fixture-only-output'], 'quality_score': None}
        class Sampler:
            failure = None
            def __init__(self, *_):
                pass
            def __enter__(self):
                return self
            def __exit__(self, *_):
                pass
        with tempfile.TemporaryDirectory() as temporary:
            out = Path(temporary) / 'new-run'
            with mock.patch.dict(b.ENGINES, {'m2m100': Engine}), \
                 mock.patch.object(b, 'model_specs', return_value=({}, {'config_sha256': None})), \
                 mock.patch.object(b, 'inventories', return_value=[]), \
                 mock.patch.object(b, 'probe_hardware', return_value={}), \
                 mock.patch.object(b, 'package_versions', return_value={}), \
                 mock.patch.object(b, 'GpuSampler', Sampler):
                rc = b.main(['--backend', 'm2m100', '--out', str(out), '--include-diagnostics'])
            self.assertEqual(rc, 0)
            rows = [json.loads(line) for line in (out / 'measurements.jsonl').read_text().splitlines()]
            measurements = [row for row in rows if row['event'] == 'measurement']
            self.assertEqual(len(measurements), 63)  # 1 cold, 2 beam warmups,44 warm,16 diagnostic steps.
            summary = json.loads((out / 'summary.json').read_text())
            self.assertTrue(summary['completed'])
            self.assertEqual(summary['warm_count'], 44)
            self.assertEqual(summary['incremental_comparisons_completed'], 8)
            self.assertTrue(all(group['n'] == 3 for group in summary['fixed_cc0_groups']))
            self.assertIsNone(summary['bleu'])
            self.assertIsNone(summary['end_to_end_latency_ms'])
            self.assertEqual(summary['semantic_acceptance'], 'manual_comparison_required')

    def test_native_failure_is_recorded_and_cannot_be_a_completed_benchmark(self):
        calls = []
        class Engine:
            def __init__(self, *_):
                self.loads = [{'model_key': 'shared', 'elapsed_ms': 0}]
            def model_key(self, case):
                return 'shared'
            def translate(self, *args):
                calls.append(args)
                raise MemoryError('synthetic native allocation failure')
        class Sampler:
            failure = None
            def __init__(self, *_):
                pass
            def __enter__(self):
                return self
            def __exit__(self, *_):
                pass
        with tempfile.TemporaryDirectory() as temporary:
            out = Path(temporary) / 'new-run'
            with mock.patch.dict(b.ENGINES, {'m2m100': Engine}), \
                 mock.patch.object(b, 'model_specs', return_value=({}, {'config_sha256': None})), \
                 mock.patch.object(b, 'inventories', return_value=[]), \
                 mock.patch.object(b, 'probe_hardware', return_value={}), \
                 mock.patch.object(b, 'package_versions', return_value={}), \
                 mock.patch.object(b, 'GpuSampler', Sampler):
                rc = b.main(['--backend', 'm2m100', '--out', str(out), '--warmup', '0'])
            self.assertEqual(rc, 1)
            self.assertEqual(len(calls), 1)
            rows = [json.loads(line) for line in (out / 'measurements.jsonl').read_text().splitlines()]
            measured = next(row for row in rows if row['event'] == 'measurement')
            self.assertEqual(measured['status'], 'failed')
            self.assertEqual(measured['error']['classification'], 'reported_out_of_memory')
            self.assertIsNone(measured['end_to_end_latency_ms'])
            self.assertFalse(rows[-1]['completed'])
            summary = json.loads((out / 'summary.json').read_text())
            self.assertFalse(summary['completed'])
            self.assertEqual(summary['warm_count'], 0)
            self.assertEqual(summary['expected_warm_count'], 36)
            self.assertIsNone(summary['bleu'])


if __name__ == '__main__':
    unittest.main()
