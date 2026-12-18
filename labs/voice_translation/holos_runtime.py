"""Pinned resident Holos models without any fixed reference or preset voice.

This loader deliberately leaves the already measured benchmark unchanged. A
later snapshot can share it after regression. Imports/model construction are
lazy. Every native source and selected weight is verified before use.
"""
from __future__ import annotations

import hashlib
import importlib.metadata
import importlib.util
import os
from pathlib import Path
import tempfile
import wave

from .deploy import bootstrap_holos as deployment


BASE_LOCK_SHA256 = '541cffa009dfac0a651959ee7c6d0016db3ced839ea5f8a5326a18d38bc9a72b'
NATIVE_SOURCES = {
    'models.py': '074f5a8407dede707edbf4e7f7ff85f9fe301d9ea61586b4280f03c21b0045ec',
    'modules.py': '4a1162ad24592e14e2963c3ecb290e2a1d9a0da885b81436b104d44a85532838',
    'decoder.py': '06b7ca7d17f60c0a2f4ff75e34004a7204f4c896a5b4373bac275b7aa5ed2f1c',
    'streaming.py': '7ef6c395c44c9ce32c1c63bbbc55f30f829216c90fba2ceb575eb18304e8356b',
}
SAMPLE_RATE = 24000
SAMPLES_PER_FRAME = 600
MAX_PHONEMES = 512
MAX_OUTPUT_SECONDS = 30
MAX_OUTPUT_FRAMES = SAMPLE_RATE * MAX_OUTPUT_SECONDS // SAMPLES_PER_FRAME


def read_pcm_reference(path):
    """Consume only a bounded PCM16 lease WAV; stereo is explicitly downmixed.

    No second reference file is created. The store can unlink its lease file
    immediately on revoke; temporary arrays belong only to the current call.
    """
    import numpy as np
    with wave.open(str(path), 'rb') as wav:
        frames, rate, channels = wav.getnframes(), wav.getframerate(), wav.getnchannels()
        if (wav.getsampwidth() != 2 or wav.getcomptype() != 'NONE' or channels not in (1, 2)
                or rate not in (16000, 22050, 24000, 44100, 48000)
                or not rate * 2 <= frames <= rate * 12):
            raise ValueError('Holos requires a 2..12-second mono/stereo PCM16 live profile')
        raw = wav.readframes(frames + 1)
        if len(raw) != frames * channels * 2:
            raise ValueError('Holos reference WAV length mismatch')
    # Match the stock soundfile float64 input before its librosa resampling.
    samples = np.frombuffer(raw, dtype='<i2').astype(np.float64) / 32768.
    if channels == 2:
        samples = samples.reshape(-1, 2).mean(axis=1)
    if not samples.size or not np.isfinite(samples).all() or not np.any(samples):
        raise ValueError('Holos reference is empty after mono conversion')
    return samples, rate, {'reference_source_rate': rate, 'reference_source_channels': channels,
                           'reference_seconds': frames / rate,
                           'reference_stereo_downmix': channels == 2}


def checked_assets(model_root):
    root = Path(model_root)
    if not root.is_absolute() or root.is_symlink() or not root.is_dir():
        raise ValueError('Holos requires an absolute local selected-weight directory')
    root = root.resolve(strict=True)
    lock, digest = deployment.load_lock()
    if digest != BASE_LOCK_SHA256:
        raise ValueError('Holos compatibility lock changed')
    for item in lock['assets']:
        path = root / item['path']
        if (path.is_symlink() or not path.is_file() or path.stat().st_size != item['size']
                or deployment.common.digest(path) != item['sha256']):
            raise ValueError('local Holos asset differs from the pinned revision: ' + item['path'])
    return root, lock


def checked_native_sources():
    # holos.__init__ in the reviewed wheel is empty. find_spec does not import
    # the model module, so checks precede any checkpoint/model execution.
    spec = importlib.util.find_spec('holos')
    expected = deployment.ROOT / deployment.SITE / 'holos'
    if spec is None or spec.origin is None or Path(spec.origin).resolve(strict=True) != expected / '__init__.py':
        raise ValueError('Holos must come from the owned checked overlay')
    initializer = expected / '__init__.py'
    if initializer.is_symlink() or initializer.read_bytes() != b'':
        raise ValueError('unexpected Holos package initializer')
    for name, digest in NATIVE_SOURCES.items():
        path = expected / name
        if path.is_symlink() or hashlib.sha256(path.read_bytes()).hexdigest() != digest:
            raise ValueError('native Holos source differs from the reviewed generator: ' + name)
    if importlib.metadata.version('holos-tts') != '0.4':
        raise ValueError('unexpected Holos distribution version')


def bounded_alignment(original, durations, token_count):
    """Reject oversized duration BEFORE upstream allocates its alignment matrix.

    No values are altered. This applies only to the new live instance, whose
    source hash fixes the reviewed onnx_alignment signature and call order.
    """
    if (type(token_count) is not int or not 1 <= token_count <= MAX_PHONEMES + 2
            or durations.numel() != token_count):
        raise ValueError('Holos token/alignment budget exceeded')
    if durations.min().item() < 0 or durations.max().item() > MAX_OUTPUT_FRAMES:
        raise ValueError('Holos predicted duration outside budget')
    count = durations.sum().item()
    if type(count) is not int or not 1 <= count <= MAX_OUTPUT_FRAMES:
        raise ValueError('Holos output exceeds the bounded duration')
    return original(durations, token_count)


