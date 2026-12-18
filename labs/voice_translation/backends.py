"""Resident, replaceable ASR/MT/TTS adapters for the R02 lab.

Paths are operator configuration, never supplied by an audio client. Nothing
implicitly downloads weights. Importing an adapter proves no hardware result.
"""
from __future__ import annotations

from dataclasses import dataclass
import hashlib
import inspect
import json
import os
from pathlib import Path
import ssl
import threading
import time
import urllib.request
from urllib.parse import urlsplit
import base64

import numpy as np

from .audio import PCMFrame, encode_pcm, resample_frame
from .prosody import extract_prosody

# All adapters consume provisioned local weights. Set before upstream imports.
os.environ['HF_HUB_OFFLINE'] = '1'
os.environ['TRANSFORMERS_OFFLINE'] = '1'


@dataclass(frozen=True)
class Speech:
    text: str
    language: str
    words: tuple = ()


@dataclass(frozen=True)
class AudioPart:
    pcm: bytes
    sample_rate: int
    channels: int = 1


def local_path(value: str, *, directory=True) -> Path:
    path = Path(value).expanduser().resolve(strict=True)
    if path.is_dir() != directory:
        raise ValueError('model path has the wrong type')
    return path


def licensed_voice(config: dict) -> Path:
    """Use an operator-approved fixed voice, never the incoming speaker."""
    permission = config.get('permission_ref')
    if not isinstance(permission, str) or not permission.strip():
        raise ValueError('licensed voice or speaker permission reference required')
    path = local_path(config['voice_path'], directory=False)
    digest = config.get('voice_sha256')
    if not isinstance(digest, str) or len(digest) != 64:
        raise ValueError('approved reference voice SHA256 required')
    if path.stat().st_size > 10_000_000 or hashlib.sha256(path.read_bytes()).hexdigest() != digest:
        raise ValueError('reference voice does not match approval')
    return path


class FasterWhisperASR:
    languages = frozenset(('ru', 'uk', 'en'))
    streaming = 'bounded_window_decode'

    def __init__(self, config):
        from faster_whisper import WhisperModel
        path = local_path(config['model_path'])
        # Upstream Tokenizer.from_pretrained can otherwise reach the network,
        # even when WhisperModel itself has local_files_only=True.
        # Official Systran base/small repositories omit preprocessor_config.json;
        # faster-whisper uses its built-in feature extractor defaults for those.
        for required in ('model.bin', 'config.json', 'tokenizer.json'):
            if not (path / required).is_file():
                raise ValueError(f'local ASR model missing {required}')
        self.lock = threading.Lock()
        self.beam_size = int(config.get('beam_size', 1))
        if not 1 <= self.beam_size <= 5:
            raise ValueError('beam size outside lab budget')
        self.model = WhisperModel(str(path), device=config.get('device', 'cuda'),
                                 device_index=int(config.get('device_index', 0)),
                                 compute_type=config.get('compute_type', 'int8_float32'),
                                 cpu_threads=int(config.get('cpu_threads', 4)),
                                 num_workers=1, local_files_only=True)

    def transcribe(self, frame: PCMFrame, language: str) -> Speech:
        analysis = resample_frame(frame, 16000, mono=True).samples()
        with self.lock:
            segments, info = self.model.transcribe(
                analysis, language=None if language == 'auto' else language,
                task='transcribe', beam_size=self.beam_size, temperature=0,
                word_timestamps=True, condition_on_previous_text=False,
                multilingual=(language == 'auto'), vad_filter=False)
            segments = list(segments)  # Decoding is lazy; include it in timings.
        words = tuple((w.word, float(w.start), float(w.end))
                      for s in segments for w in (s.words or ()))
        return Speech(''.join(s.text for s in segments).strip(), info.language, words)


