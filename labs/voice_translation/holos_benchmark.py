"""Holos0.4 native Torch benchmark with an explicitly approved local reference.

This separate runner registers a candidate only inside this process. It does
not alter production TTS routing. The first experiment supports exactly the
three licensed UK corpus texts through a checked stress/phoneme fixture; it is
not an arbitrary-text frontend. Inference and native audio are never simulated.
"""
from __future__ import annotations

from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import re
import tempfile
import threading
import time

from . import tts_benchmark as benchmark
from .deploy import bootstrap_holos as bootstrap


FIXTURE = Path(__file__).with_name('corpus') / 'tts_fixed' / 'holos_frontend.json'
FIXTURE_SHA256 = 'dc1b3ae7b37ce39b4d402eba0fd09dca8f8b73f416db43c644805a32f151cddc'
MODEL_REVISION = bootstrap.REVISION


def load_frontend(path=FIXTURE, *, expected_sha256=FIXTURE_SHA256):
    raw = Path(path).read_bytes()
    if len(raw) > 65536 or hashlib.sha256(raw).hexdigest() != expected_sha256:
        raise ValueError('fixed frontend differs from the reviewed fixture')
    value = json.loads(raw)
    if (value.get('schema') != 'emergmesh.holos-fixed-frontend.v1'
            or value.get('ipa_source_revision') != bootstrap.IPA_REVISION
            or len(value.get('texts', [])) != 3):
        raise ValueError('unexpected fixed frontend shape')
    result = {}
    for item in value['texts']:
        text, stressed, phonemes = item['text'], item['stressed_text'], item['phonemes']
        if (stressed.replace('\u0301', '') != text or not 1 <= len(text) <= 1000
                or not isinstance(phonemes, str) or not 1 <= len(phonemes) <= 2000):
            raise ValueError('stress fixture changes source wording or exceeds budget')
        for field in ('text', 'stressed', 'phonemes'):
            content = stressed if field == 'stressed' else item[field]
            if hashlib.sha256(content.encode('utf-8')).hexdigest() != item[field + '_sha256']:
                raise ValueError('fixed frontend field hash mismatch')
        if text in result:
            raise ValueError('duplicate fixed text')
        result[text] = item
    return result


def validate_voice_config(config, approval):
    if config.get('backend') != 'holos' or approval is None or 'voice_path' not in config:
        raise ValueError('Holos requires an explicitly approved reference; no preset fallback')
    allowed = {'backend', 'model_path', 'device', 'chunk_frames', 'seed', 'threads',
               'voice_path', 'voice_sha256', 'voice_approval_file', 'voice_approval_sha256', 'permission_ref'}
    if set(config) - allowed:
        raise ValueError('unexpected Holos benchmark configuration fields')
    if config.get('device', 'cuda:0') != 'cpu' and not re.fullmatch(r'cuda:[01]', config.get('device', 'cuda:0')):
        raise ValueError('Holos device must be cpu, cuda:0 or cuda:1')
    for field, default, low, high in [('chunk_frames', 20, 4, 80), ('threads', 2, 1, 4), ('seed', 20261218, 0, 2**31-1)]:
        value = config.get(field, default)
        if type(value) is not int or not low <= value <= high:
            raise ValueError('invalid Holos ' + field)
    return config


