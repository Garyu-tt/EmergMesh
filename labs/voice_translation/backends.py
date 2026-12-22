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
import unicodedata
import urllib.request
from urllib.parse import urlsplit
import base64
import uuid

import numpy as np

from .audio import PCMFrame, encode_pcm, resample_frame
from .prosody import extract_prosody
from .streaming_asr import LocalAgreementContext, Hypothesis, Word
from .voice_profiles import (synthesis_reference, guard_profile_output, ConsentRequired,
                             ProfileScopeError, VoiceBinding, VoiceProfileError,
                             VoiceProfileLease)
from .voice_permissions import OperatorVoicePermissions
from .tts_errors import remote_frontend_rejection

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
    streaming = 'rolling_window_local_agreement_2'

    def __init__(self, config):
        from faster_whisper import WhisperModel
        from faster_whisper.vad import VadOptions, get_speech_timestamps, get_vad_model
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
        # faster-whisper bundles these Silero ONNX assets. Loading the cached
        # CPU session must succeed locally; there is no download fallback.
        self.vad_model = get_vad_model()
        self._get_speech_timestamps = get_speech_timestamps
        self.vad_options = VadOptions(threshold=.5, min_speech_duration_ms=120,
                                      min_silence_duration_ms=160, speech_pad_ms=30)
        self.streaming_config = dict(config.get('streaming', {}))
        allowed = {'max_context_seconds', 'min_decode_seconds', 'min_update_seconds',
                   'endpoint_silence_seconds', 'right_context_seconds',
                   'timestamp_tolerance_seconds', 'min_commit_words', 'phrase_wait_seconds'}
        if set(self.streaming_config) - allowed:
            raise ValueError('unsupported incremental ASR setting')
        LocalAgreementContext(**self.streaming_config)  # validate before serving
        if self.streaming_config.get('phrase_wait_seconds', 0):
            self.streaming = 'phrase_first_local_agreement_2'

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

    def new_context(self, direction, epoch):
        return LocalAgreementContext(direction, epoch, **self.streaming_config)

    def transcribe_incremental(self, context, frame, language, final=False):
        if not isinstance(context, LocalAgreementContext):
            raise TypeError('an isolated incremental ASR context is required')

        def detect_voice(analysis):
            return self._get_speech_timestamps(analysis, self.vad_options)

        def decode(analysis, requested_language):
            segments, info = self.model.transcribe(
                analysis, language=None if requested_language == 'auto' else requested_language,
                task='transcribe', beam_size=self.beam_size, temperature=0,
                word_timestamps=True, condition_on_previous_text=False,
                multilingual=(requested_language == 'auto'), vad_filter=False,
                no_speech_threshold=.6, log_prob_threshold=-1., compression_ratio_threshold=2.4,
                max_new_tokens=384)
            segments = list(segments)
            words = []
            for segment in segments:
                # VAD gates the original, uncut timeline. These model confidence
                # checks additionally reject low-confidence/no-speech segments;
                # they do not prove that accepted words are semantically correct.
                if (segment.avg_logprob < -1. or segment.compression_ratio > 2.4
                        or (segment.no_speech_prob > .6 and segment.avg_logprob < -.5)):
                    continue
                words.extend(Word(w.word, float(w.start), float(w.end), float(w.probability))
                             for w in (segment.words or ()))
            return Hypothesis(info.language, tuple(words))

        with self.lock:
            return context.process(frame, language, decode, detect_voice, final=final)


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