class MarianCT2:
    """A resident direct language-pair INT8 CPU model."""
    def __init__(self, config):
        import ctranslate2
        from transformers import MarianTokenizer
        self.lock = threading.Lock()
        self.tokenizer = MarianTokenizer.from_pretrained(
            str(local_path(config['tokenizer_path'])), local_files_only=True)
        self.model = ctranslate2.Translator(
            str(local_path(config['model_path'])), device=config.get('device', 'cpu'),
            compute_type=config.get('compute_type', 'int8'), inter_threads=1,
            intra_threads=int(config.get('cpu_threads', 4)))

    def translate(self, text: str) -> str:
        if not text or len(text) > 4000:
            raise ValueError('MT text outside bounds')
        ids = self.tokenizer.encode(text)
        if len(ids) > 512:
            raise ValueError('MT segment exceeds model token budget')
        tokens = self.tokenizer.convert_ids_to_tokens(ids)
        with self.lock:
            result = self.model.translate_batch([tokens], beam_size=1,
                                                max_decoding_length=384)[0]
        return self.tokenizer.decode(self.tokenizer.convert_tokens_to_ids(result.hypotheses[0]),
                                     skip_special_tokens=True).strip()


class PiperTTS:
    streaming = 'sentence_chunks'
    prosody_controls = ('bounded_tempo_hint',)

    def __init__(self, config):
        try:
            from piper_tts import PiperVoice, SynthesisConfig
        except ImportError:
            from piper import PiperVoice, SynthesisConfig
        self.config_class = SynthesisConfig
        self.voice = PiperVoice.load(str(local_path(config['model_path'], directory=False)),
                                     use_cuda=False)
        self.languages = frozenset((config['language'],))
        self.speaker_id = config.get('speaker_id')
        self.lock = threading.Lock()

    def synthesize(self, text, language, prosody):
        if language not in self.languages:
            raise ValueError('voice language unsupported')
        rate = prosody.get('speech_rate', {}).get('words_per_second')
        scale = float(np.clip(2.5 / rate, .85, 1.15)) if rate and rate > 0 else 1.
        config = self.config_class(speaker_id=self.speaker_id, length_scale=scale,
                                   normalize_audio=False, volume=1.)
        with self.lock:
            for chunk in self.voice.synthesize(text, syn_config=config):
                if chunk.sample_width != 2 or chunk.sample_channels not in (1, 2):
                    raise ValueError('unexpected Piper audio format')
                yield AudioPart(chunk.audio_int16_bytes, chunk.sample_rate, chunk.sample_channels)


class CosyVoice3TTS:
    languages = frozenset(('ru', 'en'))
    streaming = 'native_audio_chunks'
    prosody_controls = ('style_instruction', 'bounded_tempo_hint', 'punctuation')

    def __init__(self, config):
        from cosyvoice.cli.cosyvoice import CosyVoice3
        import torch
        index = int(config.get('device_index', 0))
        if not torch.cuda.is_available():
            raise RuntimeError('CosyVoice3 GPU runtime not available')
        if torch.cuda.device_count() != 1 or index != 0:
            raise RuntimeError('isolate CosyVoice3 with CUDA_VISIBLE_DEVICES and visible device_index=0; use the TTS service')
        # Plain PyTorch path, no TensorRT/vLLM or FP16 assumptions on Pascal.
        with torch.cuda.device(index):
            model_path = local_path(config['model_path'])
            if not (model_path / 'cosyvoice3.yaml').is_file():
                raise ValueError('expected a local CosyVoice3 checkpoint')
            self.model = CosyVoice3(model_dir=str(model_path), load_trt=False,
                                    load_vllm=False, fp16=False)
        self.device_index = index
        # Current CV3 frontend accepts a path and loads its own rate-specific copies.
        self.prompt = str(licensed_voice(config))
        self.lock = threading.Lock()

    def synthesize(self, text, language, prosody):
        import torch
        if language not in self.languages:
            raise ValueError('CosyVoice3 target language unsupported')
        instructions = ['You are a helpful assistant.']
        rate = prosody.get('speech_rate', {}).get('words_per_second')
        if rate and rate > 3.5:
            instructions.append('Speak slightly faster, clearly.')
        elif rate and rate < 1.8:
            instructions.append('Speak slowly with natural pauses.')
        boundary = prosody.get('boundary_type')
        if boundary in ('question', 'question_exclamation'):
            instructions.append('Use a natural questioning intonation.')
        elif boundary == 'exclamation':
            instructions.append('Speak expressively with emphasis.')
        instruction = ' '.join(instructions) + '<|endofprompt|>'
        with self.lock, torch.cuda.device(self.device_index):
            for result in self.model.inference_instruct2(
                    text, instruction, self.prompt, stream=True):
                samples = result['tts_speech'].detach().cpu().numpy().reshape(-1)
                yield AudioPart(encode_pcm(samples), int(self.model.sample_rate))


