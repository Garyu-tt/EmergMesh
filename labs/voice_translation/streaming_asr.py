"""Bounded per-session ASR context with LocalAgreement-2 confirmation.

Policy reference: https://github.com/ufal/whisper_streaming (MIT), and
https://aclanthology.org/2023.ijcnlp-demo.3/ . This is a small independent
implementation, not a vendored model or a claim of native streaming Whisper.
Only hypotheses from distinct newly available audio updates confirm a prefix.
Explicit/VAD end-of-utterance flush may emit the remaining current hypothesis;
its different confirmation reason is recorded. Model errors still propagate.

Original PCM is retained for up to eight seconds. Source positions never get
compressed across omitted segmenter gaps: bounded gaps contain explicit zero
padding with missing-source diagnostics; long gaps start a new audio window.
Consumers must use Result.frame for the source span of committed words.
"""
from __future__ import annotations

from dataclasses import dataclass, replace
import math
import re
import threading
import time
import unicodedata

from .audio import PCMFrame, resample_frame


@dataclass(frozen=True)
class Word:
    text: str
    start: float
    end: float
    probability: float = 1.


@dataclass(frozen=True)
class Hypothesis:
    language: str
    words: tuple[Word, ...]


@dataclass(frozen=True)
class _PositionedWord:
    text: str
    start: int
    end: int
    probability: float


@dataclass(frozen=True)
class Result:
    text: str
    language: str
    words: tuple
    frame: PCMFrame
    diagnostics: dict


def normalized_word(text):
    return ''.join(x for x in unicodedata.normalize('NFC', text).casefold() if x.isalnum())


def joined_words(words):
    # Whisper word objects normally contain their leading space. Accommodate
    # injected/test backends that return independent stripped word strings too.
    text = ''
    for word in words:
        value = word.text
        if text and value and not value[0].isspace() and value[0].isalnum():
            text += ' '
        text += value
    return text.strip()