def normalize_piper_text(text, voice_config):
    """Normalize only a text-phoneme voice's supported graphemes.

    Piper 1.5 TEXT phonemization emits NFD codepoints; it otherwise warns and
    skips missing IDs. The pinned ukrainian_tts model has lowercase letters
    and ASCII apostrophe IDs, without uppercase/curly-apostrophe IDs. Keep
    letters, stress and punctuation instead of silently losing codepoints.
    Espeak/pinyin voices retain their own frontend unchanged.
    """
    kind = getattr(voice_config, 'phoneme_type', None)
    if getattr(kind, 'value', kind) != 'text':
        return text
    mapping = getattr(voice_config, 'phoneme_id_map', None)
    if not isinstance(mapping, dict) or not mapping:
        raise ValueError('Piper text voice requires a phoneme ID inventory')
    supported = {key for key, ids in mapping.items() if isinstance(key, str) and ids}
    normalized, unsupported = [], set()
    for character in unicodedata.normalize('NFD', text):
        replacement = character
        if character not in supported:
            lowered = character.lower()
            if len(lowered) == 1 and lowered in supported:
                replacement = lowered
            elif character in ('\u2018', '\u2019', '\u02bc') and "'" in supported:
                replacement = "'"
            elif character.isspace() and ' ' in supported:
                replacement = ' '
            else:
                unsupported.add(ord(character))
        normalized.append(replacement)
    if unsupported:
        codes = ', '.join(f'U+{value:04X}' for value in sorted(unsupported)[:16])
        raise ValueError('Piper text voice has unsupported codepoints: ' + codes)
    return ''.join(normalized)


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
        text = normalize_piper_text(text, self.voice.config)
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
    runtime_voice_profiles = True

    def __init__(self, config):
        self.require_runtime_profile = config.get('require_runtime_profile', False)
        if type(self.require_runtime_profile) is not bool:
            raise ValueError('require_runtime_profile must be boolean')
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
        self.prompt = None if self.require_runtime_profile else str(licensed_voice(config))
        self.lock = threading.Lock()
        self._profile_poisoned = False

    def synthesize(self, text, language, prosody, *, voice_profile=None, voice_binding=None):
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
        with synthesis_reference(voice_profile, voice_binding,
                                 required=self.require_runtime_profile) as reference:
            with self.lock, torch.cuda.device(self.device_index):
                if self._profile_poisoned:
                    raise RuntimeError('interrupted CosyVoice profile inference requires worker process recycle')
                guard_profile_output(voice_profile, voice_binding)
                # Empty speaker id forces per-call prompt extraction; never use
                # frontend.spk2info entries from another speaker/session.
                iterator = self.model.inference_instruct2(
                    text, instruction, str(reference) if reference is not None else self.prompt,
                    zero_shot_spk_id='', stream=True)
                completed, native_started = False, False
                try:
                    while True:
                        guard_profile_output(voice_profile, voice_binding)
                        native_started = True
                        try:
                            result = next(iterator)
                        except StopIteration:
                            completed = True
                            break
                        guard_profile_output(voice_profile, voice_binding)
                        samples = result['tts_speech'].detach().cpu().numpy().reshape(-1)
                        guard_profile_output(voice_profile, voice_binding)
                        yield AudioPart(encode_pcm(samples), int(self.model.sample_rate))
                finally:
                    if native_started and not completed:
                        # Stock upstream lacks finally around its per-UUID
                        # token/mel dictionaries and producer thread. Reject
                        # reuse instead of exposing stale speaker state.
                        self._profile_poisoned = True
                    close = getattr(iterator, 'close', None)
                    if close is not None:
                        close()