class HolosResident:
    """Two constant FP32 models. No per-speaker tensor or reference is an attr."""
    def __init__(self, config):
        model_root, lock = checked_assets(config['model_path'])
        checked_native_sources()
        os.environ['HF_HUB_OFFLINE'] = '1'
        os.environ['TRANSFORMERS_OFFLINE'] = '1'
        import torch
        import torchaudio
        from holos.models import HolosTTS, VoiceEncoder
        if torch.__version__ != '2.7.1+cu118' or torchaudio.__version__ != '2.7.1+cu118':
            raise ValueError('Holos live requires the checked Torch/Torchaudio runtime')
        self.torch = torch
        self.device = config.get('device', 'cuda:0')
        self.chunk_frames = config.get('chunk_frames', 20)
        self.seed = config.get('seed', 20261218)
        torch.set_num_threads(config.get('threads', 2))
        torch.set_num_interop_threads(1)
        if self.device.startswith('cuda:'):
            if not torch.cuda.is_available():
                raise RuntimeError('requested Holos CUDA device is unavailable')
            torch.cuda.set_device(torch.device(self.device))
        with tempfile.TemporaryDirectory(prefix='emergmesh-holos-empty-') as name:
            empty = Path(name) / 'empty-owned-voices.pt'
            torch.save({}, empty)
            self.model = HolosTTS(str(model_root / 'holos.pt'), device='cpu', voices_path=str(empty))
        if self.model.voices:
            raise ValueError('preset voices are forbidden in live identity mode')
        self.encoder = VoiceEncoder(weights_path=None, device='cpu')
        state = raw = None
        try:
            raw = torch.load(str(model_root / 'voice_encoder.pt'), map_location='cpu', weights_only=True)
            state = raw.get('state_dict', raw) if isinstance(raw, dict) else raw
            if not isinstance(state, dict) or not state:
                raise ValueError('invalid local voice encoder checkpoint')
            state = {key.removeprefix('module.'): value for key, value in state.items()}
            loaded = self.encoder.load_state_dict(state, strict=False)
            trainable = set(dict(self.encoder.named_parameters()))
            if (loaded.unexpected_keys or trainable.intersection(loaded.missing_keys)
                    or any(not key.startswith('to_mel.') for key in loaded.missing_keys)):
                raise ValueError('voice encoder state is incomplete or unreviewed')
        finally:
            del state, raw
        for module in (self.model, self.encoder):
            module.to(self.device).float().eval()
            module.device = self.device
        generator = self.model.decoder.generator
        if (2 * int(generator.total_upsample) != SAMPLES_PER_FRAME
                or int(generator.m_source.l_sin_gen.sampling_rate) != SAMPLE_RATE):
            raise ValueError('native Holos audio framing differs from the reviewed pin')
        original_alignment = self.model.onnx_alignment
        self.model.onnx_alignment = lambda durations, count: bounded_alignment(original_alignment, durations, count)
        self.vocabulary = frozenset(self.model.tokenizer.dict)
        self.max_chunk_samples = self.chunk_frames * SAMPLES_PER_FRAME
        self.evidence = {'model_revision': deployment.REVISION, 'base_lock_sha256': BASE_LOCK_SHA256,
                        'native_source_sha256': dict(NATIVE_SOURCES), 'precision': 'float32',
                        'weights': [{'path': item['path'], 'bytes': item['size'], 'sha256': item['sha256']}
                                    for item in lock['assets']],
                        'preset_voices': 0, 'incremental_text_input': False,
                        'native_generator_background_producer': False,
                        'max_output_seconds': MAX_OUTPUT_SECONDS, 'max_phonemes': MAX_PHONEMES}
        self.synchronize()

    def synchronize(self):
        if self.device.startswith('cuda:'):
            self.torch.cuda.synchronize(self.torch.device(self.device))

    def inference_context(self):
        return self.torch.inference_mode()

    def begin(self):
        self.torch.random.default_generator.manual_seed(self.seed)
        if self.device.startswith('cuda:'):
            with self.torch.cuda.device(self.torch.device(self.device)):
                self.torch.cuda.manual_seed(self.seed)

    def reference_vector(self, path, check_active):
        import librosa
        check_active()
        samples, rate, evidence = read_pcm_reference(path)
        check_active()
        if rate != SAMPLE_RATE:
            samples = librosa.resample(samples, orig_sr=rate, target_sr=SAMPLE_RATE)
        check_active()
        # Preserve the reviewed stock preprocessing exactly, including its
        # trained mel transform. Only stereo handling differs: both channels
        # are averaged instead of silently choosing channel zero.
        tensor = self.torch.from_numpy(samples).float().to(self.device)
        mel = self.encoder.to_mel(tensor)
        mel = (self.torch.log(1e-5 + mel.unsqueeze(0)) + 4) / 4
        mel = mel.squeeze(0)
        mel = mel[:, :mel.size(1) - mel.size(1) % 2].unsqueeze(0)
        check_active()
        vector = self.encoder(mel, max_sec=12.)
        return vector, evidence

    def valid_vector(self, voice):
        return voice.shape == (1, 256) and self.torch.isfinite(voice).all().item()

    def stream(self, phonemes, voice):
        if (not isinstance(phonemes, str) or not 1 <= len(phonemes) <= MAX_PHONEMES
                or set(phonemes) - self.vocabulary):
            raise ValueError('unsupported or oversized Holos phoneme sequence')
        return self.model.stream(phonemes, voice=voice, speed=1.,
                                 chunk_frames=self.chunk_frames, trim_silence=True)
