"""Local endpoint session state, independent of model/network execution.

Remote workers must NOT compare another machine's capture_monotonic with their
own clock. This controller runs on the capture/playback endpoint. Queue flushing
does not retract samples already submitted to an operating-system audio driver.
"""
from __future__ import annotations

from collections import deque
from dataclasses import dataclass, field, replace
import threading
import time

from .audio import PCMFrame, finite_number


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
    _fence: _PlaybackFence = field(default_factory=_PlaybackFence, compare=False, repr=False)


@dataclass(slots=True)
class _PlaybackReceipt:
    acknowledged: bool = False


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
    _fence: _PlaybackFence | None = field(default=None, compare=False, repr=False)
    _owner: object | None = field(default=None, compare=False, repr=False)
    _receipt: _PlaybackReceipt = field(default_factory=_PlaybackReceipt, compare=False, repr=False)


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
        if not finite_number(max_age_s) or not 0 < max_age_s <= 60:
            raise ValueError("invalid maximum age")
        if not finite_number(max_output_s) or not 0 < max_output_s <= 60:
            raise ValueError("invalid output duration")
        if not finite_number(max_playback_s) or not 0 < max_playback_s <= 10:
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
        self._playback_owner = object()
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
        self._playback.clear()
        self._acknowledged.clear()
        self._last_sequence = -1
        self._last_capture_sequence = -1
        self._stats["controls"] += 1
        return self.epoch

    def set_mode(self, mode: str) -> int:
        if mode not in MODES:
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

    def _enqueue(self, playback: Playback) -> bool:
        if (len(self._playback) >= self.playback_capacity
                or sum(item.frame.duration_s for item in self._playback) + playback.frame.duration_s
                > self.max_playback_s + 1e-9):
            self._stats["playback_drops"] += 1
            return False
        self._playback.append(replace(playback, _owner=self._playback_owner))
        return True

    def _discard_request_playback(self, request_id: int | None) -> None:
        # Only translated chunks owned by the cancelled stream are removed.
        before = len(self._playback)
        self._playback = deque(p for p in self._playback
                               if not p.translated or p.request_id != request_id)
        self._stats["playback_drops"] += before - len(self._playback)

    def _discard_unplayable_translated(self) -> None:
        # Called under the session lock before admitting new playback.
        # Completed requests can still own queued playback. Use the playback
        # fence itself, including its first-chunk cancellation semantics.
        for playback in tuple(self._playback):
            if playback.translated and not self.permit_playback(playback):
                # The first-output fence can already have removed the whole
                # stream. Count only the additional queued item removed here.
                before = len(self._playback)
                self._playback = deque(item for item in self._playback
                                       if item is not playback)
                self._stats["playback_drops"] += before - len(self._playback)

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
            # Original audio is local and does not need the inference clock.
            if self.mode != "Original":
                now = self.clock()
                if not finite_number(now) or now < 0:
                    return None
            self._last_sequence = frame.sequence
            self._stats["submitted"] += 1
            if self.mode == "Original":
                self._enqueue(Playback(self.epoch, self.direction, frame, False, gain=1.0))
                return None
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
                    self._discard_request_playback(old.request_id)
            if self.mode == "Mixed":
                self._discard_unplayable_translated()
                self._enqueue(Playback(self.epoch, self.direction, frame, False, gain=0.18))
            elif len(self._requests) >= self.capacity:
                # A queued first chunk that missed its playback deadline
                # cannot justify refusing a new inference ticket. Use the
                # same playback fence as Mixed; already popped audio is
                # still owned by the device adapter.
                self._discard_unplayable_translated()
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
            if self.mode == "Mixed":
                self._discard_unplayable_translated()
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
        with self._lock:
            if not self.is_current(request):
                self._stats["stale_outputs"] += 1
                return False
            now = self.clock()
            if not finite_number(now) or now < 0:
                # A bad clock sample cannot establish a deadline or consume
                # the sequence of a valid packet that can be retried.
                return False
            age = now - request.frame.onset_monotonic
            previous = self._last_output_sequence[request.request_id]
            duplicate = previous >= 0 and frame.sequence <= previous
            total = self._output_seconds[request.request_id] + frame.duration_s
            started = self._output_started.get(request.request_id)
            # A retransmission does not add audio or consume the duration budget.
            # The real clock deadlines still apply to every packet. Allow the
            # same sub-sample rounding tolerance as the playback buffer.
            if (age < 0 or (started is None and age > self.max_age_s)
                    or (not duplicate and total > self.max_output_s + 1e-9)
                    or (started is not None and now > started + self.max_output_s)):
                self._stats["expired_outputs"] += 1
                self.finish(request)
                # All queued chunks of a stream past its output deadline
                # are unplayable. Reclaim them without waiting for admission.
                if started is not None and now > started + self.max_output_s:
                    self._discard_request_playback(request.request_id)
                return False
            if duplicate:
                self._stats["stale_outputs"] += 1
                return False
            if previous >= 0 and frame.sequence != previous + 1:
                self._stats["stale_outputs"] += 1
                self.cancel(request)
                return False
            # Expired queued audio must not crowd out a current result.
            # Reaping an expired first chunk may cancel this very request.
            self._discard_unplayable_translated()
            if not self.is_current(request):
                self._stats["expired_outputs"] += 1
                return False
            self._output_seconds[request.request_id] = total
            self._last_output_sequence[request.request_id] = frame.sequence
            # The first chunk must satisfy both the onset and stream deadlines,
            # including when the configured stream lifetime is the shorter one.
            expiry = (min(request.frame.onset_monotonic + self.max_age_s,
                          now + self.max_output_s) if started is None
                      else started + self.max_output_s)
            accepted = self._enqueue(Playback(self.epoch, self.direction, frame, True,
                                              request.request_id, 0.82 if self.mode == "Mixed" else 1.0,
                                              request.frame.onset_monotonic, expiry, started is None, request._fence))
            if not accepted:
                self.cancel(request)
                return False
            if started is None:
                self._output_started[request.request_id] = now
            if final:
                self.finish(request)
            return accepted

    def cancel(self, request: Request) -> bool:
        """Revoke a current dropped stream, including PCM detached from the queue."""
        with self._lock:
            if not self.is_current(request):
                return False
            request._fence.revoked = True
            self.finish(request)
            self._discard_request_playback(request.request_id)
            return True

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
            if (playback._owner is not self._playback_owner or self.closed
                    or playback.epoch != self.epoch or playback.direction != self.direction):
                return False
            if playback.translated:
                if playback._fence is not None and playback._fence.revoked:
                    return False
                if playback.source_onset_monotonic is None or playback.expires_monotonic is None:
                    return False
                now = self.clock()
                valid = (finite_number(now) and self.connected
                         and self.mode in ("Translated", "Mixed")
                         and playback.source_onset_monotonic <= now <= playback.expires_monotonic)
                if not valid and playback.first_output:
                    # The stream may already have finished or have more PCM
                    # detached by an adapter. Revoke the shared fence, not
                    # just the still-queued chunks.
                    if playback._fence is not None:
                        playback._fence.revoked = True
                    request = self._requests.get(playback.request_id)
                    if request is not None:
                        self.finish(request)
                    self._discard_request_playback(playback.request_id)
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
        if not finite_number(played_monotonic):
            raise ValueError("invalid playback timestamp")
        with self._lock:
            if (playback._owner is not self._playback_owner or self.closed
                    or playback.epoch != self.epoch or playback.direction != self.direction
                    or (playback.translated and self.mode not in ("Translated", "Mixed"))
                    or (not playback.translated and self.mode not in ("Original", "Mixed"))):
                raise ValueError("stale playback acknowledgement")
            if playback.translated and not playback.first_output:
                raise ValueError("only the first output chunk measures onset latency")
            onset = playback.source_onset_monotonic if playback.translated else playback.frame.onset_monotonic
            elapsed = played_monotonic - onset
            now = self.clock()
            if not finite_number(now) or now < 0:
                raise ValueError("invalid local playback clock")
            if elapsed < 0 or played_monotonic > now:
                raise ValueError("playback precedes capture on the local clock")
            if playback.expires_monotonic is not None and played_monotonic > playback.expires_monotonic:
                raise ValueError("playback timestamp is beyond the permitted deadline")
            # Finite clock values may still overflow during conversion to
            # milliseconds. Reject before consuming the one-shot receipt.
            latency_ms = elapsed * 1000
            if not finite_number(latency_ms):
                raise ValueError("unrepresentable playback latency")
            key = (playback.epoch, playback.translated,
                   playback.request_id if playback.translated else playback.frame.sequence)
            # A detached playback can outlive the bounded recent-key cache.
            # Keep its one-shot receipt on the handle, under the session lock.
            # The recent keys still catch separately queued copies of a key.
            if playback._receipt.acknowledged or key in self._acknowledged:
                raise ValueError("duplicate playback acknowledgement")
            playback._receipt.acknowledged = True
            self._acknowledged.append(key)
            self._stats["playback_acknowledgements"] += 1
            return dict(direction=self.direction, epoch=playback.epoch,
                        request_id=playback.request_id, translated=playback.translated,
                        onset_to_playback_ms=latency_ms, evidence=evidence,
                        measured_at="local_endpoint")

    def snapshot(self) -> dict:
        with self._lock:
            return dict(direction=self.direction, epoch=self.epoch, mode=self.mode,
                        connected=self.connected, closed=self.closed,
                        pending_requests=len(self._requests), playback_chunks=len(self._playback),
                        playback_seconds=sum(item.frame.duration_s for item in self._playback),
                        **self._stats)