class HolosCandidate:
    languages = frozenset(('uk',))
    streaming = 'native_audio_chunks'
    model_revision = MODEL_REVISION
    runtime_voice_profiles = False  # Benchmark candidate, no live-store integration yet.

    def __init__(self, config):
        # The runner has already verified the full separate permission record.
        # Direct construction must at least retain the explicit approved bytes.
        from .backends import licensed_voice
        self.reference = licensed_voice(config)
        self.config = dict(config)
        self.frontend = load_frontend()
        self.lock = threading.Lock()
        self.last_diagnostics = {}
        model_root = Path(config['model_path']).resolve(strict=True)
        if not model_root.is_dir():
            raise ValueError('Holos model_path must be the local selected-weight directory')
        locked, _ = bootstrap.load_lock()
        for item in locked['assets']:
            path = model_root / item['path']
            if (not path.is_file() or path.is_symlink() or path.stat().st_size != item['size']
                    or bootstrap.common.digest(path) != item['sha256']):
                raise ValueError('local Holos asset differs from the pinned revision: ' + item['path'])
        os.environ['HF_HUB_OFFLINE'] = '1'
        os.environ['TRANSFORMERS_OFFLINE'] = '1'
        import numpy as np
        import soundfile as sf
        import torch
        from holos.models import HolosTTS, VoiceEncoder
        import ipa_uk
        self.np, self.torch = np, torch
        for item in self.frontend.values():
            if ipa_uk.ipa(item['stressed_text']) != item['phonemes']:
                raise ValueError('pinned IPA implementation differs from fixed frontend output')
        info = sf.info(str(self.reference))
        if info.channels != 1 or info.samplerate not in (16000, 22050, 24000, 44100, 48000) or not 2 <= info.duration <= 12:
            raise ValueError('approved Holos reference must be mono, 2..12 seconds, at a supported source rate')
        probe, _ = sf.read(str(self.reference), dtype='float32', frames=info.frames + 1)
        if len(probe) != info.frames or not np.isfinite(probe).all():
            raise ValueError('reference audio format changed or contains non-finite samples')
        torch.set_num_threads(config.get('threads', 2))
        torch.set_num_interop_threads(1)
        self.device = config.get('device', 'cuda:0')
        if self.device.startswith('cuda:'):
            if not torch.cuda.is_available():
                raise RuntimeError('requested CUDA device unavailable; no implicit CPU fallback')
            torch.cuda.set_device(torch.device(self.device))
        self.seed, self.chunk_frames = config.get('seed', 20261218), config.get('chunk_frames', 20)
        # Empty owned dictionary satisfies the unmodified stock constructor.
        # No upstream preset voice asset is downloaded, loaded or selected.
        with tempfile.TemporaryDirectory(prefix='emergmesh-holos-empty-') as name:
            empty = Path(name) / 'empty-owned-voices.pt'
            torch.save({}, empty)
            self.model = HolosTTS(str(model_root / 'holos.pt'), device='cpu', voices_path=str(empty))
        if self.model.voices:
            raise ValueError('unexpected preset voices in an approved-reference-only experiment')
        self.encoder = VoiceEncoder(weights_path=None, device='cpu')
        parameters = torch.load(str(model_root / 'voice_encoder.pt'), map_location='cpu', weights_only=True)
        state = parameters.get('state_dict', parameters) if isinstance(parameters, dict) else parameters
        if not isinstance(state, dict) or not state:
            raise ValueError('invalid local voice encoder checkpoint')
        state = {key.removeprefix('module.'): value for key, value in state.items()}
        loaded = self.encoder.load_state_dict(state, strict=False)
        # Stock loader silently accepts missing trainable parameters. Only its
        # deterministic mel-transform buffers may be absent from this checkpoint.
        trainable = set(dict(self.encoder.named_parameters()))
        if loaded.unexpected_keys or trainable.intersection(loaded.missing_keys):
            raise ValueError('voice encoder checkpoint is incomplete or contains unknown keys')
        if any(not key.startswith('to_mel.') for key in loaded.missing_keys):
            raise ValueError('unreviewed missing voice encoder buffer')
        del state, parameters
        for module in (self.model, self.encoder):
            module.to(self.device).float().eval()
            module.device = self.device
        for item in self.frontend.values():
            missing = set(item['phonemes']) - set(self.model.tokenizer.dict)
            if missing:
                raise ValueError('model tokenizer would silently drop fixed IPA symbols: ' + repr(sorted(missing)))
        if self.device.startswith('cuda:'):
            torch.cuda.synchronize(torch.device(self.device))

    def synthesize(self, text, language, prosody):
        if language != 'uk' or text not in self.frontend:
            raise ValueError('candidate currently accepts only the three fixed licensed Ukrainian test texts')
        with self.lock:
            torch, np = self.torch, self.np
            item = self.frontend[text]
            self.last_diagnostics = {
                'frontend_scope': 'three_fixed_stress_specified_CC0_texts',
                'frontend_fixture_sha256': FIXTURE_SHA256,
                'phonemes_sha256': item['phonemes_sha256'],
                'incremental_text_input': False,
                'reference_encoding_included_each_call': True,
                'identity_quality_validated': False,
                'source_prosody_transfer_validated': False,
                'prosody_hints_applied': [],
                'seed': self.seed, 'precision': 'float32', 'chunk_frames': self.chunk_frames,
                'peak_abs_float': 0., 'clipped_samples': 0, 'sample_count': 0,
            }
            torch.random.default_generator.manual_seed(self.seed)
            if self.device.startswith('cuda:'):
                with torch.cuda.device(torch.device(self.device)):
                    torch.cuda.manual_seed(self.seed)
            started = time.monotonic_ns()
            voice, iterator = None, None
            try:
                with torch.inference_mode():
                    voice = self.encoder(str(self.reference), max_sec=12.)
                    if self.device.startswith('cuda:'):
                        torch.cuda.synchronize(torch.device(self.device))
                    self.last_diagnostics['reference_encoding_ms'] = (time.monotonic_ns()-started)/1e6
                    if voice.shape != (1, 256) or not torch.isfinite(voice).all().item():
                        raise ValueError('invalid per-reference voice vector')
                    iterator = iter(self.model.stream(item['phonemes'], voice=voice, speed=1.,
                                                      chunk_frames=self.chunk_frames, trim_silence=True))
                    for native in iterator:
                        values = native.detach().float().cpu().numpy()
                        if values.ndim != 2 or values.shape[0] != 1 or not 0 < values.size <= 24000 * 30:
                            raise ValueError('unexpected native Holos audio chunk shape')
                        samples = np.asarray(values[0], dtype=np.float32)
                        if not np.isfinite(samples).all():
                            raise ValueError('native Holos audio contains NaN/Inf')
                        self.last_diagnostics['sample_count'] += samples.size
                        if self.last_diagnostics['sample_count'] > 24000 * 30:
                            raise ValueError('Holos output exceeds 30-second budget')
                        self.last_diagnostics['peak_abs_float'] = max(self.last_diagnostics['peak_abs_float'], float(np.max(np.abs(samples))))
                        self.last_diagnostics['clipped_samples'] += int(np.count_nonzero(np.abs(samples) > 1.))
                        from .backends import AudioPart
                        from .audio import encode_pcm
                        yield AudioPart(encode_pcm(samples), 24000, 1)
            finally:
                if iterator is not None and hasattr(iterator, 'close'):
                    iterator.close()
                # No per-speaker embedding persists after this measured call.
                # This is lifetime control, not a secure GPU memory-erasure claim.
                del iterator, voice