class ChatterboxTTS:
    languages = frozenset(('ru', 'en'))
    streaming = 'full_utterance_then_transport_chunks'
    prosody_controls = ('exaggeration', 'punctuation')

    def __init__(self, config):
        from chatterbox.mtl_tts import ChatterboxMultilingualTTS
        self.model_revision = config.get('t3_model', 'v2')
        if self.model_revision not in ('v2', 'v3'):
            raise ValueError('unsupported Chatterbox model revision')
        model_path = local_path(config['model_path'])
        options = {'device': config.get('device', 'cuda:0')}
        if 't3_model' in inspect.signature(ChatterboxMultilingualTTS.from_local).parameters:
            options['t3_model'] = self.model_revision
        elif self.model_revision != 'v2':
            raise ValueError('Chatterbox V3 requires the pinned git revision, not the 0.1.7 wheel')
        if 'voice_path' not in config and not (model_path/'conds.pt').is_file():
            raise ValueError('default voice conditioning is missing')
        self.model = ChatterboxMultilingualTTS.from_local(model_path, **options)
        self.prompt = str(licensed_voice(config)) if 'voice_path' in config else None
        self.lock = threading.Lock()

    def synthesize(self, text, language, prosody):
        if language not in self.languages:
            raise ValueError('Chatterbox target language unsupported')
        expressive = prosody.get('boundary_type') in ('exclamation', 'question_exclamation')
        with self.lock:
            result = self.model.generate(text, language_id=language,
                                         audio_prompt_path=self.prompt,
                                         exaggeration=.65 if expressive else .5, cfg_weight=.5)
            samples = result.detach().cpu().numpy().reshape(-1)
        # One model result; splitting later does not make inference streaming.
        yield AudioPart(encode_pcm(samples), int(self.model.sr))


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class RemoteTTS:
    """TTS in a separate pinned process/GPU, with capabilities read from it."""
    def __init__(self, config):
        url = urlsplit(config['url'])
        local = url.scheme == 'http' and url.hostname in ('127.0.0.1', '::1', 'localhost')
        if (url.scheme != 'https' and not local) or not url.hostname or url.username or url.password or url.path not in ('', '/') or url.query or url.fragment:
            raise ValueError('TTS requires an HTTPS origin or loopback service')
        self.base = config['url'].rstrip('/')
        self.token = os.environ.get(config.get('token_env', 'EMERGMESH_TTS_TOKEN'), '')
        if not 32 <= len(self.token) <= 4096:
            raise ValueError('TTS service token unavailable')
        self.opener = urllib.request.build_opener(
            urllib.request.ProxyHandler({}), _NoRedirect(),
            urllib.request.HTTPSHandler(context=ssl.create_default_context(cafile=config.get('ca_file'))))
        request = urllib.request.Request(self.base+'/v2/capabilities',
                                        headers={'Authorization': 'Bearer '+self.token})
        with self.opener.open(request, timeout=5) as response:
            data = response.read(32769)
            if len(data) > 32768:
                raise ValueError('oversized TTS capabilities')
            self.remote_capabilities = json.loads(data)
        if self.remote_capabilities.get('schema') != 'emergmesh.voice.tts.v2':
            raise ValueError('incompatible TTS service')
        self.languages = frozenset(self.remote_capabilities['languages'])
        self.streaming = 'see_per_language_remote_capabilities'
        self.prosody_controls = ('see_remote_capabilities',)

    def synthesize(self, text, language, prosody):
        if language not in self.languages:
            raise ValueError('remote TTS language unsupported')
        body = json.dumps({'text': text, 'language': language, 'prosody': prosody}, allow_nan=False).encode()
        if len(body) > 32768:
            raise ValueError('TTS request exceeds budget')
        request = urllib.request.Request(self.base+'/v2/synthesize', data=body, method='POST',
            headers={'Authorization': 'Bearer '+self.token, 'Content-Type': 'application/json'})
        total = 0
        with self.opener.open(request, timeout=30) as response:
            if response.headers.get_content_type() != 'application/x-ndjson':
                raise ValueError('invalid TTS response format')
            while True:
                line = response.readline(32769)
                if not line or len(line) > 32768:
                    raise ValueError('truncated or oversized TTS stream')
                event = json.loads(line)
                if event.get('type') == 'done':
                    return
                if event.get('type') != 'audio':
                    raise RuntimeError('TTS service rejected synthesis')
                pcm = base64.b64decode(event['pcm'], validate=True)
                total += len(pcm)
                if total > 48_000*2*2*30:
                    raise ValueError('TTS output exceeds budget')
                # PCMFrame validates rates, alignment and finite metadata.
                frame = PCMFrame(pcm, event['sample_rate'], event['channels'], 0, 0.)
                if frame.duration_s > .120001:
                    raise ValueError('oversized TTS transport chunk')
                yield AudioPart(pcm, frame.sample_rate, frame.channels)


