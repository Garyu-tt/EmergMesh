"""Native Windows endpoint for the existing EmergMesh R02 voice worker.

Explicit WASAPI device IDs, 48 kHz PCM capture, real WebSocket transport and a
Tk control window. Importing this module never opens an audio device. A GUI
starts muted; capture begins only after the user starts a selected route.

Capture time uses the first record-return minus packet duration, then the 48 kHz
sample counter. Player submission is NOT a DAC timestamp; this module never
claims mouth-to-ear proof. PCM is default; Opus requires explicit negotiation.
"""
from __future__ import annotations

import argparse
import asyncio
from collections import deque
from contextlib import ExitStack
from dataclasses import dataclass
import ipaddress
import json
import os
from pathlib import Path
import queue
import re
import ssl
import threading
import time
import uuid
from urllib.parse import parse_qsl, urlencode, urlsplit

import numpy as np

from .audio import MAX_FRAME_SECONDS, PCMFrame, SAMPLE_RATES, encode_pcm, finite_number
from .protocol import AudioPacket, DIRECTIONS, LANGUAGES, MAX_PACKET, decode_control
from .session import DirectionSession
from .transport_codec import WireCodec


RATE = 48000
PACKET_FRAMES = 960
MODES = ("Muted", "Original", "Translated")
HANDSHAKE_TIMEOUT = 5.0
TIMESTAMP_ROUNDING_S = 1e-6


def validate_native_buffer_ms(value):
    """Native capacity is separate from the unchanged 20 ms packet."""
    if type(value) is not int or not 20 <= value <= 160:
        raise ValueError("native_buffer_ms must be an integer between 20 and 160")
    return value


def validate_url(url: str) -> str:
    if not isinstance(url, str) or len(url) > 2048:
        raise ValueError("invalid worker URL")
    parsed = urlsplit(url)
    if (parsed.scheme not in ("ws", "wss") or not parsed.hostname or parsed.username is not None
            or parsed.password is not None or parsed.fragment
            or parsed.path not in ("", "/", "/v2/stream")):
        raise ValueError("use a worker ws/wss URL without credentials or fragment")
    try:
        query = parse_qsl(parsed.query, keep_blank_values=True, strict_parsing=True)
    except ValueError:
        raise ValueError("invalid codec negotiation query") from None
    if query and (len(query) != 1 or query[0][0] != "codec" or query[0][1] not in ("pcm_s16le", "opus")):
        raise ValueError("the only allowed URL query is codec=pcm_s16le or codec=opus")
    try:
        if parsed.port is not None and not 1 <= parsed.port <= 65535:
            raise ValueError("invalid port")
    except ValueError:
        raise ValueError("invalid worker port") from None
    loopback = parsed.hostname.lower() == "localhost"
    try:
        loopback = loopback or ipaddress.ip_address(parsed.hostname).is_loopback
    except ValueError:
        pass
    if parsed.scheme == "ws" and not loopback:
        raise ValueError("unencrypted WebSocket is allowed only on loopback; use wss or an authorized tunnel")
    return parsed._replace(path="/v2/stream").geturl()


@dataclass(frozen=True)
class RouteConfig:
    direction: str
    source_id: str
    sink_id: str
    source_lang: str = "auto"
    target_lang: str = "en"
    mode: str = "Muted"
    identity_required: bool = False
    speaker_id: str | None = None


@dataclass(frozen=True)
class EndpointConfig:
    url: str
    routes: tuple[RouteConfig, ...]
    token_env: str = "EMERGMESH_VOICE_TOKEN"
    max_start_age_s: float = 3.0
    reconnect_attempts: int = 8
    codec: str = "pcm_s16le"
    ca_file: str | None = None
    native_buffer_ms: int = 20

    @classmethod
    def from_dict(cls, value: dict):
        if type(value) is not dict or set(value) - {"url", "routes", "token_env", "max_start_age_s", "reconnect_attempts", "codec", "ca_file", "native_buffer_ms"}:
            raise ValueError("invalid endpoint configuration fields; tokens belong only in the environment")
        url = validate_url(value.get("url", ""))
        url_codec = dict(parse_qsl(urlsplit(url).query)).get("codec")
        codec = value.get("codec", url_codec or "pcm_s16le")
        if codec not in ("pcm_s16le", "opus") or (url_codec is not None and url_codec != codec):
            raise ValueError("unsupported or conflicting codec selection")
        ca_file = value.get("ca_file")
        if ca_file is not None:
            if not isinstance(ca_file, str) or not ca_file or len(ca_file) > 2048:
                raise ValueError("ca_file must be an absolute existing CA certificate file")
            ca_path = Path(ca_file)
            if not ca_path.is_absolute() or not ca_path.is_file():
                raise ValueError("ca_file must be an absolute existing CA certificate file")
            ca_file = str(ca_path.resolve(strict=True))
        token_env = value.get("token_env", "EMERGMESH_VOICE_TOKEN")
        if not isinstance(token_env, str) or not re.fullmatch(r"[A-Z_][A-Z0-9_]{0,63}", token_env):
            raise ValueError("invalid token environment variable name")
        age, attempts = value.get("max_start_age_s", 3.0), value.get("reconnect_attempts", 8)
        if not finite_number(age) or not 0 < age <= 6:
            raise ValueError("max_start_age_s must be within the six-second capture history")
        if type(attempts) is not int or not 1 <= attempts <= 12:
            raise ValueError("reconnect_attempts must be between 1 and 12")
        native_buffer_ms = validate_native_buffer_ms(value.get("native_buffer_ms", 20))
        raw_routes = value.get("routes")
        if type(raw_routes) is not list or not 1 <= len(raw_routes) <= 2:
            raise ValueError("select one or two explicit routes")
        routes, names = [], set()
        for row in raw_routes:
            if type(row) is not dict or set(row) - {"direction", "source_id", "sink_id", "source_lang", "target_lang", "mode", "identity_required", "speaker_id"}:
                raise ValueError("invalid route fields")
            try:
                route = RouteConfig(**row)
            except TypeError:
                raise ValueError("route requires direction, source_id and sink_id") from None
            if route.direction not in DIRECTIONS or route.direction in names:
                raise ValueError("duplicate or invalid direction")
            if route.source_lang not in (*LANGUAGES, "auto") or route.target_lang not in LANGUAGES:
                raise ValueError("unsupported route language")
            if route.mode not in MODES:
                raise ValueError("unsupported endpoint mode; Mixed requires a separate validated mixer")
            if type(route.identity_required) is not bool:
                raise ValueError("identity_required must be boolean")
            if route.speaker_id is not None and (not isinstance(route.speaker_id, str)
                    or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}", route.speaker_id)):
                raise ValueError("invalid configured participant identifier")
            for identifier in (route.source_id, route.sink_id):
                if not isinstance(identifier, str) or not identifier or len(identifier) > 1024:
                    raise ValueError("select exact device IDs")
            names.add(route.direction)
            routes.append(route)
        return cls(url, tuple(routes), token_env, float(age), attempts, codec, ca_file, native_buffer_ms)


