"""Consent-gated, session-local voice references for live identity transfer.

This module does not identify speakers, verify a human's consent evidence,
extract embeddings, or promise expressive synthesis quality. The caller must
supply a trusted consent verifier and single-speaker attribution. No PCM is
inspected or retained before that verifier accepts the matching scoped grant.

Call sweep() from the session's periodic task, and close() on disconnect.
Leases check expiry on every use regardless of the sweep schedule. Revocation
invalidates leases and removes owned references; it cannot cancel an already
running native GPU kernel or erase copies held by another component.
"""
from __future__ import annotations

from contextlib import contextmanager
from dataclasses import dataclass, field
import math
import os
from pathlib import Path
import re
import shutil
import stat
import tempfile
import threading
import time
from typing import Callable, Iterator
import uuid
import wave

from .audio import PCMFrame, SAMPLE_RATES


class VoiceProfileError(RuntimeError):
    pass


class ConsentRequired(VoiceProfileError):
    pass


class ProfileNotReady(VoiceProfileError):
    pass


class ProfileInvalidated(VoiceProfileError):
    pass


class ProfileScopeError(VoiceProfileError):
    pass


def _identifier(value, label):
    if not isinstance(value, str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}', value):
        raise ValueError('invalid ' + label)


def _integer(value, label, maximum=2**63-1):
    if type(value) is not int or not 0 <= value <= maximum:
        raise ValueError('invalid ' + label)


@dataclass(frozen=True, slots=True, repr=False)
class VoiceBinding:
    session_id: str
    speaker_id: str
    direction: str
    epoch: int

    def __post_init__(self):
        _identifier(self.session_id, 'session identifier')
        _identifier(self.speaker_id, 'speaker identifier')
        if self.direction not in ('incoming', 'outgoing'):
            raise ValueError('invalid direction')
        _integer(self.epoch, 'epoch', 2**32-1)

    def __repr__(self):
        return '<VoiceBinding scoped>'


@dataclass(frozen=True, slots=True, repr=False)
class ConsentGrant:
    binding: VoiceBinding
    consent_id: str
    evidence_sha256: str
    permission_ref: str
    not_before_source_frame: int
    sample_rate: int = 48000
    channels: int = 1
    lifetime_seconds: float = 600.0
    basis: str = 'speaker_explicit'
    identity_transfer_allowed: bool = True

    def __post_init__(self):
        if not isinstance(self.binding, VoiceBinding):
            raise TypeError('VoiceBinding required')
        _identifier(self.consent_id, 'consent identifier')
        if not isinstance(self.evidence_sha256, str) or not re.fullmatch(r'[a-f0-9]{64}', self.evidence_sha256):
            raise ValueError('explicit consent evidence digest required')
        if (not isinstance(self.permission_ref, str) or not 1 <= len(self.permission_ref.strip()) <= 1024
                or any(ord(c) < 32 for c in self.permission_ref)):
            raise ValueError('explicit consent evidence reference required')
        _integer(self.not_before_source_frame, 'consent capture boundary')
        if (type(self.sample_rate) is not int or self.sample_rate not in SAMPLE_RATES
                or type(self.channels) is not int or self.channels not in (1, 2)):
            raise ValueError('invalid consent capture format')
        if (type(self.lifetime_seconds) not in (float, int) or not math.isfinite(self.lifetime_seconds)
                or not 1 <= self.lifetime_seconds <= 3600):
            raise ValueError('consent lifetime must be 1..3600 seconds')
        if self.basis != 'speaker_explicit' or self.identity_transfer_allowed is not True:
            raise ConsentRequired('live human identity transfer requires explicit speaker permission')

    def __repr__(self):
        return '<ConsentGrant private evidence>'


@dataclass(frozen=True, slots=True)
class ProfileStatus:
    state: str
    buffered_seconds: float
    voiced_seconds: float
    ready: bool
    reason: str | None = None


