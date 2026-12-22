from contextlib import nullcontext
import json
from pathlib import Path
import re
from types import SimpleNamespace
import tempfile
import unittest
from unittest.mock import patch

from labs.voice_translation import holos_frontend as front
from labs.voice_translation.deploy import bootstrap_holos_frontend as deployment


class Token:
    def __init__(self, text, begin, end, feats=None):
        self.text, self.start_char, self.end_char, self.feats = text, begin, end, feats
    def to_dict(self):
        return [{'text': self.text, 'upos': 'NOUN', 'feats': self.feats}]


def tokenize(text, *, abbreviation=False):
    tokens = [Token(m.group(), m.start(), m.end(), 'Abbr=Yes' if abbreviation else None)
              for m in re.finditer(r"[^\W\d_]+(?:['\u0301][^\W\d_]*)*|[^\w\s]", text)]
    return SimpleNamespace(iter_tokens=lambda: iter(tokens))


def engine(*, nlp=tokenize, lookup=None, accentor=None, phonemizer=None, vocabulary=None):
    accents = {'Вітаю': [4], 'друже': [3], 'Київ': [2], 'Дякую': [2]}
    return front.UkrainianTextEngine(
        nlp=nlp, find_accents=lookup or (lambda trie, item: accents.get(item['text'], [])),
        accentor=accentor or SimpleNamespace(process=lambda text, mode: text),
        phonemizer=phonemizer or (lambda text, **kwargs: 'pa!'),
        dictionary=set(accents), vocabulary=vocabulary, inference_context=nullcontext)