class ChatterboxTTS:
    languages = frozenset(('ru', 'en'))
    streaming = 'full_utterance_then_transport_chunks'
    prosody_controls = ('exaggeration', 'punctuation')
    runtime_voice_profiles = True

    def __init__(self, config):
        self.require_runtime_profile = config.get('require_runtime_profile', False)
        if type(self.require_runtime_profile) is not bool:
            raise ValueError('require_runtime_profile must be boolean')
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
        if not self.require_runtime_profile and 'voice_path' not in config and not (model_path/'conds.pt').is_file():
            raise ValueError('default voice conditioning is missing')
        self.model = ChatterboxMultilingualTTS.from_local(model_path, **options)
        self.prompt = (str(licensed_voice(config))
                       if not self.require_runtime_profile and 'voice_path' in config else None)
        if self.require_runtime_profile:
            self.model.conds = None  # no packaged/fixed-voice fallback in live mode
        self.lock = threading.Lock()

    def synthesize(self, text, language, prosody, *, voice_profile=None, voice_binding=None):
        if language not in self.languages:
            raise ValueError('Chatterbox target language unsupported')
        expressive = prosody.get('boundary_type') in ('exclamation', 'question_exclamation')
        with synthesis_reference(voice_profile, voice_binding,
                                 required=self.require_runtime_profile) as reference:
            with self.lock:
                guard_profile_output(voice_profile, voice_binding)
                original_conditions = self.model.conds
                if reference is not None:
                    self.model.conds = None
                try:
                    result = self.model.generate(text, language_id=language,
                        audio_prompt_path=str(reference) if reference is not None else self.prompt,
                        exaggeration=.65 if expressive else .5, cfg_weight=.5)
                    guard_profile_output(voice_profile, voice_binding)
                    samples = result.detach().cpu().numpy().reshape(-1)
                    pcm = encode_pcm(samples)
                finally:
                    if reference is not None:
                        # prepare_conditionals writes a shared model.conds.
                        # Release this speaker's tensors before yielding.
                        self.model.conds = None if self.require_runtime_profile else original_conditions
            guard_profile_output(voice_profile, voice_binding)
            # One model result; splitting later does not make inference streaming.
            yield AudioPart(pcm, int(self.model.sr))


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class RemoteTTS:
    """Resident TTS bridge; only typed, live leases can export a voice reference."""
    MAX_PROFILE_BODY = 4 * 1024**2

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
        self.recycle_required = any(value.get('recycle_required') is True
                                    for value in self.remote_capabilities['languages'].values())
        self.streaming = 'see_per_language_remote_capabilities'
        self.prosody_controls = ('see_remote_capabilities',)
        identity = self.remote_capabilities.get('voice_identity') or {}
        profile_languages = frozenset(language for language, value in
            self.remote_capabilities['languages'].items()
            if value.get('runtime_voice_profiles') is True
            and value.get('requires_runtime_profile') is True)
        self.profile_languages = (profile_languages.intersection(identity.get('languages', ()))
                                  if identity.get('enabled') is True else frozenset())
        self.runtime_voice_profiles = bool(self.profile_languages)
        self.require_runtime_profile = (self.runtime_voice_profiles
                                        and identity.get('identity_required') is True)
        if config.get('require_runtime_profile') is True and not self.require_runtime_profile:
            raise ValueError('remote TTS does not provide the required consent-gated identity route')

    def _voice_control(self, path, value):
        body = json.dumps(value, allow_nan=False).encode()
        request = urllib.request.Request(self.base+path, data=body, method='POST',
            headers={'Authorization': 'Bearer '+self.token, 'Content-Type': 'application/json'})
        with self.opener.open(request, timeout=2) as response:
            data = response.read(2049)
            if len(data) > 2048:
                raise ValueError('oversized TTS control response')
            result = json.loads(data)
            if not isinstance(result, dict) or result.get('ok') is not True:
                raise RuntimeError('TTS voice control rejected')
            return result

    def revoke_voice(self, binding):
        """Durable permission withdrawal; the caller persists its authority first."""
        if not isinstance(binding, VoiceBinding):
            raise ProfileScopeError('typed voice binding required for revocation')
        return self._voice_control('/v2/voice/revoke',
            {'session_id': binding.session_id, 'speaker_id': binding.speaker_id,
             'direction': binding.direction, 'epoch': binding.epoch})

    def synthesize(self, text, language, prosody, *, voice_profile=None, voice_binding=None):
        if language not in self.languages:
            raise ValueError('remote TTS language unsupported')
        value = {'text': text, 'language': language, 'prosody': prosody}
        request_id, watcher = None, None
        watch_done = threading.Event()
        cancellation_sent = threading.Event()
        if voice_profile is None:
            if self.require_runtime_profile or voice_binding is not None:
                raise ConsentRequired('remote identity synthesis requires an approved speaker profile')
            path, budget = '/v2/synthesize', 32768
        else:
            if (not isinstance(voice_profile, VoiceProfileLease)
                    or not isinstance(voice_binding, VoiceBinding)):
                raise ProfileScopeError('typed voice lease and exact job binding required')
            if language not in self.profile_languages:
                raise ValueError('remote TTS cannot preserve the approved identity in this language')
            snapshot = voice_profile.export_snapshot(voice_binding)
            pcm = snapshot.pop('pcm')
            if type(pcm) is not bytes or not 1 <= len(pcm) <= 15*48000*2*2:
                raise ValueError('voice reference exceeds the transfer budget')
            snapshot['pcm_b64'] = base64.b64encode(pcm).decode('ascii')
            del pcm
            request_id = uuid.uuid4().hex
            value.update(voice_profile=snapshot, request_id=request_id)
            path, budget = '/v2/voice/synthesize', self.MAX_PROFILE_BODY
        body = json.dumps(value, allow_nan=False).encode()
        if len(body) > budget:
            raise ValueError('TTS request exceeds budget')
        request = urllib.request.Request(self.base+path, data=body, method='POST',
            headers={'Authorization': 'Bearer '+self.token, 'Content-Type': 'application/json'})
        # Release redundant mutable containers; the HTTP body owns the bounded
        # reference until this request ends. No PCM or consent evidence is logged.
        value.clear()

        def cancel_request():
            if request_id is not None and not cancellation_sent.is_set():
                cancellation_sent.set()
                try:
                    self._voice_control('/v2/voice/cancel', {'request_id': request_id})
                except Exception:
                    # The local lease gate still drops every returned chunk;
                    # remote transport/TTL monitoring independently retires it.
                    pass

        def watch_lease():
            while not watch_done.wait(.05):
                try:
                    guard_profile_output(voice_profile, voice_binding)
                except VoiceProfileError:
                    cancel_request()
                    return

        total, duration, audio_format, completed = 0, 0., None, False
        audio_seen = False
        try:
            guard_profile_output(voice_profile, voice_binding)
            if request_id is not None:
                watcher = threading.Thread(target=watch_lease, name='emergmesh-tts-lease', daemon=True)
                watcher.start()
            with self.opener.open(request, timeout=30) as response:
                if response.headers.get_content_type() != 'application/x-ndjson':
                    raise ValueError('invalid TTS response format')
                while True:
                    guard_profile_output(voice_profile, voice_binding)
                    line = response.readline(32769)
                    guard_profile_output(voice_profile, voice_binding)
                    if not line or len(line) > 32768:
                        raise ValueError('truncated or oversized TTS stream')
                    event = json.loads(line)
                    if not isinstance(event, dict):
                        raise ValueError('invalid TTS event')
                    if event.get('type') == 'done':
                        completed = True
                        return
                    if event.get('type') != 'audio':
                        # Poison is sticky for this loaded remote instance. A
                        # later input refusal cannot declare it healthy again.
                        self.recycle_required = self.recycle_required or event.get('recycle_required') is True
                        refusal = remote_frontend_rejection(event, audio_seen=audio_seen,
                                                            recycle_required=self.recycle_required)
                        if refusal is not None:
                            raise refusal
                        raise RuntimeError('TTS service rejected synthesis')
                    audio_seen = True  # Even a tiny/invalid native prefix forbids a soft refusal.
                    pcm = base64.b64decode(event['pcm'], validate=True)
                    total += len(pcm)
                    if total > 48_000*2*2*30:
                        raise ValueError('TTS output exceeds budget')
                    frame = PCMFrame(pcm, event['sample_rate'], event['channels'], 0, 0.)
                    duration += frame.duration_s
                    current_format = (frame.sample_rate, frame.channels)
                    if audio_format is None:
                        audio_format = current_format
                    if audio_format != current_format or duration > 30.000001:
                        raise ValueError('TTS output format changed or duration exceeded')
                    if frame.duration_s > .120001:
                        raise ValueError('oversized TTS transport chunk')
                    guard_profile_output(voice_profile, voice_binding)
                    yield AudioPart(pcm, frame.sample_rate, frame.channels)
        finally:
            watch_done.set()
            if not completed:
                cancel_request()
            if watcher is not None:
                watcher.join(timeout=2.1)