@dataclass(slots=True, repr=False)
class _Enrollment:
    grant: ConsentGrant
    expires: float
    generation: str = field(default_factory=lambda: uuid.uuid4().hex)
    pcm: bytearray = field(default_factory=bytearray)
    voiced_frames: int = 0
    last_sequence: int = -1
    expected_source: int | None = None
    buffer_source_start: int | None = None
    ready: bool = False
    leases: dict = field(default_factory=dict)


class VoiceProfileLease:
    """Revocable handle; it exposes no raw PCM, hashes or consent metadata."""
    __slots__ = ('_store', '_binding', '_generation', '_token', '_cancelled', '_closed', '_path')

    def __init__(self, store, binding, generation):
        self._store, self._binding, self._generation = store, binding, generation
        self._token = uuid.uuid4().hex
        self._cancelled = threading.Event()
        self._closed, self._path = False, None

    def __repr__(self):
        return '<VoiceProfileLease private>'

    @property
    def binding(self):
        return self._binding

    def assert_active(self, expected_binding: VoiceBinding):
        self._store._validate_lease(self, expected_binding)

    @contextmanager
    def reference_path(self, expected_binding: VoiceBinding) -> Iterator[Path]:
        """One private temporary PCM WAV; removed on exit or earlier revoke."""
        path = self._store._materialize(self, expected_binding)
        try:
            self.assert_active(expected_binding)
            yield path
        finally:
            self._store._remove_reference(self)

    def close(self):
        self._store._release(self)

    def export_snapshot(self, expected_binding):
        """Private authenticated-worker RPC only; never send this to a UI/log."""
        with self._store._lock:
            entry = self._store._validate_lease(self, expected_binding)
            remaining = min(entry.expires, self._store._lease_deadlines[self._token]) - self._store._clock()
            if remaining < 1:
                raise ProfileInvalidated('insufficient remaining voice lease lifetime')
            binding = self._binding
            return {'binding': {'session_id': binding.session_id, 'speaker_id': binding.speaker_id,
                                'direction': binding.direction, 'epoch': binding.epoch},
                    'grant_id': entry.grant.consent_id,
                    'not_before_source_frame': entry.grant.not_before_source_frame,
                    'source_start_frame': entry.buffer_source_start,
                    'sample_rate': entry.grant.sample_rate, 'channels': entry.grant.channels,
                    'voiced_frames': entry.voiced_frames, 'ttl_seconds': min(30., remaining),
                    'pcm': bytes(entry.pcm)}

    def __enter__(self):
        self.assert_active(self._binding)
        return self

    def __exit__(self, *_):
        self.close()


