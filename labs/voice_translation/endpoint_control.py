"""Small in-process control adapter for the existing native Endpoint.

This is not a network listener or an authentication layer. A future VM control
broker must authenticate its browser and native-agent channels before using it.
It owns no audio devices, credentials, consent evidence, or worker connection.
"""
from __future__ import annotations

from collections import OrderedDict
import hashlib
import json
import math
import re
import secrets
import threading
import time


MODES = frozenset(("Original", "Translated", "Muted"))
DIRECTIONS = frozenset(("incoming", "outgoing"))
VOICE_STATES = frozenset(("baseline", "awaiting_consent", "enrolling", "ready", "revoked",
                          "expired", "recycle_required", "backend_unavailable", "denied"))
MAX_VIEWS = 32
MAX_RESULTS = 64


class ControlError(ValueError):
    """Public fixed error code only; never forwards an endpoint exception text."""
    def __init__(self, code):
        super().__init__(code)
        self.code = code


def _hex_id(value):
    return isinstance(value, str) and re.fullmatch(r"[0-9a-f]{32}", value) is not None


def _speaker_id(value):
    return isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}", value) is not None


class EndpointController:
    """Reuse actual Endpoint methods; caller supplies its already-owned instance.

    Stateful controls require an agent-issued recent view and current route
    epoch. Explicit Muted and permission withdrawal remain available with a
    stale view: they stop the named direction on this exact endpoint instance.
    A bounded retry cache avoids reapplying recently accepted command IDs.
    Enrollment is additionally fenced by the view's original route epoch.
    """
    def __init__(self, endpoint, *, clock=time.monotonic, view_lifetime_s=3.):
        if (type(view_lifetime_s) not in (int, float) or not .1 <= view_lifetime_s <= 5.):
            raise ValueError("bounded controller view lifetime required")
        if not endpoint.routes or set(endpoint.routes) - DIRECTIONS:
            raise ValueError("existing bounded Endpoint routes required")
        self.endpoint, self.clock = endpoint, clock
        self.view_lifetime_s = float(view_lifetime_s)
        self.controller_id = secrets.token_hex(16)  # Public instance fence, not a credential.
        self._lock = threading.RLock()
        self._views, self._results = OrderedDict(), OrderedDict()
        self._active = True

    def deactivate(self):
        """Fence queued work after a control connection ends; never changes audio."""
        with self._lock:
            self._active = False
            self._views.clear()
            self._results.clear()

    def _time(self):
        value = self.clock()
        if type(value) not in (int, float):
            raise ControlError("control_clock_unavailable")
        try:
            value = float(value)
        except OverflowError:
            raise ControlError("control_clock_unavailable") from None
        if not math.isfinite(value):
            raise ControlError("control_clock_unavailable")
        return value

    def _prune_views(self, now):
        for key, value in tuple(self._views.items()):
            if now - value["created"] > self.view_lifetime_s or now < value["created"]:
                self._views.pop(key)

    def view(self):
        """Allowlisted presentation data only; no event logs or raw snapshots."""
        with self._lock:
            if not self._active:
                raise ControlError("control_connection_closed")
            now = self._time()
            self._prune_views(now)
            pending = self.endpoint.pending_voice_revocations()
            caps = self.endpoint.voice_capabilities or {}
            rows, epochs = {}, {}
            for name, route in self.endpoint.routes.items():
                with route.lock:
                    state = route.session.snapshot()
                    voice = dict(route.voice_status)
                    epoch = state["epoch"]
                    speakers = list(self.endpoint.permitted_speakers(name))
                    pending_here = [item for item in pending if item.get("direction") == name]
                    withdrawal = ("pending_server_ack" if pending_here else "server_confirmed_or_reported") \
                        if route.permission_revoked else "not_requested"
                    rows[name] = {
                        "mode": state["mode"], "epoch": epoch,
                        "connected": bool(state["connected"]), "closed": bool(state["closed"]),
                        "source_language": route.config.source_lang, "target_language": route.config.target_lang,
                        "identity_required": bool(route.voice_required),
                        "voice_state": voice.get("state") if voice.get("state") in VOICE_STATES else "unknown",
                        "speaker_id": voice.get("speaker_id") if _speaker_id(voice.get("speaker_id")) else None,
                        "permitted_speakers": speakers,
                        "withdrawal_status": withdrawal,
                        "can_enroll": bool(state["connected"] and not state["closed"] and not route.permission_revoked
                            and caps.get("enabled") and route.config.target_lang in caps.get("languages", ())
                            and speakers),
                        "enrollment_buffered_seconds": self._seconds(voice.get("buffered_seconds")),
                        "enrollment_voiced_seconds": self._seconds(voice.get("voiced_seconds")),
                    }
                    epochs[name] = epoch
            view_id = secrets.token_hex(16)
            self._views[view_id] = {"created": now, "epochs": epochs}
            while len(self._views) > MAX_VIEWS:
                self._views.popitem(last=False)
            return {"version": 1, "controller_id": self.controller_id, "view_id": view_id,
                    "view_valid_for_ms": round(self.view_lifetime_s * 1000), "routes": rows,
                    "audio_device_or_network_ownership_changed": False,
                    "actual_end_to_end_latency_ms": None, "voice_similarity_validated": False}

    @staticmethod
    def _seconds(value):
        return float(value) if type(value) in (int, float) and 0 <= value <= 15 else None

    def _parse(self, command):
        if not self._active:
            raise ControlError("control_connection_closed")
        base = {"version", "controller_id", "command_id", "direction", "operation"}
        optional_view = {"view_id", "expected_epoch"}
        if (type(command) is not dict or type(command.get("version")) is not int or command["version"] != 1
                or command.get("controller_id") != self.controller_id or not _hex_id(command.get("command_id"))
                or not isinstance(command.get("direction"), str)
                or command["direction"] not in self.endpoint.routes):
            raise ControlError("invalid_control_scope")
        operation = command.get("operation")
        if not isinstance(operation, str):
            raise ControlError("unsupported_control_operation")
        if operation == "set_mode":
            fields = base | optional_view | {"mode"}
            if not isinstance(command.get("mode"), str) or command["mode"] not in MODES:
                raise ControlError("invalid_mode")
            needs_view = command["mode"] != "Muted"
        elif operation in ("grant_voice", "revoke_voice"):
            fields = base | optional_view | {"speaker_id"}
            if operation == "grant_voice":
                fields.add("single_speaker_confirmed")
                if command.get("single_speaker_confirmed") is not True:
                    raise ControlError("explicit_single_speaker_confirmation_required")
            if not _speaker_id(command.get("speaker_id")):
                raise ControlError("invalid_participant")
            needs_view = operation == "grant_voice"
        else:
            raise ControlError("unsupported_control_operation")
        if set(command) - fields or base - set(command):
            raise ControlError("unexpected_control_fields")
        if (("view_id" in command and not _hex_id(command["view_id"]))
                or ("expected_epoch" in command and (type(command["expected_epoch"]) is not int
                                                      or not 0 <= command["expected_epoch"] < 2**63))):
            raise ControlError("invalid_view_fields")
        if needs_view and (not _hex_id(command.get("view_id")) or type(command.get("expected_epoch")) is not int
                           or not 0 <= command["expected_epoch"] < 2**63):
            raise ControlError("current_view_and_epoch_required")
        return needs_view

    def apply(self, command):
        """Apply one authenticated operator intent; ACK describes local action.

        The transport must not queue/replay commands across connection changes.
        This method does not claim that enrollment or durable withdrawal has
        completed merely because the local Endpoint accepted the operation.
        """
        with self._lock:
            needs_view = self._parse(command)
            fingerprint = hashlib.sha256(json.dumps(command, sort_keys=True, separators=(",", ":"),
                                                     allow_nan=False).encode()).hexdigest()
            command_id, name = command["command_id"], command["direction"]
            prior = self._results.get(command_id)
            if prior is not None:
                if prior[0] != fingerprint:
                    raise ControlError("command_id_payload_conflict")
                return {**prior[1], "replayed": True, "state": self.view()}
            now = self._time()
            self._prune_views(now)
            route = self.endpoint.routes[name]
            # EndpointDirection already uses an RLock. This makes the epoch
            # check plus the existing method call atomic with capture/network
            # transitions while reusing their established flush/wake behavior.
            with route.lock:
                if needs_view:
                    saved = self._views.get(command["view_id"])
                    epoch = route.session.epoch
                    if (saved is None or saved["epochs"].get(name) != command["expected_epoch"]
                            or command["expected_epoch"] != epoch):
                        raise ControlError("stale_endpoint_view")
                try:
                    if command["operation"] == "set_mode":
                        self.endpoint.set_mode(name, command["mode"])
                    elif command["operation"] == "grant_voice":
                        self.endpoint.grant_voice(name, command["speaker_id"], single_speaker_confirmed=True)
                    else:
                        self.endpoint.revoke_voice(name, command["speaker_id"])
                except (ValueError, RuntimeError):
                    raise ControlError("endpoint_rejected_control") from None
            result = {"version": 1, "command_id": command_id, "direction": name,
                      "operation": command["operation"], "result": "applied_locally",
                      "remote_completion_confirmed": False}
            self._results[command_id] = (fingerprint, result)
            while len(self._results) > MAX_RESULTS:
                self._results.popitem(last=False)
            return {**result, "replayed": False, "state": self.view()}


class EndpointControlLifecycle:
    """Own the existing endpoint and its optional control client together.

    A failed control-client startup cannot orphan a newly opened capture. On
    close, local audio is stopped before waiting for any network cleanup.
    """
    def __init__(self, endpoint, control_factory=None):
        self.endpoint, self.control_factory = endpoint, control_factory
        self.control = None
        self.started = False
        self.closed = False

    def start(self):
        if self.started or self.closed:
            raise RuntimeError("endpoint lifecycle has already been used")
        self.started = True
        try:
            self.endpoint.start()
            if self.control_factory is not None:
                self.control = self.control_factory(self.endpoint)
                self.control.start()
        except Exception:
            self.stop()
            raise

    def stop(self):
        if self.closed:
            return
        self.closed = True
        try:
            self.endpoint.stop()
        finally:
            try:
                if self.control is not None:
                    self.control.stop()
            finally:
                try:
                    self.endpoint.join()
                finally:
                    if self.control is not None:
                        self.control.join()
