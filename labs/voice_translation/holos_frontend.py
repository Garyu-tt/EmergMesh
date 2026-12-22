"""Bounded Ukrainian words -> stress -> IPA using pinned offline CPU resources.

No package/model download is performed by this module. The original Stressifier
constructor and accentor package __init__ are deliberately never imported: their
implicit resource/model loading is replaced by explicit local construction.
Only Ukrainian lexical text and documented punctuation are supported. RU/EN,
digits, mixed scripts and unresolved abbreviations fail with structured reasons.
"""
from __future__ import annotations

import argparse
import ast
from contextlib import nullcontext
from dataclasses import dataclass
import hashlib
import importlib.metadata
import importlib.util
import json
import os
from pathlib import Path
import re
import threading
import time
import types
import unicodedata
from typing import List

from .deploy import bootstrap_holos_frontend as deployment


MAX_CHARACTERS = 512
MAX_TOKENS = 160
MAX_WORD = 64
MAX_PHONEMES = 2048
ACUTE = '\u0301'
LETTERS = frozenset('абвгґдеєжзиіїйклмнопрстуфхцчшщьюяАБВГҐДЕЄЖЗИІЇЙКЛМНОПРСТУФХЦЧШЩЬЮЯ')
VOWELS = frozenset('аеєиіїоуюяАЕЄИІЇОУЮЯ')
PUNCTUATION = frozenset('.,!?;:-()"')
WORD = re.compile('[' + ''.join(sorted(LETTERS)) + ACUTE + "']+(?:-['" + ''.join(sorted(LETTERS)) + ACUTE + ']+)*')
CANONICAL = {'’': "'", 'ʼ': "'", '‘': "'", '´': ACUTE,
             '…': '...', '‐': '-', '‑': '-', '–': '-', '—': '-',
             '“': '"', '”': '"', '«': '"', '»': '"'}


def sha256(text):
    return hashlib.sha256(text.encode('utf-8')).hexdigest()


class FrontendError(ValueError):
    def __init__(self, code, **diagnostics):
        # Exceptions do not echo private sentence text or words.
        super().__init__('Ukrainian frontend rejected input: ' + code)
        self.code = code
        self.diagnostics = {'reason': code, **diagnostics}


def normalize_input(text, language='uk'):
    if language != 'uk':
        raise FrontendError('unsupported_language', declared_language=language if isinstance(language, str) and len(language) <= 16 else None,
                            supported_languages=['uk'], language_identification=False)
    if not isinstance(text, str) or not text or len(text) > MAX_CHARACTERS:
        raise FrontendError('input_budget', max_characters=MAX_CHARACTERS)
    try:
        encoded = text.encode('utf-8')
    except UnicodeError as exc:
        raise FrontendError('invalid_unicode', offset=exc.start) from None
    if len(encoded) > 4096:
        raise FrontendError('input_budget', max_characters=MAX_CHARACTERS)
    normalized = unicodedata.normalize('NFC', text)
    changes = {}
    if normalized != text:
        changes['unicode_nfc'] = 1
    output = []
    unsupported = []
    for offset, char in enumerate(normalized):
        if char in CANONICAL:
            changes['U+' + format(ord(char), '04X')] = changes.get('U+' + format(ord(char), '04X'), 0) + 1
            output.append(CANONICAL[char])
        elif char in ' \t\r\n\u00a0\u202f':
            output.append(' ')
            if char != ' ':
                changes['whitespace'] = changes.get('whitespace', 0) + 1
        elif char in LETTERS or char in PUNCTUATION or char in ("'", ACUTE):
            output.append(char)
        else:
            unsupported.append({'offset': offset, 'codepoint': 'U+' + format(ord(char), '04X'),
                                'category': unicodedata.category(char)})
    if unsupported:
        code = 'numeric_verbalization_unsupported' if any(x['category'].startswith('N') for x in unsupported) else 'unsupported_input_symbols'
        raise FrontendError(code, unsupported=unsupported[:16], unsupported_count=len(unsupported))
    normalized = re.sub(' +', ' ', ''.join(output)).strip()
    if not normalized or not any(c in LETTERS for c in normalized) or len(normalized) > MAX_CHARACTERS:
        raise FrontendError('empty_or_oversized_lexical_text')
    for index, char in enumerate(normalized):
        if char == ACUTE and (index == 0 or normalized[index-1] not in VOWELS):
            raise FrontendError('invalid_explicit_stress', offset=index)
        if char == "'" and (index == 0 or index + 1 == len(normalized)
                             or normalized[index-1] not in LETTERS or normalized[index+1] not in LETTERS):
            raise FrontendError('invalid_apostrophe', offset=index)
    for word in WORD.finditer(normalized):
        if len(word.group()) > MAX_WORD:
            raise FrontendError('word_budget', offset=word.start(), max_word_characters=MAX_WORD)
    return normalized, {'input_sha256': sha256(text), 'normalized_sha256': sha256(normalized),
                        'normalizations': changes, 'input_characters': len(text),
                        'normalized_characters': len(normalized)}