def validate_routes(routes, inventory):
    """Exact IDs only; reject digital self/cross loops and shared output sinks."""
    resolved, sinks = {}, set()
    for route in routes:
        sources = [x for x in inventory["inputs"] if x["id"] == route.source_id]
        outputs = [x for x in inventory["outputs"] if x["id"] == route.sink_id]
        if len(sources) != 1 or len(outputs) != 1:
            raise ValueError("selected exact audio endpoint is unavailable or ambiguous")
        source, sink = sources[0], outputs[0]
        if route.sink_id in sinks:
            raise ValueError("incoming and outgoing require independent output endpoints")
        if source["channels"] < 2 or sink["channels"] < 2:
            raise ValueError("R02 uses stereo WASAPI endpoints; single-channel capture needs separate hardware validation")
        sinks.add(route.sink_id)
        resolved[route.direction] = (source, sink)
    for source, _ in resolved.values():
        if source["is_loopback"] and source["id"] in sinks:
            raise ValueError("selected loopback would capture a route output")
    return resolved


class SoundcardBackend:
    """Create and close each WASAPI recorder/player on its owning audio thread."""
    def __init__(self, *, audio_thread_probe=None, native_buffer_ms=20):
        if os.name != "nt":
            raise RuntimeError("this endpoint adapter currently targets Windows WASAPI")
        self.audio_thread_probe = audio_thread_probe
        self.native_buffer_ms = validate_native_buffer_ms(native_buffer_ms)

    def _native_buffer_frames(self, sample_rate):
        if type(sample_rate) is not int or sample_rate not in SAMPLE_RATES:
            raise ValueError("native buffer requires a declared PCM sample rate")
        # Preserve duration at native TTS rates: 160 ms at 24 kHz is 3840 frames.
        # This requests device capacity; it neither changes the 20 ms read/play
        # chunks nor resamples PCM or measures DAC latency.
        return (sample_rate * self.native_buffer_ms + 999) // 1000

    @staticmethod
    def _soundcard():
        import soundcard
        return soundcard

    def inventory(self):
        sc = self._soundcard()
        return {
            "inputs": [dict(id=d.id, name=d.name, channels=int(d.channels), is_loopback=bool(d.isloopback))
                       for d in sc.all_microphones(include_loopback=True)],
            "outputs": [dict(id=d.id, name=d.name, channels=int(d.channels)) for d in sc.all_speakers()],
        }

    def recorder(self, source_id):
        matches = [d for d in self._soundcard().all_microphones(include_loopback=True) if d.id == source_id]
        if len(matches) != 1 or matches[0].channels < 2:
            raise ValueError("exact stereo capture endpoint is unavailable")
        frames = self._native_buffer_frames(RATE)
        factory = lambda: matches[0].recorder(samplerate=RATE, channels=[0, 1], blocksize=frames)
        if self.audio_thread_probe is not None:
            return self.audio_thread_probe.stream(factory, kind='capture', rate=RATE, requested_frames=frames)
        return factory()

    def player(self, sink_id, rate):
        matches = [d for d in self._soundcard().all_speakers() if d.id == sink_id]
        if len(matches) != 1 or matches[0].channels < 2:
            raise ValueError("exact stereo playback endpoint is unavailable")
        # Native model rate is preserved. The shared WASAPI device performs the
        # final conversion; there is no per-packet software filter restart.
        frames = self._native_buffer_frames(rate)
        factory = lambda: matches[0].player(samplerate=rate, channels=[0, 1], blocksize=frames)
        if self.audio_thread_probe is not None:
            return self.audio_thread_probe.stream(factory, kind='render', rate=rate, requested_frames=frames)
        return factory()


class SourceExpiredError(ValueError):
    """A previously captured span has fallen out of the bounded local history."""


class CaptureHistory:
    """At most six seconds of immutable original PCM, in one route epoch."""
    def __init__(self, seconds=6):
        if type(seconds) not in (int, float) or not 0 < seconds <= 6:
            raise ValueError("invalid capture history bound")
        self.maximum_frames = round(seconds * RATE)
        self.reset(0)

    def reset(self, epoch):
        self.epoch = epoch
        self.frames = deque()
        self.total_frames = 0

    def append(self, frame, epoch):
        if epoch != self.epoch or frame.sample_rate != RATE or frame.channels != 2:
            raise ValueError("capture history requires current-epoch stereo PCM48")
        if self.frames:
            previous = self.frames[-1]
            if previous.source_start_frame + previous.frames != frame.source_start_frame:
                raise ValueError("capture history is discontinuous")
        self.frames.append(frame)
        self.total_frames += frame.frames
        while self.frames and self.total_frames > self.maximum_frames:
            self.total_frames -= self.frames.popleft().frames

    def extract(self, start, count, *, epoch, sequence, onset):
        if (type(epoch) is not int or epoch != self.epoch
                or type(start) is not int or not 0 <= start < 2**63
                or type(count) is not int or not 0 < count <= RATE * MAX_FRAME_SECONDS
                or start + count >= 2**63):
            raise ValueError("invalid source segment")
        end = start + count
        if not self.frames or end > self.frames[-1].source_start_frame + self.frames[-1].frames:
            raise ValueError("server segment refers to uncaptured or future samples")
        if start < self.frames[0].source_start_frame:
            # An ASR context can describe a legitimate past span longer than
            # this six-second local history.  After validating type/range and
            # the already-captured end, classify that unavailable source as a
            # late result.  Keep the history, playback deadline and wire limits.
            raise SourceExpiredError("source samples expired from the six-second history")
        chunks, captured = [], None
        position = start
        for packet in self.frames:
            left = max(start, packet.source_start_frame)
            right = min(end, packet.source_start_frame + packet.frames)
            if left >= right:
                continue
            if left != position:
                raise ValueError("source history has a gap")
            offset = left - packet.source_start_frame
            if captured is None:
                captured = packet.capture_monotonic + offset / RATE
            chunks.append(packet.pcm[offset * 4:(offset + right - left) * 4])
            position = right
        if position != end or captured is None:
            raise ValueError("incomplete source history")
        if (not finite_number(onset)
                or not captured - TIMESTAMP_ROUNDING_S <= onset <= captured + count / RATE + 0.04):
            raise ValueError("server onset is outside the original capture span")
        return PCMFrame(b"".join(chunks), RATE, 2, sequence, captured, start, max(captured, float(onset)))


