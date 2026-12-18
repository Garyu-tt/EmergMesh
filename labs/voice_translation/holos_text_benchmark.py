"""Approved-reference Holos benchmark with a real, resident offline UK frontend.

This process-only candidate extends the reviewed Holos weight/voice/native-chunk
adapter. No production registry/source is changed. Frontend time is inside each
measured synthesis call; arbitrary Ukrainian lexical sentences replace the
earlier three-entry phoneme fixture. Unsupported languages/symbols fail clearly.
"""
from __future__ import annotations

from contextlib import contextmanager
import os
import threading
import time

from . import holos_benchmark as fixed
from . import tts_benchmark as benchmark
from .holos_frontend import FrontendError, UkrainianTextFrontend
from .deploy import bootstrap_holos_frontend as deployment


class HolosUkrainianTextCandidate(fixed.HolosCandidate):
    def __init__(self, config):
        profile = config.get('frontend_profile', 'official_default')
        lock, _ = deployment.load_lock()
        # Fail before allocating the audio model if text assets are not ready.
        deployment.verify_local_assets(deployment.ROOT, lock, profile)
        base_config = dict(config)
        base_config.pop('frontend_profile', None)
        base_config['backend'] = 'holos'
        super().__init__(base_config)
        self.text_frontend = UkrainianTextFrontend(profile=profile, vocabulary=self.model.tokenizer.dict)
        self._text_lock = threading.Lock()
        self.frontend_runtime_evidence = self.text_frontend.runtime_evidence

    def synthesize(self, text, language, prosody):
        with self._text_lock:
            start = time.monotonic_ns()
            self.last_diagnostics = {'frontend_scope': 'offline_uk_lexical_text',
                                     'frontend_included_in_synthesis_measurement': True}
            try:
                result = self.text_frontend.convert(text, language)
            except FrontendError as exc:
                self.last_diagnostics.update(frontend_failure=exc.diagnostics,
                                             frontend_elapsed_ms=(time.monotonic_ns()-start)/1e6)
                raise
            diagnostics = dict(result.diagnostics)
            item = {'phonemes': result.phonemes, 'phonemes_sha256': diagnostics['phonemes_sha256']}
            previous = self.frontend
            # Reuse the exact reviewed native waveform path. This per-call map
            # is protected, removed in finally and never registered as a cache.
            self.frontend = {text: item}
            iterator = None
            try:
                iterator = iter(super().synthesize(text, language, prosody))
                for part in iterator:
                    self._attach_frontend_diagnostics(diagnostics)
                    yield part
            finally:
                try:
                    if iterator is not None and hasattr(iterator, 'close'):
                        iterator.close()
                finally:
                    self.frontend = previous
                    self._attach_frontend_diagnostics(diagnostics)

    def _attach_frontend_diagnostics(self, diagnostics):
        self.last_diagnostics.pop('frontend_fixture_sha256', None)
        self.last_diagnostics.update(frontend_scope='offline_uk_lexical_text',
                  frontend_included_in_synthesis_measurement=True,
                  frontend=diagnostics, frontend_runtime=self.frontend_runtime_evidence,
                  arbitrary_unicode_or_code_switch_supported=False)


@contextmanager
def registered_benchmark():
    from .backends import TTS_TYPES
    previous = TTS_TYPES.get('holos_uk')
    old_languages = benchmark.LOCAL_BACKENDS
    old_config, old_measure = benchmark.load_config, benchmark.measure_tts
    def config(path, selected_voice=None):
        digest, result, approval = old_config(path, selected_voice)
        if result.get('backend') != 'holos_uk':
            raise ValueError('this runner requires backend holos_uk')
        profile = result.get('frontend_profile', 'official_default')
        if profile not in ('official_default', 'cpu_fast_candidate'):
            raise ValueError('unknown offline frontend profile')
        selected = os.environ.get('EMERGMESH_HOLOS_FRONTEND_PROFILE')
        if selected is not None and selected != profile:
            raise ValueError('config and provisioned frontend profile differ')
        candidate = dict(result)
        candidate.pop('frontend_profile', None)
        candidate['backend'] = 'holos'
        fixed.validate_voice_config(candidate, approval)
        return digest, result, approval
    def measure(voice, entry, output_path):
        result = old_measure(voice, entry, output_path)
        result['candidate_diagnostics'] = dict(voice.last_diagnostics)
        return result
    try:
        benchmark.LOCAL_BACKENDS = old_languages | {'holos_uk'}
        benchmark.load_config, benchmark.measure_tts = config, measure
        TTS_TYPES['holos_uk'] = HolosUkrainianTextCandidate
        yield
    finally:
        benchmark.LOCAL_BACKENDS = old_languages
        benchmark.load_config, benchmark.measure_tts = old_config, old_measure
        if previous is None:
            TTS_TYPES.pop('holos_uk', None)
        else:
            TTS_TYPES['holos_uk'] = previous


def main(argv=None):
    with registered_benchmark():
        return benchmark.main(argv)


if __name__ == '__main__':
    raise SystemExit(main())