def validate_stressed(original, stressed):
    if not isinstance(stressed, str) or len(stressed) > len(original) + MAX_TOKENS * 4:
        raise FrontendError('invalid_stress_output')
    if stressed.replace(ACUTE, '') != original.replace(ACUTE, ''):
        raise FrontendError('stress_stage_changed_wording')
    for index, char in enumerate(stressed):
        if char == ACUTE and (index == 0 or stressed[index-1] not in VOWELS):
            raise FrontendError('stress_not_on_vowel', offset=index)
    for match in WORD.finditer(stressed):
        word = match.group()
        if sum(c in VOWELS for c in word) > 1 and ACUTE not in word:
            raise FrontendError('unresolved_stress', offset=match.start())
        if word.count(ACUTE) > 4:
            raise FrontendError('excessive_stress_marks', offset=match.start())


def iter_parsed_tokens(parsed):
    # Some NLP adapters parse eagerly but expose a lazy token iterator.
    # Normalize failures from both iterator creation and advancement without
    # catching the consumer's own validation errors or echoing sentence text.
    try:
        yield from parsed.iter_tokens()
    except Exception as exc:
        raise FrontendError('tokenization_or_pos_failed', error_type=type(exc).__name__) from None


@dataclass(frozen=True)
class FrontendResult:
    normalized_text: str
    stressed_text: str
    phonemes: str
    diagnostics: dict


