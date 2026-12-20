"""Local endpoint session state, independent of model/network execution.

Remote workers must NOT compare another machine's capture_monotonic with their
own clock. This controller runs on the capture/playback endpoint. Queue flushing
does not retract samples already submitted to an operating-system audio driver.
"""
from __future__ import annotations

from collections import deque
from dataclasses import dataclass, field
import math
import threading
import time

from .audio import PCMFrame


MODES = frozenset(("Original", "Translated", "Mixed", "Muted"))


@dataclass(slots=True)
class _PlaybackFence:
    revoked: bool = False


@dataclass(frozen=True, slots=True)
class Request:
    request_id: int
    epoch: int
    direction: str
    frame: PCMFrame
    _fence: _PlaybackFence = field(default_factory=_PlaybackFence, repr=False, compare=False)


@dataclass(frozen=True, slots=True)
class Playback:
    epoch: int
    direction: str
    frame: PCMFrame
    translated: bool
    request_id: int | None = None
    gain: float = 1.0
    source_onset_monotonic: float | None = None
    expires_monotonic: float | None = None
    first_output: bool = False
    _fence: _PlaybackFence | None = field(default=None, repr=False, compare=False)


class DirectionSession:
    """Bounded per-direction queues with immediate local generation fencing.

    submit() returns a Request for an external bounded inference worker. That
    worker calls accept_output() for each chunk and finish() exactly once. No
    user control waits for the worker. Mixed emits distinct layers; a capable
    sink must mix them, not play the two layers sequentially.
    """

    def __init__(self, direction: str, *, capacity: int = 4,
                 playback_capacity: int = 64, max_age_s: float = 3.0,
                 max_output_s: float = 30.0, max_playback_s: float = 2.0,
                 clock=time.monotonic):
        if direction not in ("incoming", "outgoing"):
            raise ValueError("invalid direction")
        if type(capacity) is not int or not 1 <= capacity <= 32:
            raise ValueError("invalid inference capacity")
        if type(playback_capacity) is not int or not 1 <= playback_capacity <= 256:
            raise ValueError("invalid playback capacity")
        if type(max_age_s) not in (int, float) or not 0 < max_age_s <= 60:
            raise ValueError("invalid maximum age")
        if type(max_output_s) not in (int, float) or not 0 < max_output_s <= 60:
            raise ValueError("invalid output duration")
        if type(max_playback_s) not in (int, float) or not 0 < max_playback_s <= 10:
            raise ValueError("invalid playback buffer duration")
        self.direction, self.capacity = direction, capacity
        self.playback_capacity, self.max_age_s = playback_capacity, max_age_s
        self.max_output_s, self.clock = max_output_s, clock
        self.max_playback_s = max_playback_s
        self.mode = "Muted"
        self.epoch = 0
        self.connected = False
        self.closed = False
        self._lock = threading.RLock()
        self._next_request = 0
        self._requests: dict[int, Request] = {}
        self._output_seconds: dict[int, float] = {}
        self._output_started: dict[int, float] = {}
        self._last_output_sequence: dict[int, int] = {}
        self._playback: deque[Playback] = deque()
        self._acknowledged = deque(maxlen=256)
        self._last_sequence = -1
        self._last_capture_sequence = -1
        self._stats = dict(submitted=0, request_drops=0, playback_drops=0,
                           stale_outputs=0, duplicate_inputs=0, expired_outputs=0,
                           stale_inputs=0, controls=0, playback_acknowledgements=0,
                           expired_unstarted_requests=0, expired_started_requests=0)

    def _invalidate(self) -> int:
        self.epoch += 1
        self._requests.clear()
        self._output_seconds.clear()
        self._output_started.clear()
        self._last_output_sequence.clear()
        # Count only chunks still owned by this queue, not hardware buffers.
        self._stats["playback_drops"] += len(self._playback)
        self._playback.clear()
        self._acknowledged.clear()
        self._last_sequence = -1
        self._last_capture_sequence = -1
        self._stats["controls"] += 1
        return self.epoch

    def set_mode(self, mode: str) -> int:
        if type(mode) is not str or mode not in MODES:
            raise ValueError("invalid audio mode")
        with self._lock:
            if self.closed:
                raise RuntimeError("session is closed")
            if mode != self.mode:
                self.mode = mode
                self._invalidate()
            return self.epoch

    def mute(self) -> int:
        return self.set_mode("Muted")

    def disconnect(self) -> int:
        with self._lock:
            self.connected = False
            # Original is a local audio route: a transport transition must not
            # revoke its captured/queued PCM or an in-progress capture callback.
            # Mode changes, mute and close still invalidate that local epoch.
            if self.mode == "Original":
                return self.epoch
            return self._invalidate()

    def reconnect(self) -> int:
        with self._lock:
            if self.closed:
                raise RuntimeError("session is closed")
            self.connected = True
            if self.mode == "Original":
                return self.epoch
            return self._invalidate()

    def close(self) -> None:
        with self._lock:
            self.mode, self.connected, self.closed = "Muted", False, True
            self._invalidate()

    def _prune_expired_playback(self) -> set[int]:
        # An expired queued first chunk invalidates the whole translation,
        # even if the worker has not finished. Reclaim it before admission.
        expired = set()
        if self._playback:
            now = self.clock()
            expired_first = {
                item.request_id for item in self._playback
                if item.translated and item.first_output
                and item.expires_monotonic is not None
                and now > item.expires_monotonic
            }
            # A first chunk may already have been consumed while queued
            # continuations outlive their stream deadline. Retire those too
            # before admitting fresh original audio or translated output.
            expired_started = {
                item.request_id for item in self._playback
                if item.translated and not item.first_output
                and item.request_id in self._requests
                and item.expires_monotonic is not None
                and now > item.expires_monotonic
            } - expired_first
            expired = expired_first | expired_started
            for request_id in expired:
                request = self._requests.get(request_id)
                if request is not None:
                    request._fence.revoked = True
                    self.finish(request)
                    if request_id in expired_started:
                        self._stats["expired_started_requests"] += 1
            for item in self._playback:
                if item.request_id in expired and item._fence is not None:
                    item._fence.revoked = True
            retained = deque(
                item for item in self._playback
                if not (item.translated
                        and (item.request_id in expired
                             or (item.request_id not in self._requests
                                 and item.expires_monotonic is not None
                                 and now > item.expires_monotonic))))
            self._stats["playback_drops"] += len(self._playback) - len(retained)
            self._playback = retained
        return expired

    def _discard_request_playback(self, request_id: int, fence: _PlaybackFence | None = None) -> None:
        """Revoke the failed stream, including chunks already popped by the sink."""
        if fence is not None:
            fence.revoked = True
        for item in self._playback:
            if item.request_id == request_id and item._fence is not None:
                item._fence.revoked = True
        retained = deque(p for p in self._playback if p.request_id != request_id)
        self._stats["playback_drops"] += len(self._playback) - len(retained)
        self._playback = retained

    def _enqueue(self, playback: Playback) -> bool:
        expired = self._prune_expired_playback()
        if playback.translated and playback.request_id in expired:
            self._stats["playback_drops"] += 1
            return False
        if (len(self._playback) >= self.playback_capacity
                or sum(item.frame.duration_s for item in self._playback) + playback.frame.duration_s
                > self.max_playback_s + 1e-9):
            self._stats["playback_drops"] += 1
            return False
        self._playback.append(playback)
        return True

    def submit(self, frame: PCMFrame, *, epoch: int | None = None) -> Request | None:
        """Use epoch captured before blocking capture or parsed from transport.

        A synchronous local producer may omit it. A transport/capture adapter
        must pass its generation so a late old input cannot become new speech.
        """
        if not isinstance(frame, PCMFrame):
            raise TypeError("expected PCMFrame")
        with self._lock:
            if epoch is not None and (type(epoch) is not int or epoch != self.epoch):
                self._stats["stale_inputs"] += 1
                return None
            if self.closed or self.mode == "Muted":
                return None
            if frame.sequence <= self._last_sequence:
                self._stats["duplicate_inputs"] += 1
                return None
            self._last_sequence = frame.sequence
            self._stats["submitted"] += 1
            if self.mode in ("Original", "Mixed"):
                self._enqueue(Playback(self.epoch, self.direction, frame, False,
                                       gain=0.18 if self.mode == "Mixed" else 1.0))
            if self.mode == "Original":
                return None
            self._prune_expired_playback()
            now = self.clock()
            # A stalled worker may never send a first chunk or segment_end.
            # Unstarted tickets use the onset deadline; started streams retain
            # their existing output budget, but cannot reserve capacity forever.
            for old in tuple(self._requests.values()):
                started = self._output_started.get(old.request_id)
                if started is None and now - old.frame.onset_monotonic > self.max_age_s:
                    self.finish(old)
                    self._stats["expired_unstarted_requests"] += 1
                elif started is not None and now > started + self.max_output_s:
                    self.finish(old)
                    self._stats["expired_started_requests"] += 1
                    # All remaining chunks from this stream are past their
                    # playback deadline. Do not consume another stream's buffer.
                    self._discard_request_playback(old.request_id, old._fence)
            age = now - frame.onset_monotonic
            if not self.connected or len(self._requests) >= self.capacity or not 0 <= age <= self.max_age_s:
                self._stats["request_drops"] += 1
                return None
            request = Request(self._next_request, self.epoch, self.direction, frame)
            self._next_request += 1
            self._requests[request.request_id] = request
            self._output_seconds[request.request_id] = 0.0
            self._last_output_sequence[request.request_id] = -1
            return request

    def route_capture(self, frame: PCMFrame, *, epoch: int) -> bool:
        """Route raw capture without reserving one inference ticket per packet.

        True authorizes forwarding this packet to the current translated route.
        Original PCM is queued locally. The endpoint creates a Request later,
        from its retained source samples when the server identifies a segment.
        """
        if not isinstance(frame, PCMFrame):
            raise TypeError("expected PCMFrame")
        with self._lock:
            if type(epoch) is not int or epoch != self.epoch:
                self._stats["stale_inputs"] += 1
                return False
            if self.closed or self.mode == "Muted":
                return False
            if frame.sequence <= self._last_capture_sequence:
                self._stats["duplicate_inputs"] += 1
                return False
            self._last_capture_sequence = frame.sequence
            if self.mode in ("Original", "Mixed"):
                self._enqueue(Playback(self.epoch, self.direction, frame, False,
                                       gain=0.18 if self.mode == "Mixed" else 1.0))
            return self.connected and self.mode in ("Translated", "Mixed")

    def is_current(self, request: Request) -> bool:
        with self._lock:
            return (not self.closed and self.connected and self.mode in ("Translated", "Mixed")
                    and request.epoch == self.epoch and request.direction == self.direction
                    and self._requests.get(request.request_id) is request)

    def accept_output(self, request: Request, frame: PCMFrame, *, final: bool = False) -> bool:
        if not isinstance(frame, PCMFrame):
            raise TypeError("expected PCMFrame")
        if type(final) is not bool:
            raise ValueError("invalid final output flag")
        with self._lock:
            if not self.is_current(request):
                self._stats["stale_outputs"] += 1
                return False
            now = self.clock()
            age = now - request.frame.onset_monotonic
            total = self._output_seconds[request.request_id] + frame.duration_s
            started = self._output_started.get(request.request_id)
            if (age < 0 or (started is None and age > self.max_age_s)
                    or (started is not None and now > started + self.max_output_s)):
                self._stats["expired_outputs"] += 1
                self.finish(request)
                self._discard_request_playback(request.request_id, request._fence)
                return False
            previous = self._last_output_sequence[request.request_id]
            if previous >= 0 and frame.sequence <= previous:
                self._stats["stale_outputs"] += 1
                return False
            if previous >= 0 and frame.sequence != previous + 1:
                self._stats["stale_outputs"] += 1
                self.finish(request)
                self._discard_request_playback(request.request_id, request._fence)
                return False
            if total > self.max_output_s + 1e-9:
                self._stats["expired_outputs"] += 1
                self.finish(request)
                self._discard_request_playback(request.request_id, request._fence)
                return False
            self._output_seconds[request.request_id] = total
            self._last_output_sequence[request.request_id] = frame.sequence
            expiry = (request.frame.onset_monotonic + self.max_age_s if started is None
                      else started + self.max_output_s)
            accepted = self._enqueue(Playback(self.epoch, self.direction, frame, True,
                                              request.request_id, 0.82 if self.mode == "Mixed" else 1.0,
                                              request.frame.onset_monotonic, expiry, started is None,
                                              request._fence))
            if not accepted:
                self.finish(request)
                self._discard_request_playback(request.request_id, request._fence)
                return False
            if started is None:
                self._output_started[request.request_id] = now
            if final:
                self.finish(request)
            return accepted

    def cancel(self, request: Request) -> None:
        """Discard failed output without invalidating unrelated requests."""
        with self._lock:
            if self._requests.get(request.request_id) is request:
                self.finish(request)
                self._discard_request_playback(request.request_id, request._fence)

    def finish(self, request: Request) -> None:
        with self._lock:
            if self._requests.get(request.request_id) is request:
                del self._requests[request.request_id]
                self._output_seconds.pop(request.request_id, None)
                self._output_started.pop(request.request_id, None)
                self._last_output_sequence.pop(request.request_id, None)

    def permit_playback(self, playback: Playback) -> bool:
        """Call immediately before an audio callback consumes a chunk.

        This cannot undo already submitted hardware buffers. A device adapter
        must stop/flush its own buffer when the local epoch changes.
        """
        with self._lock:
            if self.closed or playback.epoch != self.epoch or playback.direction != self.direction:
                return False
            if playback.translated:
                if playback._fence is not None and playback._fence.revoked:
                    return False
                if playback.source_onset_monotonic is None or playback.expires_monotonic is None:
                    return False
                now = self.clock()
                valid = (self.connected and self.mode in ("Translated", "Mixed")
                         and playback.source_onset_monotonic <= now <= playback.expires_monotonic)
                # The sink may hold a continuation outside the queue. Once
                # its stream deadline passes, release the active ticket and
                # discard the rest just as admission-side pruning would.
                if not valid and (playback.first_output or now > playback.expires_monotonic):
                    request = self._requests.get(playback.request_id)
                    if request is not None:
                        self.finish(request)
                        if not playback.first_output:
                            self._stats["expired_started_requests"] += 1
                    self._discard_request_playback(playback.request_id, playback._fence)
                return valid
            return self.mode in ("Original", "Mixed")

    def pop_playback(self) -> Playback | None:
        with self._lock:
            while self._playback:
                playback = self._playback.popleft()
                if self.permit_playback(playback):
                    return playback
                self._stats["playback_drops"] += 1
            return None

    def acknowledge_playback(self, playback: Playback, *, played_monotonic: float,
                             evidence: str) -> dict:
        """Record an externally measured first rendered sample, not queue arrival.

        evidence must identify the endpoint method (for example WASAPI clock or
        measured loopback). Calling this function does not measure a device.
        """
        if not isinstance(evidence, str) or not evidence.strip() or len(evidence) > 160:
            raise ValueError("playback evidence is required")
        if type(played_monotonic) not in (int, float):
            raise ValueError("invalid playback timestamp")
        try:
            finite = math.isfinite(played_monotonic)
        except OverflowError as exc:
            raise ValueError("invalid playback timestamp") from exc
        if not finite:
            raise ValueError("invalid playback timestamp")
        with self._lock:
            if (self.closed or playback.epoch != self.epoch or playback.direction != self.direction
                    or (playback.translated and self.mode not in ("Translated", "Mixed"))
                    or (not playback.translated and self.mode not in ("Original", "Mixed"))):
                raise ValueError("stale playback acknowledgement")
            if playback.translated and not playback.first_output:
                raise ValueError("only the first output chunk measures onset latency")
            onset = playback.source_onset_monotonic if playback.translated else playback.frame.onset_monotonic
            elapsed = played_monotonic - onset
            if elapsed < 0 or played_monotonic > self.clock():
                raise ValueError("playback precedes capture on the local clock")
            if playback.expires_monotonic is not None and played_monotonic > playback.expires_monotonic:
                raise ValueError("playback timestamp is beyond the permitted deadline")
            key = (playback.epoch, playback.translated,
                   playback.request_id if playback.translated else playback.frame.sequence)
            if key in self._acknowledged:
                raise ValueError("duplicate playback acknowledgement")
            self._acknowledged.append(key)
            self._stats["playback_acknowledgements"] += 1
            return dict(direction=self.direction, epoch=playback.epoch,
                        request_id=playback.request_id, translated=playback.translated,
                        onset_to_playback_ms=elapsed * 1000, evidence=evidence,
                        measured_at="local_endpoint")

    def snapshot(self) -> dict:
        with self._lock:
            return dict(direction=self.direction, epoch=self.epoch, mode=self.mode,
                        connected=self.connected, closed=self.closed,
                        pending_requests=len(self._requests), playback_chunks=len(self._playback),
                        playback_seconds=sum(item.frame.duration_s for item in self._playback),
                        **self._stats)