@contextmanager
def registered_benchmark():
    """Reuse actual artifact/GPU benchmark; restore registry after this process call."""
    from .backends import TTS_TYPES
    old_languages = benchmark.LOCAL_BACKENDS
    old_config, old_measure = benchmark.load_config, benchmark.measure_tts
    previous = TTS_TYPES.get('holos')
    def config(path, selected_voice=None):
        digest, result, approval = old_config(path, selected_voice)
        validate_voice_config(result, approval)
        return digest, result, approval
    def measure(voice, entry, output_path):
        result = old_measure(voice, entry, output_path)
        result['candidate_diagnostics'] = dict(voice.last_diagnostics)
        return result
    try:
        benchmark.LOCAL_BACKENDS = old_languages | {'holos'}
        benchmark.load_config, benchmark.measure_tts = config, measure
        TTS_TYPES['holos'] = HolosCandidate
        yield
    finally:
        benchmark.LOCAL_BACKENDS = old_languages
        benchmark.load_config, benchmark.measure_tts = old_config, old_measure
        if previous is None:
            TTS_TYPES.pop('holos', None)
        else:
            TTS_TYPES['holos'] = previous


def main(argv=None):
    with registered_benchmark():
        return benchmark.main(argv)


if __name__ == '__main__':
    raise SystemExit(main())