class VoiceProfileStore:
    """One instance per authenticated audio session; never a global voice cache.

    verify_consent is REQUIRED and must validate the permission's provenance
    and speaker/session scope outside this module. A client boolean or a
    dataset license must not be used as its implementation. reference_root
    must already be a private directory; a service-owned tmpfs path is advised.
    Default enrollment freezes after >=6 s PCM and >=3 s attributed speech.
    """

    def __init__(self, session_id: str, *, verify_consent: Callable[[ConsentGrant], bool],
                 reference_root: Path, target_seconds=6.0, min_voiced_seconds=3.0,
                 max_seconds=12.0, max_profiles=8, max_pcm_bytes=16 * 1024**2,
                 max_leases_per_profile=2, lease_seconds=30.0, clock=time.monotonic):
        _identifier(session_id, 'session identifier')
        if not callable(verify_consent):
            raise TypeError('trusted explicit consent verifier required')
        values = (min_voiced_seconds, target_seconds, max_seconds, lease_seconds)
        if (any(type(x) not in (float, int) or not math.isfinite(x) for x in values)
                or not 1 <= min_voiced_seconds <= target_seconds <= max_seconds <= 15
                or not 1 <= lease_seconds <= 60):
            raise ValueError('invalid enrollment or lease duration budget')
        if (type(max_profiles) is not int or not 1 <= max_profiles <= 16
                or type(max_pcm_bytes) is not int or not 192_000 <= max_pcm_bytes <= 64 * 1024**2
                or type(max_leases_per_profile) is not int or not 1 <= max_leases_per_profile <= 4):
            raise ValueError('invalid profile memory/capacity budget')
        root = Path(reference_root)
        if (not root.is_absolute() or root.is_symlink() or not root.is_dir()
                or root.resolve() != root or stat.S_IMODE(root.stat().st_mode) & 0o077):
            raise ValueError('reference root must be an existing private absolute directory without symlinks')
        self._session_id, self._verify, self._root, self._clock = session_id, verify_consent, root, clock
        self.target_seconds, self.min_voiced_seconds, self.max_seconds = target_seconds, min_voiced_seconds, max_seconds
        self.max_profiles, self.max_pcm_bytes = max_profiles, max_pcm_bytes
        self.max_leases, self.lease_seconds = max_leases_per_profile, lease_seconds
        self._epochs, self._entries, self._used_consents = {}, {}, {}
        self._revoked_evidence = set()
        self._lease_deadlines, self._cleanup_pending = {}, set()
        self._lock, self._closed = threading.RLock(), False
        self._control_serial = 0

    def __repr__(self):
        return '<VoiceProfileStore session-local>'

    def _scope(self, binding):
        if not isinstance(binding, VoiceBinding) or binding.session_id != self._session_id:
            raise ProfileScopeError('voice profile belongs to another session')
        if self._closed or self._epochs.get(binding.direction) != binding.epoch:
            raise ProfileInvalidated('voice epoch is inactive')

    def _remove_reference(self, lease):
        with self._lock:
            path = lease._path
            if path is not None:
                try:
                    path.unlink(missing_ok=True)
                    path.parent.rmdir()
                except OSError:
                    # Windows may retain an open native reader. Logical access
                    # is already revoked; sweep/close retries owned files only.
                    self._cleanup_pending.add(path)
                lease._path = None

    def _invalidate(self, entry):
        for lease in tuple(entry.leases.values()):
            lease._cancelled.set()
            self._remove_reference(lease)
            self._lease_deadlines.pop(lease._token, None)
        entry.leases.clear()
        # Best effort overwrite of our mutable buffer, not secure OS erasure.
        entry.pcm[:] = b'\x00' * len(entry.pcm)
        entry.pcm.clear()
        entry.voiced_frames, entry.ready = 0, False
        entry.buffer_source_start = None
        entry.generation = uuid.uuid4().hex

    def _sweep_locked(self):
        now = self._clock()
        for binding, entry in tuple(self._entries.items()):
            if now >= entry.expires:
                self._invalidate(entry)
                del self._entries[binding]
            else:
                for token, lease in tuple(entry.leases.items()):
                    if now >= self._lease_deadlines[token]:
                        self._release(lease)
        for path in tuple(self._cleanup_pending):
            try:
                path.unlink(missing_ok=True)
                path.parent.rmdir()
                self._cleanup_pending.remove(path)
            except OSError:
                pass

    def sweep(self):
        """Call periodically (e.g. every 100 ms) even on an idle connection."""
        with self._lock:
            self._sweep_locked()

    def reset(self, direction, epoch):
        """Activate a strictly newer epoch, dropping its previous permissions."""
        if direction not in ('incoming', 'outgoing'):
            raise ValueError('invalid direction')
        _integer(epoch, 'epoch', 2**32-1)
        with self._lock:
            if self._closed or epoch <= self._epochs.get(direction, -1):
                raise ProfileInvalidated('reset requires a new active epoch')
            self._control_serial += 1
            for binding, entry in tuple(self._entries.items()):
                if binding.direction == direction:
                    self._invalidate(entry)
                    del self._entries[binding]
            self._epochs[direction] = epoch

    def grant(self, grant: ConsentGrant):
        if not isinstance(grant, ConsentGrant):
            raise TypeError('ConsentGrant required')
        with self._lock:
            self._scope(grant.binding)
            self._sweep_locked()
            evidence_key = (grant.binding.speaker_id, grant.binding.direction, grant.evidence_sha256)
            if evidence_key in self._revoked_evidence:
                raise ConsentRequired('permission evidence was revoked for this speaker and route')
            if grant.consent_id in self._used_consents:
                entry = self._entries.get(grant.binding)
                if entry is not None and entry.grant == grant:
                    return self._status(entry, 'unchanged')  # no TTL extension
                raise ConsentRequired('consent identifier was already used or revoked')
            if len(self._used_consents) >= 128:
                raise VoiceProfileError('session consent budget exhausted')
            # Reserve/tombstone the id before leaving the lock. A revoke while
            # verification runs must not be followed by a late successful grant.
            self._used_consents[grant.consent_id] = (grant.binding, grant.evidence_sha256)
            control_serial = self._control_serial
        # This explicitly supplied verifier is the authentication boundary.
        # It receives metadata only, never enrollment PCM.
        if self._verify(grant) is not True:
            raise ConsentRequired('speaker permission was not verified')
        with self._lock:
            self._scope(grant.binding)
            self._sweep_locked()
            if self._control_serial != control_serial:
                raise ConsentRequired('consent verification was invalidated by a session control')
            old = self._entries.get(grant.binding)
            if old is None and len(self._entries) >= self.max_profiles:
                raise VoiceProfileError('session profile capacity exhausted')
            if old is not None:
                self._invalidate(old)
            entry = _Enrollment(grant, self._clock() + grant.lifetime_seconds)
            self._entries[grant.binding] = entry
            return self._status(entry, 'consent_verified')

    def _entry(self, binding):
        self._scope(binding)
        self._sweep_locked()
        entry = self._entries.get(binding)
        if entry is None:
            raise ConsentRequired('no active explicit permission for this speaker and epoch')
        return entry

    def _status(self, entry, reason=None):
        grant = entry.grant
        return ProfileStatus('ready' if entry.ready else 'collecting',
                             len(entry.pcm) / (2 * grant.channels * grant.sample_rate),
                             entry.voiced_frames / grant.sample_rate, entry.ready, reason)

    def status(self, binding):
        with self._lock:
            return self._status(self._entry(binding))

    def append(self, binding, frame: PCMFrame, *, speech: bool, isolated_speaker: bool):
        """Append raw capture only, after verified consent and attribution.

        speech/isolation must come from the trusted capture/diarization route.
        A direction alone is insufficient attribution for a mixed conversation.
        No signal-derived identity or embedding is computed here.
        """
        with self._lock:
            entry = self._entry(binding)  # intentionally BEFORE inspecting frame
            if type(speech) is not bool or type(isolated_speaker) is not bool:
                raise ValueError('explicit speech/isolation decisions required')
            if not isolated_speaker:
                self._invalidate(entry)
                entry.expected_source, entry.last_sequence = None, -1
                return self._status(entry, 'speaker_isolation_required')
            if not isinstance(frame, PCMFrame) or frame.duration_s > .120001:
                raise ValueError('bounded raw capture packet of at most 120 ms required')
            grant = entry.grant
            if ((frame.sample_rate, frame.channels) != (grant.sample_rate, grant.channels)
                    or frame.source_sample_rate != frame.sample_rate or frame.source_frame_count != frame.frames):
                self._invalidate(entry)
                raise ProfileScopeError('capture format/timeline changed; reset the epoch')
            begin, end = frame.source_start_frame, frame.source_start_frame + frame.frames
            if frame.sequence <= entry.last_sequence or (entry.expected_source is not None and begin < entry.expected_source):
                return self._status(entry, 'duplicate_or_overlap_ignored')
            entry.last_sequence = frame.sequence
            if end <= grant.not_before_source_frame:
                return self._status(entry, 'before_consent_boundary_ignored')
            if entry.ready:
                return self._status(entry, 'frozen_profile')
            if entry.expected_source is not None and begin != entry.expected_source:
                self._invalidate(entry)  # never splice across an unobserved speaker/gap
            entry.expected_source = end
            start = max(begin, grant.not_before_source_frame)
            count = end - start
            if not entry.pcm and not speech:
                return self._status(entry, 'waiting_for_speech')
            incoming_bytes = count * grant.channels * 2
            if len(entry.pcm) + incoming_bytes > int(self.max_seconds * grant.sample_rate) * grant.channels * 2:
                self._invalidate(entry)
                if not speech:
                    return self._status(entry, 'enrollment_window_restarted')
            if sum(len(x.pcm) for x in self._entries.values()) + incoming_bytes > self.max_pcm_bytes:
                raise VoiceProfileError('session PCM memory budget exhausted')
            offset = (start - begin) * grant.channels * 2
            if not entry.pcm:
                entry.buffer_source_start = start
            entry.pcm.extend(memoryview(frame.pcm)[offset:])
            if speech:
                entry.voiced_frames += count
            entry.ready = (len(entry.pcm) >= round(self.target_seconds * grant.sample_rate) * grant.channels * 2
                           and entry.voiced_frames >= round(self.min_voiced_seconds * grant.sample_rate))
            return self._status(entry)

    def import_worker_snapshot(self, grant, pcm, *, voiced_frames, source_start_frame):
        """Import only at the separately authenticated internal TTS endpoint.

        Its caller must authenticate the trusted worker, bound/decode the RPC,
        and use its own private permission authority to construct grant. This
        is not a public capture or client enrollment API; voiced_frames comes
        from the already-ready upstream enrollment, not a local VAD claim.
        """
        self.grant(grant)  # consent verification precedes PCM inspection
        with self._lock:
            entry = self._entry(grant.binding)
            try:
                if type(pcm) is not bytes or not pcm or len(pcm) % (2 * grant.channels):
                    raise ValueError('invalid internal PCM snapshot')
                count = len(pcm) // (2 * grant.channels)
                _integer(source_start_frame, 'snapshot source position')
                _integer(voiced_frames, 'snapshot voiced frames')
                if (source_start_frame < grant.not_before_source_frame
                        or source_start_frame + count >= 2**63
                        or not 0 <= voiced_frames <= count
                        or not self.target_seconds <= count / grant.sample_rate <= self.max_seconds
                        or voiced_frames / grant.sample_rate < self.min_voiced_seconds
                        or sum(len(x.pcm) for x in self._entries.values()) + len(pcm) > self.max_pcm_bytes):
                    raise ValueError('internal snapshot is not a bounded ready profile')
                entry.pcm.extend(pcm)
                entry.voiced_frames, entry.buffer_source_start = voiced_frames, source_start_frame
                entry.expected_source, entry.ready = source_start_frame + count, True
                return self._status(entry, 'authenticated_worker_snapshot')
            except BaseException:
                self._invalidate(entry)
                self._entries.pop(grant.binding, None)
                raise

    def acquire(self, binding) -> VoiceProfileLease:
        with self._lock:
            entry = self._entry(binding)
            if not entry.ready:
                raise ProfileNotReady('speaker reference is still enrolling')
            if len(entry.leases) >= self.max_leases:
                raise VoiceProfileError('profile synthesis lease capacity exhausted')
            lease = VoiceProfileLease(self, binding, entry.generation)
            entry.leases[lease._token] = lease
            self._lease_deadlines[lease._token] = min(entry.expires, self._clock() + self.lease_seconds)
            return lease

    def _validate_lease(self, lease, expected_binding):
        with self._lock:
            if (not isinstance(lease, VoiceProfileLease) or lease._store is not self
                    or lease._binding != expected_binding or lease._closed or lease._cancelled.is_set()):
                raise ProfileInvalidated('voice lease is revoked, closed or bound to another speaker')
            try:
                entry = self._entry(expected_binding)
            except (ConsentRequired, ProfileInvalidated) as exc:
                raise ProfileInvalidated('voice permission or epoch expired') from exc
            if (not entry.ready or entry.generation != lease._generation
                    or entry.leases.get(lease._token) is not lease or lease._cancelled.is_set()):
                raise ProfileInvalidated('voice profile generation is no longer active')
            return entry

    def _materialize(self, lease, expected_binding):
        with self._lock:
            entry = self._validate_lease(lease, expected_binding)
            if lease._path is not None:
                raise VoiceProfileError('a voice lease already has an active reference')
            folder = Path(tempfile.mkdtemp(prefix='emergmesh-voice-', dir=self._root))
            path = folder / 'reference.wav'
            try:
                descriptor = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
                with os.fdopen(descriptor, 'wb') as stream, wave.open(stream, 'wb') as wav:
                    wav.setnchannels(entry.grant.channels)
                    wav.setsampwidth(2)
                    wav.setframerate(entry.grant.sample_rate)
                    wav.writeframes(entry.pcm)
                lease._path = path
                return path
            except BaseException:
                shutil.rmtree(folder)
                raise

    def _release(self, lease):
        with self._lock:
            lease._closed = True
            lease._cancelled.set()
            self._remove_reference(lease)
            entry = self._entries.get(lease._binding)
            if entry is not None:
                entry.leases.pop(lease._token, None)
            self._lease_deadlines.pop(lease._token, None)

    def revoke(self, binding):
        with self._lock:
            if not isinstance(binding, VoiceBinding) or binding.session_id != self._session_id:
                raise ProfileScopeError('revocation belongs to another session')
            self._control_serial += 1
            for used_binding, evidence in self._used_consents.values():
                if used_binding == binding:
                    self._revoked_evidence.add((binding.speaker_id, binding.direction, evidence))
            removed = False
            for current, entry in tuple(self._entries.items()):
                key = (current.speaker_id, current.direction, entry.grant.evidence_sha256)
                if current == binding or key in self._revoked_evidence:
                    self._invalidate(entry)
                    del self._entries[current]
                    removed = True
            return removed

    def discard(self, binding):
        """Drop an ephemeral profile without withdrawing human permission."""
        with self._lock:
            if not isinstance(binding, VoiceBinding) or binding.session_id != self._session_id:
                raise ProfileScopeError('profile discard belongs to another session')
            self._control_serial += 1
            entry = self._entries.pop(binding, None)
            if entry is not None:
                self._invalidate(entry)
            return entry is not None

    def revoke_speaker(self, speaker_id):
        """Revoke this participant on both directions, including pending grants."""
        _identifier(speaker_id, 'speaker identifier')
        with self._lock:
            self._control_serial += 1
            for binding, evidence in self._used_consents.values():
                if binding.speaker_id == speaker_id:
                    self._revoked_evidence.add((speaker_id, binding.direction, evidence))
            removed = 0
            for binding, entry in tuple(self._entries.items()):
                if binding.speaker_id == speaker_id:
                    self._invalidate(entry)
                    del self._entries[binding]
                    removed += 1
            return removed

    def close(self):
        with self._lock:
            self._control_serial += 1
            for entry in self._entries.values():
                self._invalidate(entry)
            self._entries.clear()
            self._epochs.clear()
            self._used_consents.clear()
            self._revoked_evidence.clear()
            self._closed = True
            self._sweep_locked()


@contextmanager
def synthesis_reference(voice_profile, voice_binding, *, required=False):
    """Adapter contract: an invalid supplied profile NEVER falls back to stock.

    The None path is retained only for an explicitly separate fixed-voice
    benchmark/control mode. A live identity route must set required=True.
    """
    if voice_profile is None:
        if required or voice_binding is not None:
            raise ConsentRequired('this live synthesis requires an approved speaker profile')
        yield None
        return
    if not isinstance(voice_profile, VoiceProfileLease) or not isinstance(voice_binding, VoiceBinding):
        raise ProfileScopeError('a typed profile and exact job binding are required')
    voice_profile.assert_active(voice_binding)
    with voice_profile.reference_path(voice_binding) as path:
        yield path


def guard_profile_output(voice_profile, voice_binding):
    """Call immediately before native work and before forwarding every chunk."""
    if voice_profile is not None:
        voice_profile.assert_active(voice_binding)
