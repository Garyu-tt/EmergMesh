"""Offline ASR scheduling profiles using one real resident FasterWhisperASR.

Exactly three fixed FLEURS six-second inputs, four segmenter profiles, bundled
Silero and the current default LocalAgreement policy. Audio becomes available
on a labelled source-sample timeline; execution is NOT paced in real time.
No MT, TTS, WebSocket, audio device or end-to-end latency is measured here.
"""
from __future__ import annotations

import argparse
from dataclasses import dataclass
import json
from pathlib import Path
import time
import wave

import numpy as np
from scipy.signal import resample_poly

from . import benchmark as common
from .audio import PCMFrame, StreamingSegmenter, encode_pcm
from .hardware_probe import GpuSampler, package_versions, probe_hardware
from .streaming_asr import LocalAgreementContext, joined_words

SCHEMA = 'emergmesh.streaming-asr-profile.v1'
RATE, PACKET_FRAMES, INPUT_SECONDS = 48000, 960, 6
PROFILES_MS = (400, 600, 800, 1200)
ROUTES = (('ru', 'en'), ('en', 'uk'), ('uk', 'ru'))
NETWORK_RECIPE_SHA256 = '889e0065ca1d960e6a4cba9c15fdd2b186769c053c5f5aa33a707137e62d8ffc'
POLICY_FIELDS = ('max_context_seconds', 'min_decode_seconds', 'min_update_seconds',
                 'endpoint_silence_seconds', 'right_context_seconds',
                 'timestamp_tolerance_seconds', 'min_commit_words')


@dataclass(frozen=True)
class Case:
    metadata: dict
    pcm16: bytes
    pcm48: bytes
    original_seconds: float
    network_target: str


def load_cases(path):
    """Use exactly network_smoke.py's first per-language sample and conversion."""
    path = Path(path).resolve(strict=True)
    manifest_hash, samples = common.load_corpus(path)
    cases = []
    for language, target in ROUTES:
        source = next((sample for sample in samples if sample.metadata['language'] == language), None)
        if source is None:
            raise ValueError('fixed network comparison requires ru, en and uk')
        item = source.metadata
        consent = item['consent']
        proof = json.loads(common._read_bounded(common._local_path(path.parent, consent['file'], 'consent.file'), 262144))
        if (item.get('source', {}).get('dataset') != 'google/fleurs'
                or item.get('scenario_detail') != 'natural_read_speech_FLEURS_test'
                or consent['basis'] != 'licensed_dataset' or consent['voice_identity_allowed'] is not False
                or proof.get('license') != 'CC-BY-4.0' or proof.get('voice_identity_allowed') is not False):
            raise ValueError('fixed licensed FLEURS input without voice identity transfer required')
        source_path = common._local_path(path.parent, item['path'], 'path')
        with wave.open(str(source_path), 'rb') as reader:
            if (reader.getframerate(), reader.getnchannels(), reader.getsampwidth(), reader.getcomptype()) != (16000, 1, 2, 'NONE'):
                raise ValueError('network comparison source must be mono16k PCM16')
            pcm16 = reader.readframes(16000 * INPUT_SECONDS)
        if len(pcm16) != 16000 * INPUT_SECONDS * 2:
            raise ValueError('fixed comparison requires six complete source seconds')
        samples16 = np.frombuffer(pcm16, dtype='<i2').astype(np.float32) / 32768
        floats48 = resample_poly(samples16, 3, 1, window=('kaiser', 8.6)).astype(np.float32)
        # Match the real network helper's 20ms quantization, including any
        # interpolation overshoot at its PCM16 transport edge; no peak gain.
        pcm48 = b''.join(encode_pcm(floats48[i:i + PACKET_FRAMES])
                         for i in range(0, len(floats48), PACKET_FRAMES))
        cases.append(Case(dict(item), pcm16, pcm48, source.info.seconds, target))
    return manifest_hash, cases


def load_config(path):
    path = Path(path).resolve(strict=True)
    raw = common._read_bounded(path, 262144)
    worker = json.loads(raw)
    supplied = worker.get('asr') if isinstance(worker, dict) else None
    if not isinstance(supplied, dict) or supplied.get('backend') != 'faster-whisper':
        raise ValueError('existing worker config.asr must select faster-whisper')
    config = dict(supplied)
    model = Path(config['model_path']).expanduser()
    if not model.is_absolute():
        model = path.parent / model
    config['model_path'] = str(model.resolve(strict=True))
    # Keep one policy across all profiles; only segmenter max_ms changes.
    config['streaming'] = {'max_context_seconds': 8.}
    return config, {'worker_config_sha256': common.sha256(raw),
                    'supplied_asr_sha256': common.sha256(json.dumps(supplied, sort_keys=True).encode()),
                    'effective_asr_sha256': common.sha256(json.dumps(config, sort_keys=True).encode()),
                    'supplied_streaming_settings_overridden_with_defaults': bool(supplied.get('streaming'))}