class LocalAgreementContext:
    """One direction/epoch; never share this object between sessions.

    decode(audio16k, language) -> Hypothesis
    vad(audio16k) -> [{'start': sample16k, 'end': sample16k}, ...]

    Callers replace the whole context on cancellation/configuration. An older
    inference thread can finish with its captured old object without mutating
    the new epoch. No shared global audio or transcript buffer exists here.
    """
    def __init__(self, direction='incoming', epoch=0, *, max_context_seconds=8.,
                 min_decode_seconds=1., min_update_seconds=.25,
                 endpoint_silence_seconds=.18, right_context_seconds=.20,
                 timestamp_tolerance_seconds=.45, min_commit_words=3, phrase_wait_seconds=0.):
        if direction not in ('incoming', 'outgoing') or type(epoch) is not int or epoch < 0:
            raise ValueError('invalid ASR context identity')
        numbers = (max_context_seconds, min_decode_seconds, min_update_seconds,
                   endpoint_silence_seconds, right_context_seconds, timestamp_tolerance_seconds)
        if (not all(type(x) in (int, float) and math.isfinite(x) and x >= 0 for x in numbers)
                or not 2 <= max_context_seconds <= 8 or not .1 <= min_decode_seconds <= 2
                or not .02 <= min_update_seconds <= 1 or not .1 <= endpoint_silence_seconds <= 1
                or not .1 <= right_context_seconds <= 1 or not .1 <= timestamp_tolerance_seconds <= 1
                or type(min_commit_words) is not int or not 1 <= min_commit_words <= 8):
            raise ValueError('ASR streaming settings outside bounded budget')
        if (type(phrase_wait_seconds) not in (int, float)
                or not math.isfinite(phrase_wait_seconds)
                or not (phrase_wait_seconds == 0 or
                        1.0 <= phrase_wait_seconds <= min(4.0, max_context_seconds - 1.5))):
            raise ValueError('phrase wait outside bounded ASR context')
        self.phrase_wait_seconds = float(phrase_wait_seconds)
        self._phrase_prefix_mode = False
        self._phrase_boundary = None
        self.direction, self.epoch = direction, epoch
        self.max_context_seconds = float(max_context_seconds)
        self.min_decode_seconds, self.min_update_seconds = min_decode_seconds, min_update_seconds
        self.endpoint_silence_seconds, self.right_context_seconds = endpoint_silence_seconds, right_context_seconds
        self.timestamp_tolerance_seconds, self.min_commit_words = timestamp_tolerance_seconds, min_commit_words
        self._lock = threading.RLock()
        self._pcm = bytearray()
        self.rate = self.channels = None
        self.start = self.end = None
        self._anchor_source = self._anchor_clock = None
        self._first_onset = None
        self._last_sequence = None
        self._decode_end = None
        self._new_audio_frames = 0
        self._finalized_end = None
        self._committed_end = None
        self._emitted_end = None
        self._previous = []
        self._previous_language = None
        self._recent = []
        self._missing = []
        self._dropped_unconfirmed = 0
        self._output_sequence = 0
        self._active_source_language = None
        self.last_diagnostics = {}

    @property
    def buffered_seconds(self):
        return 0. if self.rate is None else len(self._pcm) / (self.rate * self.channels * 2)

    def _time(self, position):
        return self._anchor_clock + (position - self._anchor_source) / self.rate

    def _window_frame(self):
        onset = self._first_onset
        captured = self._time(self.start)
        if onset is None or onset < captured:
            onset = captured
        return PCMFrame(bytes(self._pcm), self.rate, self.channels, self._output_sequence,
                        captured, self.start, onset)

    def _append(self, frame):
        if frame.source_sample_rate != frame.sample_rate or frame.source_frame_count != frame.frames:
            raise ValueError('incremental ASR requires original-rate PCM with authoritative source positions')
        if self.rate is None:
            self.rate, self.channels = frame.sample_rate, frame.channels
            self.start = self.end = frame.source_start_frame
            self._anchor_source, self._anchor_clock = frame.source_start_frame, frame.capture_monotonic
            self._first_onset = frame.onset_monotonic
        if (frame.sample_rate, frame.channels) != (self.rate, self.channels):
            raise ValueError('format changed inside ASR epoch')
        if abs(frame.capture_monotonic - self._time(frame.source_start_frame)) > .1:
            raise ValueError('source sample positions and capture clock disagree')
        first, end = frame.source_start_frame, frame.source_start_frame + frame.frames
        if end <= self.end:
            # Replayed packets must not count as a second independent agreement.
            return 0
        if self._last_sequence is not None and frame.sequence <= self._last_sequence:
            raise ValueError('ASR input sequence replay with different audio span')
        width = self.channels * 2
        overlap = max(0, self.end - first)
        if overlap:
            compare_start = max(first, self.start)
            old = bytes(self._pcm[(compare_start-self.start)*width:(self.end-self.start)*width])
            incoming = frame.pcm[(compare_start-first)*width:overlap*width]
            if old != incoming:
                raise ValueError('overlapping ASR source PCM changed')
        gap = max(0, first - self.end)
        maximum = round(self.max_context_seconds * self.rate)
        if gap >= maximum:
            self._pcm.clear()
            self._previous.clear()
            self.start = first
            self._missing.clear()
        elif gap:
            self._pcm.extend(b'\0' * gap * width)
            self._missing.append((self.end, first))
        self._pcm.extend(frame.pcm[overlap*width:])
        self.end = end
        self._last_sequence = frame.sequence
        self._new_audio_frames += frame.frames - overlap
        excess = len(self._pcm)//width - maximum
        if excess > 0:
            cutoff = self.start + excess
            last_confirmed = self._committed_end if self._committed_end is not None else self.start
            self._dropped_unconfirmed += max(0, cutoff-max(last_confirmed, self.start))
            del self._pcm[:excess*width]
            self.start = cutoff
            self._previous = [w for w in self._previous if w.end > self.start]
            self._missing = [(max(a, self.start), b) for a, b in self._missing if b > self.start]
        return frame.frames - overlap

    def _position_words(self, hypothesis, speech_intervals):
        positioned = []
        tolerance = round(.08 * self.rate)
        last_start = self.start
        for word in hypothesis.words:
            if (not isinstance(word.text, str) or not word.text or len(word.text) > 400
                    or not normalized_word(word.text)
                    or not all(math.isfinite(x) for x in (word.start, word.end, word.probability))
                    or not 0 <= word.start <= word.end <= self.buffered_seconds + .1
                    or word.probability < .20):
                continue
            start = max(self.start, self.start + round(word.start*self.rate))
            end = min(self.end, self.start + round(word.end*self.rate))
            if start < last_start or end < start:
                continue
            last_start = start
            if self._committed_end is not None:
                if end <= self._committed_end + round(.02*self.rate):
                    continue
                # Boundary timestamp jitter can recreate the last confirmed word;
                # do not drop a genuine repeated word starting at/after the edge.
                if (self._recent and start < self._committed_end - round(.08*self.rate)
                        and end <= self._committed_end + round(.30*self.rate)
                        and normalized_word(word.text) == normalized_word(self._recent[-1].text)):
                    continue
            if not any(end >= a-tolerance and start <= b+tolerance for a, b in speech_intervals):
                continue
            positioned.append(_PositionedWord(word.text, start, end, word.probability))
            if len(positioned) > 384:
                raise ValueError('ASR word budget exceeded')
        return positioned

    def _commit(self, words, language, diagnostics):
        if not words:
            return None
        first = max(self.start, self._emitted_end if self._emitted_end is not None else self.start)
        end = min(self.end, max(first+1, words[-1].end))
        if end <= first:
            return None
        width = self.channels * 2
        pcm = bytes(self._pcm[(first-self.start)*width:(end-self.start)*width])
        captured = self._time(first)
        onset = max(captured, self._time(max(first, words[0].start)))
        if self._emitted_end is None and self._first_onset is not None:
            onset = max(captured, min(onset, self._first_onset))
        frame = PCMFrame(pcm, self.rate, self.channels, self._output_sequence,
                         captured, first, onset)
        self._output_sequence += 1
        self._committed_end = max(self._committed_end or 0, words[-1].end)
        self._emitted_end = end
        self._recent = (self._recent + words)[-12:]
        diagnostics = dict(diagnostics, committed_words=len(words), source_start_frame=first,
                           source_frames=end-first,
                           missing_source_frames=sum(max(0, min(b, end)-max(a, first)) for a,b in self._missing))
        relative = tuple((w.text, (w.start-first)/self.rate, (w.end-first)/self.rate) for w in words)
        return Result(joined_words(words), language, relative, frame, diagnostics)

    def _recognize(self, language, decode, vad, *, final=False, reason=None, totals=None):
        if not self._pcm or (final and self.end == self._finalized_end):
            return None
        # A source-clock gap is not newly received audio. Keep this denominator
        # independent of timestamp distance and explicitly inserted zero padding.
        fresh_frames = self._new_audio_frames
        stats = {'policy': ('phrase_first_local_agreement_2' if self.phrase_wait_seconds
                            else 'local_agreement_2'), 'context_seconds': self.buffered_seconds,
                 'new_audio_seconds': max(0, fresh_frames)/self.rate,
                 'context_start_frame': self.start, 'context_end_frame': self.end,
                 'dropped_unconfirmed_source_frames': self._dropped_unconfirmed,
                 'confirmation': 'pending', 'committed_words': 0,
                 'code_switch_quality_verified': False, 'end_to_end_latency_ms': None}
        self.last_diagnostics = stats
        if not final and (self.buffered_seconds < self.min_decode_seconds
                          or fresh_frames/self.rate < self.min_update_seconds):
            stats['waiting_for_audio'] = True
            return None
        analysis = resample_frame(self._window_frame(), 16000, mono=True).samples()
        begin = time.perf_counter()
        try:
            intervals16 = vad(analysis)
        finally:
            stats['vad_ms'] = (time.perf_counter()-begin)*1000
            if totals is not None:
                totals['total_vad_ms'] += stats['vad_ms']
        intervals = []
        for interval in intervals16:
            a, b = interval['start'], interval['end']
            if (type(a) is not int or type(b) is not int or not 0 <= a < b <= len(analysis)):
                raise ValueError('invalid local VAD source interval')
            intervals.append((self.start+round(a*self.rate/16000), self.start+round(b*self.rate/16000)))
        if not intervals or sum(b-a for a,b in intervals) < round(.12*self.rate):
            self._phrase_prefix_mode = False
            # A VAD-negative update is not proof that the retained audio
            # contains no speech. A later longer window may recover it.
            self._previous = []
            self._decode_end = self.end
            self._new_audio_frames = 0
            if final:
                self._finalized_end = self.end
            stats.update(no_speech=True, asr_model_ms=0., confirmation='no_speech')
            return None
        trailing = (self.end-intervals[-1][1])/self.rate
        endpoint = final or trailing >= self.endpoint_silence_seconds
        stats['trailing_silence_seconds'] = trailing
        if self.phrase_wait_seconds:
            # The rolling buffer includes old, already emitted speech. Waiting
            # time is measured on the remaining source interval, not on the
            # entire retained context (which would force permanent prefix mode).
            last_endpoint = max(self.start, self._phrase_boundary or self.start)
            # Do not use speech from the last finalized utterance to trigger
            # the next one or repeatedly decode a silent stream.
            if not any(b > last_endpoint for _, b in intervals):
                self._previous = []
                self._decode_end = self.end
                self._new_audio_frames = 0
                self._phrase_prefix_mode = False
                if endpoint:
                    self._finalized_end = self.end
                stats.update(no_speech=True, asr_model_ms=0., confirmation='no_new_speech')
                return None
            boundary = max(last_endpoint, self._committed_end or self.start)
            remaining = [(max(a, boundary), b) for a, b in intervals if b > boundary]
            pending_s = ((remaining[-1][1] - remaining[0][0])/self.rate
                         if remaining else 0.)
            stats['phrase_wait_seconds'] = self.phrase_wait_seconds
            stats['uncommitted_speech_span_seconds'] = pending_s
            if endpoint:
                self._phrase_prefix_mode = False
            elif not self._phrase_prefix_mode:
                if pending_s < self.phrase_wait_seconds:
                    # Re-evaluate VAD on the next fresh update. No decoder call
                    # or irreversible target-audio commit on this partial phrase.
                    self._new_audio_frames = 0
                    stats['waiting_for_phrase'] = True
                    return None
                self._phrase_prefix_mode = True
            stats['phrase_prefix_fallback'] = self._phrase_prefix_mode
        begin = time.perf_counter()
        if totals is not None:
            totals['total_asr_decode_count'] += 1
        try:
            hypothesis = decode(analysis, language)
        finally:
            stats['asr_model_ms'] = (time.perf_counter()-begin)*1000
            if totals is not None:
                totals['total_asr_model_ms'] += stats['asr_model_ms']
        self._decode_end = self.end
        self._new_audio_frames = 0
        words = self._position_words(hypothesis, intervals)
        if self._previous_language is not None and hypothesis.language != self._previous_language:
            self._previous = []
            stats['language_hypothesis_changed'] = True
        self._previous_language = hypothesis.language
        if endpoint:
            confirmed = words
            self._previous = []
            self._finalized_end = self.end
            stats['confirmation'] = reason or ('explicit_final' if final else 'vad_endpoint')
        else:
            confirmed = []
            tolerance = self.timestamp_tolerance_seconds * self.rate
            for old, new in zip(self._previous, words):
                if (normalized_word(old.text) != normalized_word(new.text)
                        or abs(old.start-new.start) > tolerance or abs(old.end-new.end) > tolerance
                        or new.end > self.end-round(self.right_context_seconds*self.rate)):
                    break
                confirmed.append(new)
            has_boundary = bool(confirmed and re.search(r'[.!?…][\"\')\]]*\s*$', confirmed[-1].text))
            if len(confirmed) < self.min_commit_words and not has_boundary:
                confirmed = []
            self._previous = words[len(confirmed):]
            if confirmed:
                stats['confirmation'] = 'two_distinct_audio_updates'
        stats['pending_words'] = len(self._previous)
        result = self._commit(confirmed, hypothesis.language, stats)
        if result is not None:
            if self.phrase_wait_seconds and endpoint:
                # Advance only after real, committed text; a failed/empty
                # decode must not fence unrecovered source audio.
                self._phrase_boundary = self.end
            self.last_diagnostics = result.diagnostics
        elif self.phrase_wait_seconds and endpoint and pending_s > 0:
            stats['unrecognized_phrase_endpoint'] = True
        return result

    def process(self, frame, language, decode, vad, *, final=False):
        if language not in ('ru', 'uk', 'en', 'auto'):
            raise ValueError('unsupported ASR language')
        if frame is not None and not isinstance(frame, PCMFrame):
            raise TypeError('expected PCMFrame or explicit final flush')
        if frame is None and not final:
            raise ValueError('empty ASR update must be a final flush')
        with self._lock:
            # A gap can finalize the old window and then decode the new
            # window in this same call when the old final had no output.
            # The legacy asr_model_ms is only the last recognition pass; these
            # counters cover every decoder/VAD invocation in this process().
            totals = {'total_asr_decode_count': 0, 'total_asr_model_ms': 0.,
                      'total_vad_ms': 0.}

            def finish(result):
                self.last_diagnostics = dict(self.last_diagnostics, **totals)
                if result is None:
                    return None
                return replace(result, diagnostics=dict(result.diagnostics, **totals))

            if self._active_source_language is not None and language != self._active_source_language:
                raise ValueError('source language changed; use a new epoch context')
            self._active_source_language = language
            old_result = None
            if frame is not None:
                gap = 0 if self.end is None else frame.source_start_frame-self.end
                if gap > round(self.endpoint_silence_seconds*(self.rate or frame.sample_rate)):
                    old_result = self._recognize(language, decode, vad, final=True,
                                                 reason='source_gap_final', totals=totals)
                added = self._append(frame)
                if old_result is not None:
                    self.last_diagnostics = dict(old_result.diagnostics, deferred_new_audio=True)
                    return finish(old_result)
                if added == 0 and not final:
                    self.last_diagnostics = {'policy': 'local_agreement_2', 'confirmation': 'replay_ignored',
                                             'committed_words': 0, 'end_to_end_latency_ms': None}
                    return finish(None)
            return finish(self._recognize(language, decode, vad, final=final, totals=totals))