class UkrainianTextEngine:
    """Processing contract separated from resource loading for bounded tests."""
    languages = frozenset(('uk',))

    def __init__(self, *, nlp, find_accents, accentor, phonemizer, dictionary,
                 profile='official_default', vocabulary=None, inference_context=nullcontext):
        self.nlp, self.find_accents, self.accentor = nlp, find_accents, accentor
        self.phonemizer, self.dictionary = phonemizer, dictionary
        self.profile, self.inference_context = profile, inference_context
        self.vocabulary = None if vocabulary is None else frozenset(vocabulary)
        if self.vocabulary is not None and (not self.vocabulary or len(self.vocabulary) > 2048
                                           or any(not isinstance(c, str) or len(c) != 1 for c in self.vocabulary)):
            raise ValueError('model vocabulary must be a bounded nonempty set of characters')
        self.lock = threading.Lock()

    def convert(self, text, language='uk'):
        started = time.monotonic_ns()
        normalized, diagnostics = normalize_input(text, language)
        diagnostics.update(profile=self.profile, language='uk', supported_languages=['uk'],
                           language_identification=False, numeric_verbalization=False,
                           model_vocabulary_checked=self.vocabulary is not None,
                           source_stress_validation='positions_and_wording_not_linguistic_accuracy')
        with self.lock, self.inference_context():
            nlp_started = time.monotonic_ns()
            try:
                parsed = self.nlp(normalized)
            except Exception as exc:
                raise FrontendError('tokenization_or_pos_failed', error_type=type(exc).__name__) from None
            diagnostics['tokenization_pos_ms'] = (time.monotonic_ns()-nlp_started)/1e6
            stress_started = time.monotonic_ns()
            previous, edits, coverage = 0, [], [False] * len(normalized)
            counts = {'tokens': 0, 'dictionary_words': 0, 'fallback_words': 0,
                      'explicit_stress_words': 0, 'multiword_tokens': 0}
            for token in iter_parsed_tokens(parsed):
                counts['tokens'] += 1
                if counts['tokens'] > MAX_TOKENS:
                    raise FrontendError('token_budget', max_tokens=MAX_TOKENS)
                try:
                    begin, end, word = token.start_char, token.end_char, token.text
                except Exception as exc:
                    raise FrontendError('invalid_token_offsets', error_type=type(exc).__name__) from None
                if (type(begin) is not int or type(end) is not int or not isinstance(word, str)
                        or not previous <= begin < end <= len(normalized) or normalized[begin:end] != word):
                    raise FrontendError('invalid_token_offsets')
                previous = end
                coverage[begin:end] = [True] * (end-begin)
                if not any(c in LETTERS for c in word):
                    continue
                try:
                    analyses = token.to_dict()
                except Exception as exc:
                    raise FrontendError('invalid_token_analysis', error_type=type(exc).__name__) from None
                if (not isinstance(analyses, list) or not 1 <= len(analyses) <= 16
                        or any(not isinstance(item, dict) for item in analyses)
                        or any(item.get('feats') is not None and (not isinstance(item['feats'], str) or len(item['feats']) > 1024)
                               for item in analyses)):
                    raise FrontendError('invalid_token_analysis')
                if any('Abbr=Yes' in (item.get('feats') or '').split('|') for item in analyses):
                    raise FrontendError('abbreviation_verbalization_unsupported', offset=begin)
                base_word = word.replace(ACUTE, '')
                try:
                    known = any(form in self.dictionary for form in (base_word, base_word.lower(), base_word.title()))
                except Exception as exc:
                    raise FrontendError('stress_model_failed', error_type=type(exc).__name__) from None
                if len(base_word) > 1 and base_word.isupper() and not known:
                    raise FrontendError('abbreviation_verbalization_unsupported', offset=begin)
                if ACUTE in word:
                    counts['explicit_stress_words'] += 1
                    continue
                if not any(c in VOWELS for c in word):
                    continue
                # Whole-token dictionary lookup preserves spelling. A multiword
                # expansion's first-word POS tags cannot safely describe it.
                analysis = dict(analyses[0]) if len(analyses) == 1 else {}
                if len(analyses) != 1:
                    counts['multiword_tokens'] += 1
                analysis['text'] = word
                if analysis.get('feats') is None:
                    analysis.pop('feats', None)
                try:
                    positions = self.find_accents(self.dictionary, analysis)
                    if (not isinstance(positions, (list, tuple)) or len(positions) > 4
                            or len(set(positions)) != len(positions)
                            or any(type(pos) is not int or not 1 <= pos <= len(word) for pos in positions)):
                        raise FrontendError('invalid_dictionary_stress')
                    accented = word
                    for position in sorted(positions, reverse=True):
                        accented = accented[:position] + ACUTE + accented[position:]
                    if positions:
                        counts['dictionary_words'] += 1
                    else:
                        accented = self.accentor.process(word, mode='stress')
                        counts['fallback_words'] += 1
                except FrontendError:
                    raise
                except Exception as exc:
                    raise FrontendError('stress_model_failed', error_type=type(exc).__name__) from None
                validate_stressed(word, accented)
                if accented != word:
                    edits.append((begin, end, accented))
            if any(char in LETTERS and not coverage[index] for index, char in enumerate(normalized)):
                raise FrontendError('tokenization_omitted_lexical_text')
            pieces, offset = [], 0
            for begin, end, accented in edits:
                pieces.extend((normalized[offset:begin], accented))
                offset = end
            pieces.append(normalized[offset:])
            stressed = ''.join(pieces)
            validate_stressed(normalized, stressed)
            diagnostics.update(counts)
            diagnostics['stress_ms'] = (time.monotonic_ns()-stress_started)/1e6
            ipa_started = time.monotonic_ns()
            try:
                # Upstream check_accent=True also changes monosyllable symbols.
                # Stress coverage is validated above; retain its normal IPA API.
                phonemes = self.phonemizer(stressed, check_accent=False)
            except Exception as exc:
                raise FrontendError('phonemization_failed', error_type=type(exc).__name__) from None
            if not isinstance(phonemes, str) or not 1 <= len(phonemes) <= MAX_PHONEMES:
                raise FrontendError('phoneme_budget', max_phonemes=MAX_PHONEMES)
            try:
                phoneme_digest = sha256(phonemes)
            except UnicodeError as exc:
                raise FrontendError('invalid_phoneme_unicode', offset=exc.start) from None
            if self.vocabulary is not None:
                missing = sorted(set(phonemes) - self.vocabulary)
                if missing:
                    raise FrontendError('unsupported_model_symbols', unsupported_codepoints=[
                        'U+' + format(ord(c), '04X') for c in missing[:16]], unsupported_count=len(missing))
            diagnostics.update(phonemization_ms=(time.monotonic_ns()-ipa_started)/1e6,
                               total_frontend_ms=(time.monotonic_ns()-started)/1e6,
                               stressed_sha256=sha256(stressed), phonemes_sha256=phoneme_digest,
                               phoneme_characters=len(phonemes))
            return FrontendResult(normalized, stressed, phonemes, diagnostics)