TTS_TYPES = {'piper': PiperTTS, 'cosyvoice3': CosyVoice3TTS,
             'chatterbox': ChatterboxTTS, 'remote': RemoteTTS}


class Pipeline:
    def __init__(self, config: dict):
        if config.get('schema') != 'emergmesh.voice.models.v2':
            raise ValueError('unsupported model configuration')
        if config['asr'].get('backend') != 'faster-whisper':
            raise ValueError('unsupported ASR adapter')
        self.asr = FasterWhisperASR(config['asr'])
        self.mt = {pair: MarianCT2(value) for pair, value in config.get('mt', {}).items()}
        self.tts = {}
        cache = {}
        types = TTS_TYPES
        for language, value in config['tts'].items():
            kind = value['backend']
            if kind not in types:
                raise ValueError('unsupported TTS adapter')
            key = json.dumps(value, sort_keys=True)
            if key not in cache:
                cache[key] = types[kind](value)
            self.tts[language] = cache[key]
            if language not in self.tts[language].languages:
                raise ValueError('configured language unsupported by TTS')

    def capabilities(self):
        return {'schema': 'emergmesh.voice.capabilities.v2',
                'asr': {'backend': 'faster-whisper', 'streaming': self.asr.streaming,
                        'languages': sorted(self.asr.languages)},
                'translation_pairs': sorted(self.mt),
                'tts': {lang: {'backend': type(backend).__name__,
                                'streaming': backend.streaming,
                                'prosody_controls': backend.prosody_controls,
                                'model_revision': getattr(backend, 'model_revision', None),
                                'remote': getattr(backend, 'remote_capabilities', None)}
                        for lang, backend in self.tts.items()},
                'source_voice_transfer': False, 'full_prosody_transfer_validated': False,
                'acoustic_echo_cancellation': False, 'end_to_end_latency_ms': None}

    def prepare(self, frame, source_lang, target_lang):
        if target_lang not in self.tts:
            raise ValueError('target TTS unavailable')
        begin = time.perf_counter()
        speech = self.asr.transcribe(frame, source_lang)
        after_asr = time.perf_counter()
        if not speech.text:
            return None
        actual = speech.language if source_lang == 'auto' else source_lang
        if actual not in self.asr.languages:
            raise ValueError('detected language unsupported')
        if actual == target_lang:
            translated = speech.text
        else:
            pair = f'{actual}:{target_lang}'
            if pair not in self.mt:
                raise ValueError('direct MT pair unavailable')
            translated = self.mt[pair].translate(speech.text)
        if not translated:
            raise ValueError('empty translation')
        after_mt = time.perf_counter()
        sidecar = extract_prosody(frame, text=speech.text)
        done = time.perf_counter()
        return {'source_text': speech.text, 'translated_text': translated,
                'source_lang': actual, 'target_lang': target_lang, 'prosody': sidecar,
                'asr_ms': (after_asr-begin)*1000,
                'mt_ms': (after_mt-after_asr)*1000,
                'prosody_ms': (done-after_mt)*1000,
                'asr_rtf': (after_asr-begin)/frame.duration_s}

    def synthesize(self, prepared):
        return self.tts[prepared['target_lang']].synthesize(
            prepared['translated_text'], prepared['target_lang'], prepared['prosody'])