class ObservedContext(LocalAgreementContext):
    """Observe the actual adapter callbacks without substituting model or VAD."""
    def process(self, frame, language, decode, vad, *, final=False):
        self.observations = []
        self.last_diagnostics = {}  # Idempotent final must not reuse old metrics.

        def observed(kind, function, audio, *args):
            started = time.monotonic_ns()
            try:
                result = function(audio, *args)
            except BaseException as error:
                self.observations.append({'kind': kind, 'started_monotonic_ns': started,
                                          'elapsed_ms': (time.monotonic_ns() - started) / 1e6,
                                          'status': 'failed', 'error_type': type(error).__name__})
                raise
            ended = time.monotonic_ns()
            row = {'kind': kind, 'started_monotonic_ns': started, 'ended_monotonic_ns': ended,
                   'elapsed_ms': (ended - started) / 1e6, 'status': 'ok',
                   'model_input_seconds': len(audio) / 16000,
                   'model_input_float32_sha256': common.sha256(audio.astype('<f4', copy=False).tobytes())}
            if kind == 'decode':
                row.update(hypothesis_language=result.language, hypothesis_text=joined_words(result.words),
                           words=[{'text': word.text, 'start_s': word.start, 'end_s': word.end,
                                   'probability': word.probability} for word in result.words])
            else:
                row['speech_intervals_16k'] = result
            self.observations.append(row)
            return result

        return super().process(frame, language,
            lambda audio, selected: observed('decode', decode, audio, selected),
            lambda audio: observed('vad', vad, audio), final=final)