class EndpointDirection:
    def __init__(self, config, max_age, clock):
        self.config = config
        self.session = DirectionSession(config.direction, max_age_s=max_age, playback_capacity=64, max_playback_s=0.6, clock=clock)
        self.session.set_mode(config.mode)
        self.lock = threading.RLock()
        self.wake = threading.Event()
        self.history = CaptureHistory()
        self.requests = {}
        self.flush_generation = 0
        self.voice_required = config.identity_required
        self.permission_revoked = False
        self.voice_binding = None
        self.voice_pending = None
        self.voice_status = {}
        self.reset_capture()

    def reset_capture(self):
        self.history.reset(self.session.epoch)
        self.capture_sequence = self.source_position = self.segment_sequence = 0
        self.capture_anchor = None
        self.last_segment_start = -1
        self.requests.clear()
        self.voice_binding = self.voice_pending = None
        self.voice_status = dict(state="revoked" if self.permission_revoked else
                                 ("awaiting_consent" if self.voice_required else "baseline"),
                                 buffered_seconds=0.0, voiced_seconds=0.0)
        self.wake.set()


class Endpoint:
    """Real endpoint coordinator; an injected backend is used only by tests."""
    def __init__(self, config: EndpointConfig, *, backend=None, clock=time.monotonic):
        self.config, self.clock = config, clock
        self.backend = backend if backend is not None else SoundcardBackend(native_buffer_ms=config.native_buffer_ms)
        self.inventory = self.backend.inventory()
        validate_routes(config.routes, self.inventory)
        self.routes = {r.direction: EndpointDirection(r, config.max_start_age_s, clock) for r in config.routes}
        self.stop_event = threading.Event()
        self.outbound = queue.Queue(50)
        self.events = deque(maxlen=200)
        self.metrics = deque(maxlen=1000)
        self._log_lock = threading.Lock()
        self._voice_lock = threading.RLock()
        self.voice_capabilities = None
        self._voice_revocations = {}
        self.threads = []
        self.started = False
        self.network = NetworkClient(self)

    def report(self, event, **fields):
        with self._log_lock:
            self.events.append(dict(event=event, at_monotonic=self.clock(), **fields))

    def snapshot(self):
        with self._log_lock:
            events, metrics = list(self.events)[-10:], list(self.metrics)[-10:]
        return dict(routes={n: dict(r.session.snapshot(), voice=dict(r.voice_status),
                                   identity_required=r.voice_required)
                            for n, r in self.routes.items()},
                    network=self.network.state, events=events, metrics=metrics,
                    capture_clock="first_record_return_minus_20ms_plus_48k_sample_counter_estimate",
                    onset_to_playback_ms=None, actual_dac_observed=False)

    def set_mode(self, direction, mode):
        if mode not in MODES:
            raise ValueError("endpoint supports Muted, Original and Translated")
        route = self.routes[direction]
        with route.lock:
            previous = route.session.epoch
            route.session.set_mode(mode)
            if route.session.epoch != previous:
                route.flush_generation += 1
                route.reset_capture()
        self.report("mode", direction=direction, mode=mode)

    def network_ready(self, *, capabilities=None):
        if capabilities is not None and type(capabilities) is not dict:
            raise ValueError("invalid worker capabilities")
        voice = (capabilities or {}).get("voice_identity")
        if voice is not None:
            if (not isinstance(voice, dict) or type(voice.get("version")) is not int
                    or voice["version"] != 1
                    or type(voice.get("enabled")) is not bool
                    or type(voice.get("identity_required")) is not bool
                    or voice.get("attribution") != "operator_configured_single_speaker"
                    or type(voice.get("languages")) is not list
                    or any(x not in LANGUAGES for x in voice["languages"])
                    or type(voice.get("speakers")) is not list or len(voice["speakers"]) > 16):
                raise ValueError("invalid voice identity capability")
            names = set()
            for speaker in voice["speakers"]:
                if (not isinstance(speaker, dict) or not isinstance(speaker.get("id"), str)
                        or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}", speaker["id"])
                        or speaker["id"] in names or type(speaker.get("directions")) is not list
                        or not 1 <= len(speaker["directions"]) <= 2
                        or any(d not in DIRECTIONS for d in speaker["directions"])):
                    raise ValueError("invalid permitted participant capability")
                names.add(speaker["id"])
        self.voice_capabilities = voice
        for route in self.routes.values():
            with route.lock:
                route.voice_required = (route.config.identity_required or route.voice_required
                                        or bool(voice and voice["identity_required"]))
                previous = route.session.epoch
                route.session.reconnect()
                if route.session.epoch != previous:
                    route.reset_capture()
                else:
                    # Original keeps its local sample clock and open player
                    # across transport changes. User controls still reset it.
                    route.wake.set()
        self.report("network_ready")

    def network_lost(self, reason):
        for route in self.routes.values():
            with route.lock:
                previous = route.session.epoch
                route.session.disconnect()
                if route.session.epoch != previous:
                    route.reset_capture()
                else:
                    route.wake.set()
        while True:
            try:
                self.outbound.get_nowait()
            except queue.Empty:
                break
        self.report("network_lost", reason=reason)

    def permitted_speakers(self, direction):
        voice = self.voice_capabilities or {}
        return tuple(row["id"] for row in voice.get("speakers", ()) if direction in row["directions"])

    def grant_voice(self, direction, speaker_id, *, single_speaker_confirmed=False):
        """Explicit operator action against a server-preauthorized permission.

        No permission file, proof, URL or unbounded lifetime comes from this
        endpoint. The worker must independently authorize the participant.
        Reset before enrollment so queued pre-action PCM cannot be reused.
        """
        route = self.routes[direction]
        caps = self.voice_capabilities or {}
        if (single_speaker_confirmed is not True or speaker_id not in self.permitted_speakers(direction)):
            raise ValueError("select a permitted participant and confirm a single-speaker route")
        if not caps.get("enabled") or route.config.target_lang not in caps.get("languages", ()):
            raise ValueError("target backend cannot transfer an authorized participant's voice")
        with route.lock:
            if not route.session.connected or route.session.closed:
                raise RuntimeError("connect before starting voice enrollment")
            if route.permission_revoked:
                raise RuntimeError("permission was withdrawn; a new server-approved permission is required")
            route.session.set_mode("Muted")
            route.session.set_mode("Translated")
            route.flush_generation += 1
            route.voice_required = True
            route.reset_capture()
            control = dict(type="voice_grant", version=1, direction=direction,
                           epoch=route.session.epoch, speaker_id=speaker_id,
                           grant_id=uuid.uuid4().hex, source_start_frame=0,
                           sample_rate=RATE, channels=2)
            route.voice_binding = dict(control)
            route.voice_pending = dict(control)
            route.voice_status = dict(state="enrolling", buffered_seconds=0.0,
                                      voiced_seconds=0.0, speaker_id=speaker_id)
        self.report("voice_enrollment_requested", direction=direction)

    def revoke_voice(self, direction, speaker_id=None):
        """Flush locally first; retain withdrawal until an authenticated ACK.

        Mode changes only reset an ephemeral profile. This distinct control
        withdraws the underlying permission and survives reconnect attempts.
        """
        route = self.routes[direction]
        with route.lock:
            binding = route.voice_binding
            speaker = speaker_id or (binding or {}).get("speaker_id") or route.config.speaker_id
            if speaker not in self.permitted_speakers(direction):
                raise ValueError("select the permitted participant whose permission is withdrawn")
            epoch = (binding or {}).get("epoch", route.session.epoch)
            route.permission_revoked = True
            route.voice_required = True
            route.session.set_mode("Muted")
            route.flush_generation += 1
            route.reset_capture()
            control = dict(type="voice_revoke", version=1, direction=direction,
                           epoch=epoch, speaker_id=speaker)
        with self._voice_lock:
            # At most 16 advertised participants times the two directions.
            self._voice_revocations[(direction, speaker)] = control
        self.report("voice_permission_withdrawn_locally", direction=direction)

    def pending_voice_revocations(self):
        with self._voice_lock:
            return tuple(dict(x) for x in self._voice_revocations.values())

    def pending_voice_grant(self, direction, configured_epoch):
        route = self.routes[direction]
        with route.lock:
            value = route.voice_pending
            if (value is not None and value["epoch"] == configured_epoch == route.session.epoch
                    and route.session.mode == "Translated" and route.session.connected
                    and not route.permission_revoked):
                return dict(value)
        return None

    def configuration(self, name):
        route = self.routes[name]
        with route.lock:
            state = route.session.snapshot()
            return dict(type="configure", direction=name, epoch=state["epoch"],
                        source_lang=route.config.source_lang, target_lang=route.config.target_lang,
                        enabled=state["mode"] == "Translated" and state["connected"])

    def captured(self, name, samples, captured_at, epoch):
        """Capture-thread input; returning False does not mean original failed."""
        route = self.routes[name]
        samples = np.asarray(samples)
        if samples.shape != (PACKET_FRAMES, 2) or not np.isfinite(samples).all():
            raise ValueError("capture must return exactly 20 ms of finite stereo PCM48")
        with route.lock:
            if epoch != route.session.epoch:
                return False
            anchor = route.capture_anchor
            if anchor is None:
                # Commit the initial clock origin only with a valid PCM frame.
                # A malformed first callback must not poison this route.
                if type(captured_at) not in (int, float):
                    raise ValueError("invalid initial capture timestamp")
                try:
                    anchor = float(captured_at)
                except OverflowError as exc:
                    raise ValueError("invalid initial capture timestamp") from exc
            captured_at = anchor + route.source_position / RATE
            frame = PCMFrame(encode_pcm(samples), RATE, 2, route.capture_sequence,
                             captured_at, route.source_position)
            route.capture_anchor = anchor
            route.capture_sequence += 1
            route.source_position += frame.frames
            forward = route.session.route_capture(frame, epoch=epoch)
            if route.session.mode == "Translated" and forward:
                route.history.append(frame, epoch)
            route.wake.set()
        if forward:
            try:
                self.outbound.put_nowait(AudioPacket(name, epoch, frame))
                return True
            except queue.Full:
                # Dropping one packet and continuing would break the source
                # sequence. Reconnect starts a new epoch with no stale backlog.
                self.report("capture_overflow", direction=name)
                self.network_lost("capture_overflow")
                self.network.request_reconnect()
        return False

    def receive_control(self, value):
        kind = value.get("type")
        if kind == "configured":
            return
        name = value.get("direction")
        if not isinstance(name, str) or name not in self.routes:
            if kind == "error":
                self.report("worker_error", code=str(value.get("code", "unknown"))[:80])
            return
        route = self.routes[name]
        # Reject malformed epochs before acknowledgement or ticket mutation.
        # JSON floats and booleans can compare equal to integer generations.
        epoch = value.get("epoch")
        if type(epoch) is not int or epoch < 0:
            return
        if kind == "voice_status" and value.get("state") == "revoked":
            speaker = value.get("speaker_id")
            if not isinstance(speaker, str):
                return
            with self._voice_lock:
                key = (name, speaker)
                pending = self._voice_revocations.get(key)
                if pending is not None and value.get("epoch") == pending["epoch"]:
                    self._voice_revocations.pop(key)
                    self.report("voice_permission_withdrawal_acknowledged", direction=name)
        with route.lock:
            if value.get("epoch") != route.session.epoch or route.session.mode != "Translated":
                return
            if kind == "voice_status":
                state = value.get("state")
                if state not in ("awaiting_consent", "enrolling", "ready", "revoked", "expired",
                                  "recycle_required", "backend_unavailable", "denied"):
                    raise ValueError("invalid voice profile state")
                binding = route.voice_binding
                if binding is None or value.get("speaker_id") != binding["speaker_id"]:
                    return
                buffered, voiced = value.get("buffered_seconds", 0.0), value.get("voiced_seconds", 0.0)
                if (any(not finite_number(x) or not 0 <= x <= 15
                        for x in (buffered, voiced)) or voiced > buffered + .001):
                    raise ValueError("invalid enrollment durations")
                if state in ("revoked", "expired", "recycle_required", "backend_unavailable", "denied"):
                    if state == "revoked":
                        route.permission_revoked = True
                    self.set_mode(name, "Muted")
                route.voice_status = dict(state=state, buffered_seconds=buffered,
                                          voiced_seconds=voiced, speaker_id=binding["speaker_id"])
                if value.get("reason") == "permission_authority_unavailable":
                    route.voice_status["reason"] = "permission_authority_unavailable"
                self.report("voice_status", direction=name, state=state)
                return
            if route.voice_required and route.voice_status.get("state") != "ready":
                return  # Never admit a packaged/default voice while enrolling.
            if kind == "segment":
                # Locally expired/cancelled tickets need no server end event.
                # Keep the source->ticket index as bounded as its authority.
                for old_start, old_request in list(route.requests.items()):
                    if not route.session.is_current(old_request):
                        route.requests.pop(old_start, None)
                start, count = value.get("source_start_frame"), value.get("source_frames")
                if (type(start) is not int or start <= route.last_segment_start
                        or type(value.get("source_rate")) is not int or value["source_rate"] != RATE
                        or type(value.get("source_channels")) is not int or value["source_channels"] != 2):
                    raise ValueError("invalid or duplicate source segment metadata")
                try:
                    frame = route.history.extract(start, count, epoch=route.session.epoch,
                                                  sequence=route.segment_sequence,
                                                  onset=value.get("speech_onset_monotonic"))
                except SourceExpiredError:
                    # A slow real model is a late result, not a broken socket.
                    # Reject it without resetting either audio direction or
                    # spending the connection recovery budget.
                    route.last_segment_start = start
                    self.report("segment_rejected", direction=name, reason="source_history_expired")
                    return
                remote_capture = value.get("capture_monotonic")
                if (not finite_number(remote_capture)
                        or abs(remote_capture - frame.capture_monotonic) > TIMESTAMP_ROUNDING_S):
                    raise ValueError("server capture metadata differs from retained local samples")
                route.last_segment_start = start
                route.segment_sequence += 1
                request = route.session.submit(frame, epoch=route.session.epoch)
                if request is not None:
                    route.requests[start] = request
                else:
                    self.report("segment_rejected", direction=name, reason="local_capacity_or_start_deadline")
            elif kind in ("segment_end", "dropped"):
                start = value.get("source_start_frame")
                # A drop without a source is a diagnostic, not a ticket cancellation.
                # JSON booleans/floats compare equal to integer dictionary keys.
                if not (kind == "dropped" and start is None) and (
                        type(start) is not int or start < 0):
                    raise ValueError("invalid terminal source segment index")
                request = route.requests.pop(start, None)
                if request is not None:
                    if kind == "dropped":
                        route.session.cancel(request)
                    else:
                        route.session.finish(request)
                self.report(kind, direction=name, code=str(value.get("code", ""))[:80])
            elif kind == "error":
                self.set_mode(name, "Muted")
                self.report("worker_error", direction=name, code=str(value.get("code", "unknown"))[:80])

    def receive_audio(self, packet):
        if not packet.rendered or packet.direction not in self.routes:
            raise ValueError("worker sent invalid audio direction/kind")
        route = self.routes[packet.direction]
        with route.lock:
            if packet.epoch != route.session.epoch:
                return False
            if route.voice_required and route.voice_status.get("state") != "ready":
                return False
            request = route.requests.get(packet.frame.source_start_frame)
            if request is None:
                return False
            # Admission may have reaped this ticket after the index was pruned.
            # A late packet for revoked authority is not a live protocol fault.
            if not route.session.is_current(request):
                route.requests.pop(packet.frame.source_start_frame, None)
                return False
            if (packet.source_frames != request.frame.frames
                    or abs(packet.frame.capture_monotonic - request.frame.capture_monotonic) > TIMESTAMP_ROUNDING_S):
                raise ValueError("rendered audio source span differs from authorized local segment")
            accepted = route.session.accept_output(request, packet.frame)
            if not accepted and not route.session.is_current(request):
                route.requests.pop(packet.frame.source_start_frame, None)
            route.wake.set()
            return accepted

    def _capture(self, name):
        route = self.routes[name]
        stack, recorder = ExitStack(), None
        capture_epoch, capture_flush = None, route.flush_generation
        try:
            while not self.stop_event.is_set():
                snapshot = route.session.snapshot()
                if (capture_flush != route.flush_generation
                        or (capture_epoch is not None and snapshot["epoch"] != capture_epoch
                            and snapshot["mode"] == "Translated")):
                    stack.close()
                    recorder = None
                capture_epoch, capture_flush = snapshot["epoch"], route.flush_generation
                if snapshot["mode"] == "Muted":
                    stack.close()
                    recorder = None
                    route.wake.wait(0.04)
                    route.wake.clear()
                    continue
                if recorder is None:
                    recorder = stack.enter_context(self.backend.recorder(route.config.source_id))
                epoch = snapshot["epoch"]
                block = recorder.record(numframes=PACKET_FRAMES)
                returned = self.clock()
                self.captured(name, block, max(0.0, returned - PACKET_FRAMES / RATE), epoch)
        except Exception as error:
            if not self.stop_event.is_set():
                self.set_mode(name, "Muted")
            self.report("capture_failed", direction=name, error_type=type(error).__name__)
        finally:
            stack.close()

    def _play(self, name):
        route = self.routes[name]
        stack, player, playing_rate, player_epoch, original_player = ExitStack(), None, None, None, False
        flushed_generation = route.flush_generation
        try:
            while not self.stop_event.is_set():
                snapshot = route.session.snapshot()
                changed = player_epoch is not None and snapshot["epoch"] != player_epoch
                keep_original = snapshot["mode"] == "Original" and original_player
                control_flush = flushed_generation != route.flush_generation
                if snapshot["mode"] == "Muted" or control_flush or (changed and not keep_original):
                    stack.close()  # Runs on the COM/audio owner thread.
                    player, playing_rate = None, None
                    flushed_generation = route.flush_generation
                player_epoch = snapshot["epoch"]
                playback = route.session.pop_playback()
                if playback is None:
                    route.wake.wait(0.02)
                    route.wake.clear()
                    continue
                frame = playback.frame
                if player is None or playing_rate != frame.sample_rate:
                    stack.close()
                    player = stack.enter_context(self.backend.player(route.config.sink_id, frame.sample_rate))
                    playing_rate = frame.sample_rate
                original_player = not playback.translated
                if not route.session.permit_playback(playback):
                    stack.close()
                    player, playing_rate = None, None
                    continue
                samples = frame.samples()
                if frame.channels == 1:
                    samples = np.column_stack((samples, samples))
                submitted = self.clock()
                player.play(samples)
                returned = self.clock()
                if not playback.translated or playback.first_output:
                    onset = playback.source_onset_monotonic if playback.translated else frame.onset_monotonic
                    with self._log_lock:
                        self.metrics.append(dict(direction=name, epoch=playback.epoch,
                                                 translated=playback.translated,
                                                 capture_estimate_to_device_submit_ms=(submitted - onset) * 1000,
                                                 device_submit_call_ms=(returned - submitted) * 1000,
                                                 onset_to_playback_ms=None, actual_dac_observed=False,
                                                 evidence="capture_read_estimate_and_player_call_only"))
        except Exception as error:
            if not self.stop_event.is_set():
                self.set_mode(name, "Muted")
            self.report("playback_failed", direction=name, error_type=type(error).__name__)
        finally:
            stack.close()

    def start(self, *, audio=True, network=True):
        if self.started or self.stop_event.is_set():
            raise RuntimeError("endpoint cannot be started twice")
        self.started = True
        if audio:
            for name in self.routes:
                for target in (self._capture, self._play):
                    thread = threading.Thread(target=target, args=(name,),
                                              name=f'r02.{name}.{target.__name__.lstrip("_")}', daemon=True)
                    self.threads.append(thread)
                    thread.start()
        if network:
            self.network.start()

    def stop(self):
        self.stop_event.set()
        for route in self.routes.values():
            route.session.close()
            route.wake.set()
        self.network.request_reconnect()

    def join(self, timeout=2):
        deadline = time.monotonic() + timeout
        for thread in self.threads + ([self.network.thread] if self.network.thread else []):
            thread.join(max(0, deadline - time.monotonic()))