class _QuietLog:
    def debug(self, *args, **kwargs):
        pass
    def warning(self, *args, **kwargs):
        pass


def load_dictionary_helpers(folder):
    """Compile only vetted pure helper definitions; never execute package init.

    The caller has already checked every source SHA. The upstream module imports
    Stanza and auto-loading accentor at top level; those imports and the original
    Stressifier constructor are excluded. No installed source is edited.
    """
    folder = Path(folder)
    tags_namespace = {'__name__': '_emergmesh_holos_tags'}
    exec(compile((folder / 'tags.py').read_text(), str(folder / 'tags.py'), 'exec'), tags_namespace)
    source_path = folder / 'stressify_.py'
    tree = ast.parse(source_path.read_text(), filename=str(source_path))
    wanted = {'StressSymbol', 'OnAmbiguity', 'find_accent_positions', '_parse_dictionary_value'}
    chosen = [node for node in tree.body if isinstance(node, (ast.ClassDef, ast.FunctionDef)) and node.name in wanted]
    if {node.name for node in chosen} != wanted or len(chosen) != len(wanted):
        raise ValueError('pinned dictionary helper definitions changed')
    namespace = {'__name__': '_emergmesh_holos_dictionary', 'List': List, 'log': _QuietLog(),
                 'TAGS': tags_namespace['TAGS'], 'decompress_tags': tags_namespace['decompress_tags']}
    exec(compile(ast.Module(body=chosen, type_ignores=[]), str(source_path), 'exec'), namespace)
    return types.SimpleNamespace(**{name: namespace[name] for name in wanted})