TTS_TYPES = {'piper': PiperTTS, 'cosyvoice3': CosyVoice3TTS,
             'chatterbox': ChatterboxTTS, 'remote': RemoteTTS}


class Pipeline:
    def __init__(self, config: dict):
        if config.get('schema') != 'emergmesh.voice.models.v2':
            raise ValueError('unsupported model configuration')
        if config['asr'].get('backend') != 'faster-whisper':
            raise ValueError('unsupported ASR adapter')
        self.voice_policy = OperatorVoicePermissions.from_config(config.get('voice_identity'))
        self._voice_vad_lock = threading.Lock()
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
                        'languages': sorted(self.asr.languages),
                        'context_isolation': 'direction_and_epoch',
                        'context_max_seconds': self.asr.streaming_config.get('max_context_seconds', 8.),
                        'vad': 'bundled_silero_cpu', 'code_switch_quality_verified': False},
                'translation_pairs': sorted(self.mt),
                'tts': {lang: {'backend': type(backend).__name__,
                                'streaming': backend.streaming,
                                'prosody_controls': backend.prosody_controls,
                                'model_revision': getattr(backend, 'model_revision', None),
                                'remote': getattr(backend, 'remote_capabilities', None)}
                        for lang, backend in self.tts.items()},
                'voice_identity': self.voice_capabilities(),
                'source_voice_transfer': False, 'full_prosody_transfer_validated': False,
                'acoustic_echo_cancellation': False, 'end_to_end_latency_ms': None}

    def profile_languages(self):
        result = []
        for language, backend in self.tts.items():
            if self.voice_recycle_required(language):
                continue
            if hasattr(backend, 'profile_languages'):
                capable = language in backend.profile_languages
            else:
                capable = (getattr(backend, 'runtime_voice_profiles', False)
                           and getattr(backend, 'require_runtime_profile', False))
            if capable:
                result.append(language)
        return sorted(result)

    def voice_recycle_required(self, language=None):
        backends = [self.tts[language]] if language in self.tts else self.tts.values()
        return any(getattr(backend, '_profile_poisoned', False)
                   or getattr(backend, 'recycle_required', False) for backend in backends)

    def voice_capabilities(self):
        policy = getattr(self, 'voice_policy', None)
        languages = self.profile_languages() if policy else []
        return {'version': 1, 'enabled': bool(policy and languages), 'languages': languages,
                'identity_required': bool(policy and policy.identity_required),
                'attribution': 'operator_configured_single_speaker',
                'speakers': policy.public_speakers() if policy else [],
                'enrollment_target_seconds': policy.target_seconds if policy else 6.,
                'min_voiced_seconds': policy.min_voiced_seconds if policy else 3.,
                'identity_quality_validated': False}

    def enrollment_speech(self, frame):
        """CPU Silero on a bounded consented window; no speaker recognition."""
        analysis = resample_frame(frame, 16000, mono=True).samples()
        with self._voice_vad_lock:
            spans = self.asr._get_speech_timestamps(analysis, self.asr.vad_options)
        return [(span['start']/16000., span['end']/16000.) for span in spans]

    def revoke_voice(self, binding):
        errors = []
        for backend in {id(x): x for x in self.tts.values()}.values():
            revoke = getattr(backend, 'revoke_voice', None)
            if revoke is not None:
                try:
                    revoke(binding)
                except Exception as error:
                    errors.append(type(error).__name__)
        return errors

    def new_asr_context(self, direction, epoch):
        return self.asr.new_context(direction, epoch)

    def prepare(self, frame, source_lang, target_lang, asr_context=None, final=False):
        if target_lang not in self.tts:
            raise ValueError('target TTS unavailable')
        begin = time.perf_counter()
        stream_result = None
        if asr_context is None:
            if frame is None:
                return None
            speech = self.asr.transcribe(frame, source_lang)
        else:
            stream_result = self.asr.transcribe_incremental(asr_context, frame, source_lang, final)
            if stream_result is None:
                return None
            frame = stream_result.frame
            speech = Speech(stream_result.text, stream_result.language, stream_result.words)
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
        prepared = {'source_text': speech.text, 'translated_text': translated,
                'source_lang': actual, 'target_lang': target_lang, 'prosody': sidecar,
                'asr_ms': (after_asr-begin)*1000,
                'mt_ms': (after_mt-after_asr)*1000,
                'prosody_ms': (done-after_mt)*1000,
                'asr_rtf': (after_asr-begin)/frame.duration_s}
        if stream_result is not None:
            # Internal PCM never goes into JSON; the worker pops this field and
            # uses it for the original source span of committed text/playback.
            prepared['_source_frame'] = frame
            prepared['asr_stream'] = stream_result.diagnostics
            context_seconds = stream_result.diagnostics['context_seconds']
            new_seconds = stream_result.diagnostics['new_audio_seconds']
            prepared['asr_rtf'] = (after_asr-begin)/context_seconds
            prepared['asr_rtf_scope'] = 'retained_context_audio'
            prepared['asr_new_audio_rtf'] = (after_asr-begin)/new_seconds if new_seconds > 0 else None
        return prepared

    def synthesize(self, prepared, *, voice_profile=None, voice_binding=None):
        policy = getattr(self, 'voice_policy', None)
        if policy and policy.identity_required and voice_profile is None:
            raise ConsentRequired('identity-required pipeline has no ready speaker profile')
        backend = self.tts[prepared['target_lang']]
        if voice_profile is not None:
            if prepared['target_lang'] not in self.profile_languages():
                raise ConsentRequired('target backend cannot preserve the approved live voice')
            return backend.synthesize(prepared['translated_text'], prepared['target_lang'], prepared['prosody'],
                                      voice_profile=voice_profile, voice_binding=voice_binding)
        return backend.synthesize(prepared['translated_text'], prepared['target_lang'], prepared['prosody'])