class NetworkClient:
    def __init__(self, endpoint):
        self.endpoint = endpoint
        self.thread = None
        self.loop = None
        self.socket = None
        self.force_reconnect = threading.Event()
        self.state = "disconnected"

    def request_reconnect(self):
        self.force_reconnect.set()
        if self.loop is not None and self.socket is not None and not self.socket.closed:
            try:
                socket = self.socket
                self.loop.call_soon_threadsafe(lambda: asyncio.create_task(socket.close()))
            except RuntimeError:
                pass

    def start(self):
        if self.thread and self.thread.is_alive():
            return
        if self.endpoint.stop_event.is_set():
            return
        self.force_reconnect.clear()
        self.thread = threading.Thread(target=lambda: asyncio.run(self.run()), daemon=True)
        self.thread.start()

    async def _sender(self, ws, codec):
        configured = {}
        grants, revocations = {}, set()
        deferred = None
        while not ws.closed and not self.endpoint.stop_event.is_set() and not self.force_reconnect.is_set():
            # Withdrawals precede the next configure and are retried on a new
            # WebSocket until the worker ACKs its persistent permission ledger.
            for control in self.endpoint.pending_voice_revocations():
                key = (control["direction"], control["speaker_id"], control["epoch"])
                if key not in revocations:
                    await ws.send_json(control)
                    revocations.add(key)
            for name in self.endpoint.routes:
                control = self.endpoint.configuration(name)
                if configured.get(name) != control["epoch"]:
                    codec.reset(name, control["epoch"])
                    await ws.send_json(control)
                    configured[name] = control["epoch"]
                grant = self.endpoint.pending_voice_grant(name, configured[name])
                if grant is not None and grants.get(name) != grant["grant_id"]:
                    await ws.send_json(grant)
                    grants[name] = grant["grant_id"]
            if deferred is not None:
                packet, deferred = deferred, None
            else:
                try:
                    packet = await asyncio.to_thread(self.endpoint.outbound.get, True, 0.05)
                except queue.Empty:
                    continue
            route = self.endpoint.routes[packet.direction]
            if (packet.epoch == route.session.epoch and route.session.mode == "Translated"
                    and route.session.connected and configured.get(packet.direction) != packet.epoch):
                # A UI grant/reset can advance the epoch while send_json above
                # yields. Keep exactly this one current packet until its
                # configure and grant have been sent; do not lose source 0.
                deferred = packet
                continue
            if (packet.epoch == route.session.epoch and configured.get(packet.direction) == packet.epoch
                    and route.session.mode == "Translated" and route.session.connected):
                for data in codec.encode(packet):
                    if (packet.epoch != route.session.epoch or route.session.mode != "Translated"
                            or not route.session.connected):
                        break  # Never drain an old generation after a local control.
                    await ws.send_bytes(data)

    async def run(self):
        import aiohttp
        self.loop = asyncio.get_running_loop()
        token = os.environ.get(self.endpoint.config.token_env, "")
        if not 32 <= len(token) <= 4096 or any(not 33 <= ord(ch) <= 126 for ch in token):
            self.state = "missing_token"
            self.endpoint.report("network_unavailable", reason="token environment variable is missing or invalid")
            return
        try:
            tls_context = ssl.create_default_context()
            if self.endpoint.config.ca_file is not None:
                tls_context.load_verify_locations(cafile=self.endpoint.config.ca_file)
        except (OSError, ssl.SSLError):
            self.state = "invalid_tls_configuration"
            self.endpoint.report("network_unavailable", reason="configured CA certificate cannot be loaded")
            return
        trace = aiohttp.TraceConfig()
        async def reject_redirect(*args):
            raise aiohttp.ClientConnectionError("WebSocket redirects are refused")
        trace.on_request_redirect.append(reject_redirect)
        timeout = aiohttp.ClientTimeout(total=None, connect=5, sock_connect=5)
        async with aiohttp.ClientSession(timeout=timeout, trust_env=False, trace_configs=[trace]) as client:
            failures = 0
            while not self.endpoint.stop_event.is_set() and failures < self.endpoint.config.reconnect_attempts:
                self.state = "connecting"
                self.force_reconnect.clear()
                sender = None
                connected_at = None
                codec = None
                try:
                    url = urlsplit(self.endpoint.config.url)._replace(
                        query=urlencode({"codec": self.endpoint.config.codec})).geturl()
                    connected = await asyncio.wait_for(client.ws_connect(
                        url,
                        headers={"Authorization": "Bearer " + token},
                        ssl=tls_context, heartbeat=15,
                        max_msg_size=MAX_PACKET, compress=0,
                        timeout=aiohttp.ClientWSTimeout(ws_close=1)), timeout=HANDSHAKE_TIMEOUT)
                    async with connected as ws:
                        self.socket = ws
                        ready = await ws.receive(timeout=5)
                        if ready.type != aiohttp.WSMsgType.TEXT:
                            raise ValueError("worker did not send readiness")
                        value = decode_control(ready.data)
                        if (value.get("type") != "ready" or value.get("version") != 2
                                or value.get("codec") != self.endpoint.config.codec):
                            raise ValueError("unsupported worker protocol")
                        codec = WireCodec(self.endpoint.config.codec)
                        self.endpoint.network_ready(capabilities=value.get("capabilities", {}))
                        self.state = "connected"
                        connected_at = self.loop.time()
                        sender = asyncio.create_task(self._sender(ws, codec))
                        while not ws.closed and not self.endpoint.stop_event.is_set() and not self.force_reconnect.is_set():
                            if sender.done():
                                error = sender.exception()
                                if error is not None:
                                    raise error
                                break
                            try:
                                message = await ws.receive(timeout=0.25)
                            except asyncio.TimeoutError:
                                continue
                            if message.type == aiohttp.WSMsgType.TEXT:
                                self.endpoint.receive_control(decode_control(message.data))
                            elif message.type == aiohttp.WSMsgType.BINARY:
                                name, epoch, rendered = codec.identity(message.data)
                                if name not in self.endpoint.routes or not rendered:
                                    raise ValueError("worker sent an invalid audio identity")
                                route = self.endpoint.routes[name]
                                if epoch < route.session.epoch or route.session.mode != "Translated":
                                    continue  # Do not let stale packets touch decoder state.
                                if epoch != route.session.epoch:
                                    raise ValueError("worker sent a future audio epoch")
                                self.endpoint.receive_audio(codec.decode(message.data))
                            elif message.type in (aiohttp.WSMsgType.ERROR, aiohttp.WSMsgType.CLOSE):
                                break
                            if self.endpoint.stop_event.is_set() or self.force_reconnect.is_set():
                                break
                except asyncio.CancelledError:
                    raise
                except Exception as error:
                    self.endpoint.report("network_attempt_failed", error_type=type(error).__name__)
                finally:
                    if sender is not None:
                        sender.cancel()
                        await asyncio.gather(sender, return_exceptions=True)
                    if codec is not None:
                        codec.close()  # Discard; never flush cancelled speech.
                    self.socket = None
                    self.endpoint.network_lost("connection_closed")
                if self.endpoint.stop_event.is_set():
                    break
                if connected_at is not None and self.loop.time() - connected_at >= 30:
                    failures = 0
                failures += 1
                self.state = "reconnecting"
                delay = min(8.0, 0.5 * 2 ** (failures - 1))
                deadline = self.loop.time() + delay
                while not self.endpoint.stop_event.is_set() and self.loop.time() < deadline:
                    await asyncio.sleep(min(0.1, deadline - self.loop.time()))
            self.state = "stopped" if self.endpoint.stop_event.is_set() else "retry_exhausted"
            if self.state == "retry_exhausted":
                self.endpoint.report("network_unavailable", reason="bounded retries exhausted; use Retry")