def _private_module(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    if spec is None or spec.loader is None:
        raise ValueError('cannot load checked local phonemizer')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _cpu_inventory(module):
    parameters, buffers = list(module.parameters()), list(module.buffers())
    if not parameters or any(str(value.device) != 'cpu' for value in parameters + buffers):
        raise ValueError('text model is not entirely resident on CPU')
    return {'parameter_tensors': len(parameters), 'parameter_elements': sum(p.numel() for p in parameters),
            'parameter_bytes': sum(p.numel() * p.element_size() for p in parameters),
            'buffer_tensors': len(buffers), 'devices': ['cpu']}


class UkrainianTextFrontend(UkrainianTextEngine):
    """Resident offline Stanza+dictionary+accentor; no speaker audio is consumed."""
    def __init__(self, *, root=deployment.ROOT, profile='official_default', vocabulary=None):
        started = time.monotonic_ns()
        root = Path(root).resolve(strict=True)
        lock, lock_sha = deployment.load_lock()
        count = deployment.verify_local_assets(root, lock, profile)
        # Validate local IPA before importing any neural package.
        base_lock, base_sha = deployment.base.load_lock()
        if base_sha != deployment.BASE_LOCK_SHA256:
            raise ValueError('base IPA compatibility lock changed')
        for item in base_lock['frontend']:
            if not deployment.common.checked_file(root, item):
                raise ValueError('missing or changed locked IPA source')
        site = root / deployment.SITE
        os.environ['HF_HUB_OFFLINE'] = '1'
        os.environ['TRANSFORMERS_OFFLINE'] = '1'
        import torch
        from torch.package import PackageImporter
        import stanza
        import marisa_trie
        if (torch.__version__ != '2.7.1+cu118' or stanza.__version__ != '1.10.1'
                or importlib.metadata.version('marisa-trie') != '1.3.0'):
            raise ValueError('frontend runtime versions differ from the checked pins')
        expected_stanza = (site / 'stanza/__init__.py').resolve(strict=True)
        if Path(stanza.__file__).resolve(strict=True) != expected_stanza:
            raise ValueError('Stanza was imported outside the owned frontend overlay')
        if not Path(marisa_trie.__file__).resolve(strict=True).is_relative_to(site):
            raise ValueError('marisa-trie was imported outside the owned frontend overlay')
        helpers = load_dictionary_helpers(site / 'ukrainian_word_stress')
        dictionary = marisa_trie.BytesTrie()
        dictionary.load(str(site / 'ukrainian_word_stress/data/stress.trie'))
        # The archive includes its reviewed inference code; no package __init__
        # executes, and no training dictionary is needed for deserialization.
        importer = PackageImporter(str(site / 'ukrainian_accentor/accentor-lite.pt'))
        accentor = importer.load_pickle('uk-accentor', 'model', map_location='cpu')
        accentor.cpu()
        accentor.model.eval().requires_grad_(False)
        if getattr(accentor, '_cuda', None) is not False:
            raise ValueError('accentor did not select its CPU inference path')
        accentor_inventory = _cpu_inventory(accentor.model)
        resources = root / deployment.RESOURCE_DIR
        nlp = stanza.Pipeline('uk', dir=str(resources), package=None,
                processors=dict(lock['profiles'][profile]['processors']), use_gpu=False, device='cpu',
                download_method=stanza.DownloadMethod.NONE, resources_version='1.10.0',
                resources_filepath=str(resources / 'resources.json'), logging_level='ERROR')
        if str(nlp.device) != 'cpu' or set(nlp.processors) != {'tokenize', 'mwt', 'pos'}:
            raise ValueError('Stanza processor/device selection differs from the offline profile')
        inventories = {}
        for name, processor in nlp.processors.items():
            trainer = getattr(processor, 'trainer', getattr(processor, '_trainer', None))
            if trainer is None or not hasattr(trainer, 'model'):
                raise ValueError('cannot verify Stanza processor residency: ' + name)
            if name == 'mwt' and trainer.model is None and getattr(trainer, 'args', {}).get('dict_only') is True:
                inventories[name] = {'model_kind': 'dictionary_only', 'parameter_tensors': 0, 'devices': []}
            else:
                inventories[name] = _cpu_inventory(trainer.model)
        ipa_path = root / deployment.base.SITE / 'ipa_uk/__init__.py'
        ipa = _private_module(ipa_path, '_emergmesh_pinned_ipa')
        lookup = lambda trie, analysis: helpers.find_accent_positions(trie, analysis, helpers.OnAmbiguity.Skip)
        super().__init__(nlp=nlp, find_accents=lookup, accentor=accentor, phonemizer=ipa.ipa,
                         dictionary=dictionary, profile=profile, vocabulary=vocabulary,
                         inference_context=torch.inference_mode)
        self.runtime_evidence = {'variant': deployment.VARIANT, 'lock_sha256': lock_sha,
                'checked_local_assets': count, 'model_load_ms': (time.monotonic_ns()-started)/1e6,
                'checked_assets': [{'path': item['destination'], 'bytes': item['size'], 'sha256': item['sha256']}
                                   for item in lock['source_files'] + deployment.model_files(lock, profile)],
                'model_load_includes_integrity_scan': True, 'stanza_version': stanza.__version__,
                'torch_version': torch.__version__, 'stanza_processors': dict(lock['profiles'][profile]['processors']),
                'stanza_resource_revision': lock['stanza_weights_revision'], 'cpu_inventory': inventories,
                'accentor_cpu_inventory': accentor_inventory, 'automatic_downloads': False,
                'original_stressifier_constructor_called': False, 'model_quality_validated': False}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--texts', required=True, type=Path, help='existing licensed/hash-checked RU/EN/UK text corpus')
    parser.add_argument('--out', required=True, type=Path, help='new frontend-only result directory')
    parser.add_argument('--profile', choices=('official_default', 'cpu_fast_candidate'), default='official_default')
    parser.add_argument('--repetitions', type=int, default=2)
    parser.add_argument('--include-text', action='store_true', help='explicitly include provided corpus text and IPA in result records')
    args = parser.parse_args(argv)
    if not 1 <= args.repetitions <= 5:
        parser.error('repetitions must be1..5')
    from . import tts_benchmark
    from . import benchmark as common
    args.out.mkdir(parents=True, exist_ok=False)
    log = common.JsonlWriter(args.out / 'frontend-measurements.jsonl')
    failed = False
    try:
        manifest_sha, texts = tts_benchmark.load_texts(args.texts)
        log.emit('frontend_run_start', measurement_scope='text_frontend_only',
                 text_manifest_sha256=manifest_sha, audio_generated=False, end_to_end_latency_ms=None,
                 declared_language_support=['uk'], repetitions=args.repetitions)
        frontend = UkrainianTextFrontend(profile=args.profile)
        log.emit('frontend_model_load', status='ok', **frontend.runtime_evidence)
        for repetition in range(args.repetitions):
            for entry in texts:
                started = time.monotonic_ns()
                try:
                    result = frontend.convert(entry['text'], entry['language'])
                except FrontendError as exc:
                    expected = entry['language'] in ('ru', 'en') and exc.code == 'unsupported_language'
                    failed |= not expected
                    log.emit('frontend_measurement', text_id=entry['id'], text_sha256=entry['sha256'],
                             language=entry['language'], repetition=repetition,
                             status='expected_rejection' if expected else 'failed',
                             elapsed_ms=(time.monotonic_ns()-started)/1e6, diagnostics=exc.diagnostics)
                else:
                    failed |= entry['language'] != 'uk'
                    extra = ({'normalized_text': result.normalized_text, 'stressed_text': result.stressed_text,
                              'phonemes': result.phonemes} if args.include_text else {})
                    log.emit('frontend_measurement', text_id=entry['id'], text_sha256=entry['sha256'],
                             language=entry['language'], repetition=repetition, status='ok',
                             diagnostics=result.diagnostics, **extra)
    except Exception as exc:
        failed = True
        log.emit('frontend_run_error', error_type=type(exc).__name__, detail=str(exc)[:2048])
    finally:
        log.emit('frontend_run_end', completed=not failed, audio_generated=False,
                 end_to_end_latency_ms=None, quality_acceptance='not_evaluated')
        log.close()
    return 1 if failed else 0


if __name__ == '__main__':
    raise SystemExit(main())