class FrontendTests(unittest.TestCase):
    def test_fixed_language_and_symbol_contract_before_nlp(self):
        calls = []
        value = engine(nlp=lambda text: calls.append(text))
        for language, text, reason in (
                ('ru', 'Привет, как дела?', 'unsupported_language'),
                ('en', 'Hello, how are you?', 'unsupported_language'),
                ('uk', 'Це test.', 'unsupported_input_symbols'),
                ('uk', 'Вітаю через 5 хвилин.', 'numeric_verbalization_unsupported'),
                ('uk', 'Це ы.', 'unsupported_input_symbols'),
                ('uk', 'Вітаю\u202e', 'unsupported_input_symbols'),
                ('uk', 'Вітаю\ud800', 'invalid_unicode')):
            with self.subTest(language=language, text=repr(text)):
                with self.assertRaises(front.FrontendError) as found:
                    value.convert(text, language)
                self.assertEqual(found.exception.code, reason)
                self.assertNotIn(text, str(found.exception))
        self.assertEqual(calls, [])

    def test_normalization_and_fixed_ukraine_text_preserve_punctuation(self):
        normalized, diagnostics = front.normalize_input('  П’я́ть\nхвили́н… ')
        self.assertEqual(normalized, "П'я́ть хвили́н...")
        self.assertEqual(diagnostics['normalizations']['U+2019'], 1)
        observed = []
        value = engine(phonemizer=lambda text, **kw: observed.append((text, kw)) or 'pa!')
        result = value.convert('Вітаю, друже!', 'uk')
        self.assertEqual(result.stressed_text, 'Віта́ю, дру́же!')
        self.assertEqual(observed, [('Віта́ю, дру́же!', {'check_accent': False})])
        self.assertEqual(result.diagnostics['dictionary_words'], 2)
        self.assertEqual(result.diagnostics['fallback_words'], 0)
        self.assertFalse(result.diagnostics['language_identification'])
        self.assertFalse(result.diagnostics['model_vocabulary_checked'])

    def test_explicit_stress_preserved_without_dictionary_or_fallback(self):
        def unexpected(*args, **kwargs):
            self.fail('explicit stress must not invoke stress inference')
        observed = []
        value = engine(lookup=unexpected,
                       accentor=SimpleNamespace(process=unexpected),
                       phonemizer=lambda text, **kw: observed.append(text) or 'pa!')
        result = value.convert('Віта́ю, дру́же!')
        self.assertEqual(result.stressed_text, 'Віта́ю, дру́же!')
        self.assertEqual(observed, ['Віта́ю, дру́же!'])
        self.assertEqual(result.diagnostics['explicit_stress_words'], 2)
        self.assertEqual(result.diagnostics['dictionary_words'], 0)
        self.assertEqual(result.diagnostics['fallback_words'], 0)

    def test_bad_fallback_cannot_change_wording_or_silently_leave_stress(self):
        cases = [('інше́', 'stress_stage_changed_wording'),
                 ('Київ', 'unresolved_stress'), ('Ќиїв', 'stress_not_on_vowel')]
        for answer, reason in cases:
            with self.subTest(answer=answer):
                value = engine(lookup=lambda *args: [],
                               accentor=SimpleNamespace(process=lambda text, mode, a=answer: a))
                with self.assertRaises(front.FrontendError) as found:
                    value.convert('Київ')
                self.assertEqual(found.exception.code, reason)

    def test_offsets_coverage_and_abbreviation_are_checked(self):
        bad = SimpleNamespace(iter_tokens=lambda: iter([Token('Вітаю', 1, 6)]))
        with self.assertRaises(front.FrontendError) as found:
            engine(nlp=lambda text: bad).convert('Вітаю')
        self.assertEqual(found.exception.code, 'invalid_token_offsets')
        omitted = SimpleNamespace(iter_tokens=lambda: iter([]))
        with self.assertRaises(front.FrontendError) as found:
            engine(nlp=lambda text: omitted).convert('Київ')
        self.assertEqual(found.exception.code, 'tokenization_omitted_lexical_text')
        with self.assertRaises(front.FrontendError) as found:
            engine(nlp=lambda text: tokenize(text, abbreviation=True)).convert('вул.')
        self.assertEqual(found.exception.code, 'abbreviation_verbalization_unsupported')

    def test_model_symbols_rejected_instead_of_dropped(self):
        value = engine(phonemizer=lambda *a, **k: 'pa☃', vocabulary={'p', 'a', '!'})
        with self.assertRaises(front.FrontendError) as found:
            value.convert('Дякую!')
        self.assertEqual(found.exception.code, 'unsupported_model_symbols')
        self.assertEqual(found.exception.diagnostics['unsupported_codepoints'], ['U+2603'])
        accepted = engine(vocabulary={'p', 'a', '!'})
        self.assertTrue(accepted.convert('Дякую!').diagnostics['model_vocabulary_checked'])

    def test_invalid_unicode_from_phonemizer_is_structured(self):
        value = engine(phonemizer=lambda *args, **kwargs: 'pa\ud800')
        with self.assertRaises(front.FrontendError) as found:
            value.convert('Дякую!')
        self.assertEqual(found.exception.code, 'invalid_phoneme_unicode')
        self.assertEqual(found.exception.diagnostics['offset'], 2)

    def test_lazy_tokenizer_failure_is_structured_and_releases_engine(self):
        observed = []
        def broken():
            yield Token('Вітаю', 0, 5)
            raise RuntimeError('private fixture text')
        parsed = iter((None, SimpleNamespace(iter_tokens=broken), tokenize('Вітаю')))
        value = engine(nlp=lambda text: next(parsed),
                       phonemizer=lambda text, **kw: observed.append(text) or 'pa!')
        for error_type in ('AttributeError', 'RuntimeError'):
            with self.subTest(error_type=error_type):
                with self.assertRaises(front.FrontendError) as found:
                    value.convert('Вітаю')
                self.assertEqual(found.exception.code, 'tokenization_or_pos_failed')
                self.assertEqual(found.exception.diagnostics['error_type'], error_type)
                self.assertNotIn('private fixture text', str(found.exception))
                self.assertEqual(observed, [])
        self.assertEqual(value.convert('Вітаю').stressed_text, 'Віта́ю')
        self.assertEqual(observed, ['Віта́ю'])

    def test_malformed_token_attributes_are_structured_and_recoverable(self):
        class BrokenToken:
            @property
            def start_char(self):
                raise RuntimeError('private fixture text')
        parsed = iter((SimpleNamespace(iter_tokens=lambda: iter([None])),
                       SimpleNamespace(iter_tokens=lambda: iter([BrokenToken()])),
                       tokenize('Вітаю')))
        observed = []
        value = engine(nlp=lambda text: next(parsed),
                       phonemizer=lambda text, **kw: observed.append(text) or 'pa!')
        for error_type in ('AttributeError', 'RuntimeError'):
            with self.subTest(error_type=error_type):
                with self.assertRaises(front.FrontendError) as found:
                    value.convert('Вітаю')
                self.assertEqual(found.exception.code, 'invalid_token_offsets')
                self.assertEqual(found.exception.diagnostics['error_type'], error_type)
                self.assertNotIn('private fixture text', str(found.exception))
                self.assertEqual(observed, [])
        self.assertEqual(value.convert('Вітаю').stressed_text, 'Віта́ю')
        self.assertEqual(observed, ['Віта́ю'])

    def test_dictionary_membership_failure_is_structured_and_recoverable(self):
        class FailingDictionary:
            def __contains__(self, word):
                raise RuntimeError('private fixture text')
        observed = []
        value = engine(phonemizer=lambda text, **kw: observed.append(text) or 'pa!')
        value.dictionary = FailingDictionary()
        with self.assertRaises(front.FrontendError) as found:
            value.convert('Вітаю')
        self.assertEqual(found.exception.code, 'stress_model_failed')
        self.assertEqual(found.exception.diagnostics['error_type'], 'RuntimeError')
        self.assertNotIn('private fixture text', str(found.exception))
        self.assertEqual(observed, [])
        value.dictionary = {'Вітаю'}
        self.assertEqual(value.convert('Вітаю').stressed_text, 'Віта́ю')
        self.assertEqual(observed, ['Віта́ю'])

    def test_missing_local_resource_fails_before_network_or_neural_import(self):
        real_import = __import__
        def guarded_import(name, *args, **kwargs):
            if name in ('torch', 'stanza', 'marisa_trie'):
                self.fail('model packages imported before resource verification')
            return real_import(name, *args, **kwargs)
        with tempfile.TemporaryDirectory() as name, patch('builtins.__import__', side_effect=guarded_import), \
                patch('urllib.request.urlopen', side_effect=AssertionError('network forbidden')):
            with self.assertRaisesRegex(ValueError, 'missing or changed locked frontend resource'):
                front.UkrainianTextFrontend(root=Path(name))

    def test_helper_extraction_never_executes_auto_loading_top_level(self):
        source = '''\
raise RuntimeError('unwanted top-level model or network constructor')
class StressSymbol:
    CombiningAcuteAccent = '\\u0301'
class OnAmbiguity:
    Skip = 'skip'
def _parse_dictionary_value(value):
    return [value]
def find_accent_positions(trie, parse, ambiguity='skip'):
    return [2]
class Stressifier:
    def __init__(self):
        raise RuntimeError('must never be instantiated')
'''
        with tempfile.TemporaryDirectory() as name:
            root = Path(name)
            (root / 'tags.py').write_text("TAGS={}\ndef decompress_tags(value): return []\n")
            (root / 'stressify_.py').write_text(source)
            api = front.load_dictionary_helpers(root)
            self.assertEqual(api.find_accent_positions({}, {'text': 'fixture'}), [2])
            self.assertFalse(hasattr(api, 'Stressifier'))

    def test_bootstrap_exact_profiles_and_no_credential_url(self):
        lock, digest = deployment.load_lock()
        self.assertEqual(len(digest), 64)
        default = deployment.model_files(lock, 'official_default')
        fast = deployment.model_files(lock, 'cpu_fast_candidate')
        self.assertTrue(any('/pos/iu_charlm.pt' in x['destination'] for x in default))
        self.assertFalse(any('/pos/iu_charlm.pt' in x['destination'] for x in fast))
        self.assertTrue(any('/pos/iu_nocharlm.pt' in x['destination'] for x in fast))
        self.assertFalse(any(p['name'] in ('torch', 'torchaudio', 'numpy') for p in lock['packages']))
        with tempfile.TemporaryDirectory() as name:
            lock['packages'][0]['url'] += '?token=private_fixture'
            path = Path(name) / 'changed.json'
            path.write_text(json.dumps(lock))
            with self.assertRaises(ValueError) as found:
                deployment.load_lock(path)
            self.assertNotIn('private_fixture', str(found.exception))


if __name__ == '__main__':
    unittest.main()