def run_gui(initial=None, *, control_factory=None):
    import tkinter as tk
    from tkinter import messagebox, ttk
    from .endpoint_control import EndpointControlLifecycle

    initial = initial or {}
    backend = SoundcardBackend(native_buffer_ms=initial.get("native_buffer_ms", 20))
    inventory = backend.inventory()
    root = tk.Tk()
    root.title("EmergMesh — голосовой перевод R02")
    root.geometry("1080x850")
    runtime = [None]
    lifecycle = [None]
    url = tk.StringVar(value=initial.get("url", "ws://127.0.0.1:8766/v2/stream"))
    token_env = tk.StringVar(value=initial.get("token_env", "EMERGMESH_VOICE_TOKEN"))
    codec = tk.StringVar(value=initial.get("codec", dict(parse_qsl(urlsplit(url.get()).query)).get("codec", "pcm_s16le")))
    ca_file = tk.StringVar(value=initial.get("ca_file") or "")
    header = ttk.Frame(root, padding=12)
    header.pack(fill="x")
    ttk.Label(header, text="Сервер / локальный туннель").grid(row=0, column=0, sticky="w")
    ttk.Entry(header, textvariable=url, width=65).grid(row=0, column=1, padx=8)
    ttk.Label(header, text="Переменная токена").grid(row=1, column=0, sticky="w")
    ttk.Entry(header, textvariable=token_env, width=40).grid(row=1, column=1, sticky="w", padx=8)
    ttk.Label(header, text="Транспорт").grid(row=2, column=0, sticky="w")
    codec_choice = ttk.Combobox(header, textvariable=codec, values=("pcm_s16le", "opus"), state="readonly", width=20)
    codec_choice.grid(row=2, column=1, sticky="w", padx=8)
    ttk.Label(header, text="CA-файл (необязательно)").grid(row=3, column=0, sticky="w")
    ca_entry = ttk.Entry(header, textvariable=ca_file, width=65)
    ca_entry.grid(row=3, column=1, sticky="w", padx=8)
    ttk.Label(header, text="Запись начинается только после «Запустить» и выбора Original / Translated.").grid(row=4, column=0, columnspan=2, sticky="w", pady=8)
    inputs = {f"{d['name']}  [{d['id']}]": d["id"] for d in inventory["inputs"]}
    outputs = {f"{d['name']}  [{d['id']}]": d["id"] for d in inventory["outputs"]}
    controls, voice_controls, selectors = {}, {}, [codec_choice, ca_entry]
    selected = {r["direction"]: r for r in initial.get("routes", [])}
    for index, name in enumerate(DIRECTIONS):
        row = selected.get(name, {})
        group = ttk.LabelFrame(root, text="Входящий звук" if name == "incoming" else "Исходящий звук", padding=12)
        group.pack(fill="x", padx=12, pady=5)
        enabled = tk.BooleanVar(value=bool(row) or (index == 0 and not selected))
        source = tk.StringVar(value=next((k for k, v in inputs.items() if v == row.get("source_id")), ""))
        sink = tk.StringVar(value=next((k for k, v in outputs.items() if v == row.get("sink_id")), ""))
        source_lang = tk.StringVar(value=row.get("source_lang", "auto"))
        target_lang = tk.StringVar(value=row.get("target_lang", "ru" if name == "incoming" else "en"))
        mode = tk.StringVar(value="Muted")
        check = ttk.Checkbutton(group, text="Включить направление", variable=enabled)
        check.grid(row=0, column=0, sticky="w")
        selectors.append(check)
        for number, (label, var, choices) in enumerate((("Источник", source, tuple(inputs)), ("Выход", sink, tuple(outputs))), 1):
            ttk.Label(group, text=label).grid(row=number, column=0, sticky="w")
            select = ttk.Combobox(group, textvariable=var, values=choices, state="readonly", width=95)
            select.grid(row=number, column=1, columnspan=4, sticky="ew", pady=3)
            selectors.append(select)
        for column, (label, var, choices) in enumerate((("Из", source_lang, ("auto", *LANGUAGES)), ("В", target_lang, LANGUAGES))):
            ttk.Label(group, text=label).grid(row=3, column=column * 2, sticky="w")
            select = ttk.Combobox(group, textvariable=var, values=choices, state="readonly", width=8)
            select.grid(row=3, column=column * 2 + 1, sticky="w")
            selectors.append(select)
        def choose(selected_mode, direction=name, variable=mode):
            variable.set(selected_mode)
            if runtime[0] is not None and direction in runtime[0].routes:
                runtime[0].set_mode(direction, selected_mode)
        for column, choice in enumerate(MODES):
            ttk.Button(group, text=choice, command=lambda c=choice, f=choose: f(c)).grid(row=4, column=column, padx=4, pady=9)
        ttk.Label(group, textvariable=mode).grid(row=4, column=3, sticky="w")
        controls[name] = (enabled, source, sink, source_lang, target_lang, mode)
        identity = tk.BooleanVar(value=row.get("identity_required", True))
        participant = tk.StringVar(value=row.get("speaker_id") or "")
        confirmed = tk.BooleanVar(value=False)
        voice_status = tk.StringVar(value="Разрешение и голосовой образец ещё не получены.")
        identity_choice = ttk.Checkbutton(group, text="Сохранять голос участника", variable=identity)
        identity_choice.grid(row=5, column=0, sticky="w")
        selectors.append(identity_choice)
        participant_choice = ttk.Combobox(group, textvariable=participant, values=(), state="readonly", width=18)
        participant_choice.grid(row=5, column=1, sticky="w")
        ttk.Checkbutton(group, text="Разрешение есть; в канале только этот участник",
                        variable=confirmed).grid(row=5, column=2, columnspan=3, sticky="w")
        def enroll(direction=name, selected_participant=participant, single=confirmed, selected_mode=mode):
            try:
                if runtime[0] is None or direction not in runtime[0].routes:
                    raise RuntimeError("Сначала запустите направление и подключитесь к серверу.")
                runtime[0].grant_voice(direction, selected_participant.get(),
                                       single_speaker_confirmed=single.get())
                selected_mode.set("Translated")
            except Exception as error:
                messagebox.showerror("Перенос голоса", str(error))
        def withdraw(direction=name, selected_participant=participant, single=confirmed, selected_mode=mode):
            try:
                if runtime[0] is None or direction not in runtime[0].routes:
                    raise RuntimeError("Направление ещё не запущено.")
                runtime[0].revoke_voice(direction, selected_participant.get())
                selected_mode.set("Muted")
                single.set(False)
            except Exception as error:
                messagebox.showerror("Отзыв разрешения", str(error))
        ttk.Button(group, text="Начать перенос голоса", command=enroll).grid(row=6, column=0, padx=4, pady=4)
        ttk.Button(group, text="Отозвать разрешение", command=withdraw).grid(row=6, column=1, padx=4, pady=4)
        ttk.Label(group, textvariable=voice_status, wraplength=600).grid(row=6, column=2, columnspan=3, sticky="w")
        voice_controls[name] = (identity, participant, confirmed, participant_choice, voice_status)
    status = tk.StringVar(value="Не запущено. Выберите точные входные и выходные устройства.")
    ttk.Label(root, textvariable=status, wraplength=990).pack(fill="x", padx=15, pady=8)
    bar = ttk.Frame(root, padding=12)
    bar.pack(fill="x")
    def start():
        if runtime[0] is not None:
            return
        try:
            routes = []
            for name, (enabled, source, sink, sl, tl, mode) in controls.items():
                if enabled.get():
                    identity, participant = voice_controls[name][:2]
                    routes.append(dict(direction=name, source_id=inputs.get(source.get(), ""),
                                       sink_id=outputs.get(sink.get(), ""), source_lang=sl.get(),
                                       target_lang=tl.get(), mode=mode.get(),
                                       identity_required=identity.get(), speaker_id=participant.get() or None))
            config = EndpointConfig.from_dict(dict(url=url.get(), token_env=token_env.get(), codec=codec.get(),
                                                  ca_file=ca_file.get() or None, routes=routes,
                                                  max_start_age_s=initial.get("max_start_age_s", 3.0),
                                                  reconnect_attempts=initial.get("reconnect_attempts", 8),
                                                  native_buffer_ms=initial.get("native_buffer_ms", 20)))
            runtime[0] = Endpoint(config, backend=backend)
            lifecycle[0] = EndpointControlLifecycle(runtime[0], control_factory)
            lifecycle[0].start()
            for widget in selectors:
                widget.configure(state="disabled")
        except Exception as error:
            if lifecycle[0] is not None:
                lifecycle[0].stop()
            lifecycle[0] = None
            runtime[0] = None
            messagebox.showerror("EmergMesh", str(error))
    def mute_all(event=None):
        for name, control in controls.items():
            control[-1].set("Muted")
            if runtime[0] is not None and name in runtime[0].routes:
                runtime[0].set_mode(name, "Muted")
    def retry():
        if runtime[0] is not None:
            runtime[0].network.start()
    def stop():
        if lifecycle[0] is not None:
            lifecycle[0].stop()
        root.destroy()
    ttk.Button(bar, text="Запустить", command=start).pack(side="left", padx=5)
    ttk.Button(bar, text="Тишина / Esc", command=mute_all).pack(side="left", padx=5)
    ttk.Button(bar, text="Повторить подключение", command=retry).pack(side="left", padx=5)
    ttk.Button(bar, text="Закрыть", command=stop).pack(side="right", padx=5)
    ttk.Label(root, text="Показатель доставки в player — оценка, не измерение фактического звука. Esc действует при фокусе окна.").pack(fill="x", padx=15)
    def refresh():
        if runtime[0] is not None:
            snapshot = runtime[0].snapshot()
            labels = {"baseline": "Контрольный голос: тембр участника не сохраняется.",
                      "awaiting_consent": "Выберите разрешённого участника и начните перенос.",
                      "ready": "Образец готов. Качество переноса голоса ещё требует оценки.",
                      "revoked": "Разрешение отозвано локально; ожидайте подтверждения сервера.",
                      "expired": "Срок разрешения истёк; перевод остановлен.",
                      "recycle_required": "Требуется перезапуск голосового обработчика; перевод остановлен.",
                      "backend_unavailable": "Для этого языка перенос голоса недоступен.",
                      "denied": "Сервер отклонил разрешение; перевод остановлен."}
            for name, row in snapshot["routes"].items():
                participant_choice, voice_status = voice_controls[name][3:]
                participant_choice.configure(values=runtime[0].permitted_speakers(name))
                voice = row["voice"]
                state = voice.get("state", "awaiting_consent")
                if state == "enrolling":
                    voice_status.set(f"Сбор образца: {voice.get('buffered_seconds', 0):.1f} с; "
                                     f"речь {voice.get('voiced_seconds', 0):.1f} с. До готовности — тишина.")
                elif voice.get("reason") == "permission_authority_unavailable":
                    voice_status.set("Проверка разрешения временно недоступна; перевод остановлен.")
                elif state == "revoked" and not runtime[0].pending_voice_revocations():
                    voice_status.set("Сервер подтвердил отзыв разрешения.")
                else:
                    voice_status.set(labels.get(state, state))
                controls[name][-1].set(row["mode"])
            summary = " | ".join(f"{name}: {row['mode']}, очередь {row['playback_chunks']}" for name, row in snapshot["routes"].items())
            last = snapshot["events"][-1]["event"] if snapshot["events"] else ""
            status.set(f"Связь: {snapshot['network']} | {summary}\nПоследнее событие: {last}. Реальная DAC-задержка не измерена.")
        root.after(250, refresh)
    root.bind("<Escape>", mute_all)
    root.protocol("WM_DELETE_WINDOW", stop)
    refresh()
    root.mainloop()


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--list-devices", action="store_true", help="list exact IDs; no capture/playback")
    parser.add_argument("--config", type=Path, help="private JSON with selected route IDs; never a token")
    parser.add_argument("--url", help="ws loopback or verified wss worker URL")
    parser.add_argument("--token-env", help="environment variable containing the existing worker token")
    parser.add_argument("--ca-file", type=Path, help="absolute private CA PEM file; TLS identity verification stays enabled")
    parser.add_argument("--gui", action="store_true", help="open the control window; starts muted")
    args = parser.parse_args(argv)
    if args.list_devices:
        print(json.dumps(SoundcardBackend().inventory(), ensure_ascii=False, indent=2))
        return 0
    value = json.loads(args.config.read_text(encoding="utf-8")) if args.config else {}
    if args.url:
        value["url"] = args.url
    if args.token_env:
        value["token_env"] = args.token_env
    if args.ca_file:
        value["ca_file"] = str(args.ca_file)
    if args.gui:
        run_gui(value)
        return 0
    if not args.config:
        parser.error("use --gui or --config; device selection is never implicit")
    endpoint = Endpoint(EndpointConfig.from_dict(value))
    endpoint.start()
    try:
        while not endpoint.stop_event.wait(1):
            pass
    except KeyboardInterrupt:
        endpoint.stop()
    finally:
        endpoint.stop()
        endpoint.join()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