def run_profile(asr, case, maximum, emit, *, epoch=1, counters=None):
    if maximum not in PROFILES_MS:
        raise ValueError('profile outside fixed comparison budget')
    counters = counters if counters is not None else {'decode': 0}
    context = ObservedContext('incoming', epoch, **asr.streaming_config)
    segmenter = StreamingSegmenter(target_ms=min(400, maximum), max_ms=maximum, context_ms=0)
    profile = {'case_id': case.metadata['id'], 'language': case.metadata['language'], 'max_ms': maximum}
    policy = {key: getattr(context, key) for key in POLICY_FIELDS}
    emit('profile_start', **profile, policy=policy, target_ms=400, context_ms=0,
         warm_state='one resident model; first actual decode is labelled separately')
    began = time.monotonic_ns()
    commits, updates, decode_ms, policy_ms = [], 0, [], []

    def update(frame, available, final=False):
        nonlocal updates
        updates += 1
        started = time.monotonic_ns()
        result, error = None, None
        try:
            result = asr.transcribe_incremental(context, frame, profile['language'], final)
        except BaseException as exc:
            error = exc
        ended = time.monotonic_ns()
        policy_ms.append((ended - started) / 1e6)
        for observed in getattr(context, 'observations', []):
            row = dict(observed)
            if row['kind'] == 'decode':
                row['inference_ordinal_after_model_load'] = counters['decode']
                row['first_inference_after_model_load'] = counters['decode'] == 0
                counters['decode'] += 1
                decode_ms.append(row['elapsed_ms'])
            emit('callback', **profile, update=updates, source_audio_available_s=available, **row)
        fields = {'update': updates, 'final': final, 'source_audio_available_s': available,
                  'started_monotonic_ns': started, 'ended_monotonic_ns': ended,
                  'policy_call_ms': (ended - started) / 1e6,
                  'diagnostics': dict(context.last_diagnostics), 'committed_text': None,
                  'input_segment': None if frame is None else {
                      'source_start_frame': frame.source_start_frame, 'frames': frame.frames,
                      'pcm_sha256': common.sha256(frame.pcm)}}
        if result is not None:
            commit = {'text': result.text, 'source_audio_available_s': available,
                      'source_start_frame': result.frame.source_start_frame,
                      'source_frames': result.frame.frames, 'source_pcm_sha256': common.sha256(result.frame.pcm),
                      'words_relative_to_committed_source': result.words,
                      'confirmation': result.diagnostics.get('confirmation')}
            commits.append(commit)
            fields.update(committed_text=result.text, commit=commit)
        emit('update', **profile, **fields)
        if error is not None:
            raise error
        return result

    for start in range(0, len(case.pcm48) // 2, PACKET_FRAMES):
        data = case.pcm48[start * 2:(start + PACKET_FRAMES) * 2]
        frame = PCMFrame(data, RATE, 1, start // PACKET_FRAMES, start / RATE, start)
        available = (start + frame.frames) / RATE
        for segment in segmenter.feed(frame):
            update(segment, available)
    for segment in segmenter.flush():
        update(segment, INPUT_SECONDS)
    # Same bounded explicit drain as the worker: preserve a deferred gap tail.
    for _ in range(2):
        if update(None, INPUT_SECONDS, final=True) is None:
            break
    summary = dict(profile, updates=updates, model_decode_calls=len(decode_ms), commits=commits,
                   full_committed_text=' '.join(commit['text'] for commit in commits),
                   first_commit_source_audio_available_s=commits[0]['source_audio_available_s'] if commits else None,
                   decode_callback_ms_total=sum(decode_ms), policy_call_ms_total=sum(policy_ms),
                   decode_compute_rtf_input=sum(decode_ms) / (INPUT_SECONDS * 1000),
                   policy_compute_rtf_input=sum(policy_ms) / (INPUT_SECONDS * 1000),
                   observed_profile_wall_ms=(time.monotonic_ns() - began) / 1e6,
                   wer=None, cer=None, reference_is_time_aligned_to_excerpt=False,
                   end_to_end_latency_ms=None, realtime_execution=False)
    emit('profile_end', **summary)
    return summary


def save_input(path, pcm, rate):
    with wave.open(str(path), 'wb') as writer:
        writer.setnchannels(1)
        writer.setsampwidth(2)
        writer.setframerate(rate)
        writer.writeframes(pcm)
    return {'path': path.name, 'wav_sha256': common.sha256(path.read_bytes()), 'pcm_sha256': common.sha256(pcm)}


def run(args):
    out = Path(args.out).expanduser().resolve()
    out.mkdir(parents=True, exist_ok=False)
    log = common.JsonlWriter(out / 'measurements.jsonl')
    def emit(event, **fields):
        log.emit(event, schema=SCHEMA, **fields)
    try:
        config, config_hashes = load_config(args.config)
        manifest_hash, cases = load_cases(args.manifest)
        sources = {name: common.sha256(Path(__file__).with_name(name).read_bytes()) for name in
                   ('streaming_benchmark.py', 'audio.py', 'streaming_asr.py', 'backends.py', 'benchmark.py', 'hardware_probe.py')}
        emit('run_start', **config_hashes, sources_sha256=sources, corpus_manifest_sha256=manifest_hash,
             network_recipe_source_sha256=NETWORK_RECIPE_SHA256, cases=3, profiles=list(PROFILES_MS),
             measurement_scope='offline actual incremental ASR compute and source-availability policy',
             source_clock='sample timeline placeholders; never real capture timestamps',
             source_audio_available_is_wall_clock=False, realtime_execution=False,
             timing_scope='decode callback includes real lazy model materialization/confidence filter; policy includes instrumentation; neither includes MT/TTS',
             real_audio_path_verified=False, end_to_end_latency_ms=None, packages=package_versions(True),
             hardware=probe_hardware(False), asr_device=config.get('device', 'cuda'),
             asr_device_index=int(config.get('device_index', 0)), compute_type=config.get('compute_type', 'int8_float32'))
        emit('model_inventory', inventory=common.model_inventory(Path(config['model_path'])),
             file_cache='weight inventory warms file cache before the single model load')
        for case in cases:
            name = case.metadata['language']
            emit('input', case_id=case.metadata['id'], source_sha256=case.metadata['sha256'],
                 source_revision=case.metadata['source'].get('revision'), source_original_seconds=case.original_seconds,
                 input16=save_input(out / (name + '-input16.wav'), case.pcm16, 16000),
                 input48=save_input(out / (name + '-input48.wav'), case.pcm48, RATE),
                 input_seconds=INPUT_SECONDS, crop_start_frame16=0, crop_frames16=96000,
                 network_direction=name + '->' + case.network_target, corpus_direction=case.metadata['direction'],
                 preprocessing='raw mono16 PCM16 -> float32 -> resample_poly(3,1,kaiser8.6) -> per20ms PCM16; no fixture gain',
                 full_clip_reference=case.metadata['reference'], reference_sha256=case.metadata['reference_sha256'],
                 reference_is_time_aligned_to_excerpt=False, wer=None, cer=None, consent=case.metadata['consent'])
        with GpuSampler(lambda sample: emit('gpu_sample', **sample), args.gpu_interval):
            from .backends import FasterWhisperASR
            started = time.monotonic_ns()
            asr = FasterWhisperASR(config)
            emit('model_load', elapsed_ms=(time.monotonic_ns() - started) / 1e6,
                 model_load_count=1, vad='actual bundled Silero CPU via FasterWhisperASR.transcribe_incremental')
            summaries, counters = [], {'decode': 0}
            for case in cases:
                for maximum in PROFILES_MS:
                    summaries.append(run_profile(asr, case, maximum, emit,
                                                 epoch=len(summaries) + 1, counters=counters))
        result = {'schema': SCHEMA, 'status': 'observed', 'profiles': summaries,
                  'realtime_execution': False, 'real_audio_path_verified': False,
                  'end_to_end_latency_ms': None, 'wer': None, 'cer': None}
        (out / 'summary.json').write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
        emit('run_end', profile_count=len(summaries), actual_decode_count=counters['decode'])
        return 0
    except Exception as error:
        emit('run_failed', error_type=type(error).__name__, detail=str(error)[:512])
        raise
    finally:
        log.close()


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', required=True, help='existing worker JSON; uses only asr field')
    parser.add_argument('--manifest', required=True, help='fixed FLEURS nine-clip manifest')
    parser.add_argument('--out', required=True, help='new result directory; no overwrites')
    parser.add_argument('--gpu-interval', type=float, default=.5)
    args = parser.parse_args(argv)
    if not .1 <= args.gpu_interval <= 10:
        parser.error('GPU sample interval must be 0.1..10 seconds')
    return run(args)


if __name__ == '__main__':
    raise SystemExit(main())
