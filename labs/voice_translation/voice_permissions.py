"""Private operator permission authority; clients cannot choose proof files.

Records are provisioned by the operator from actual task authorization. This
module checks their integrity/scope, not a person's biometric identity. Explicit
withdrawals persist in a separately locked ledger shared by worker/TTS processes.
Mute, disconnect and epoch changes do not withdraw the underlying permission.
"""
from __future__ import annotations

from contextlib import contextmanager
import hashlib
import json
import math
import os
from pathlib import Path
import re
import stat
import tempfile
import time

from .voice_profiles import ConsentGrant, ConsentRequired, VoiceBinding, _identifier


ALLOWED_BASES = frozenset(('speaker_permission', 'speaker_explicit',
                          'operator_submitted_in_reply_to_voice_transfer_request'))


def _private_file(path, limit=131072):
    path = Path(path)
    error = 'permission data must be a bounded private absolute regular file'
    def resolves_to_self():
        try:
            return path.resolve() == path
        except RuntimeError as exc:
            # Older pathlib versions report symlink loops as RuntimeError.
            raise ValueError(error) from exc

    if (not path.is_absolute() or path.is_symlink() or not resolves_to_self()
            or not path.is_file()):
        raise ValueError(error)
    # Check the actual opened object, not an earlier pathname stat. Nonblocking
    # open avoids waiting for a writer if the path becomes a FIFO.
    fd = os.open(path, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0)
                 | getattr(os, 'O_NONBLOCK', 0))
    with os.fdopen(fd, 'rb') as stream:
        info = os.fstat(stream.fileno())
        if (not stat.S_ISREG(info.st_mode) or stat.S_IMODE(info.st_mode) & 0o077
                or info.st_size > limit):
            raise ValueError(error)
        raw = stream.read(limit + 1)
        if len(raw) > limit or len(raw) != info.st_size:
            raise ValueError(error)
        # Reject data whose file metadata or pathname changed while reading.
        # This is a bounded consistency check, not a filesystem transaction.
        def identity(value):
            return (value.st_dev, value.st_ino, value.st_mode, value.st_size,
                    value.st_mtime_ns, value.st_ctime_ns)
        if (identity(os.fstat(stream.fileno())) != identity(info)
                or identity(path.lstat()) != identity(info)
                or not resolves_to_self()):
            raise ValueError(error)
        return raw


def _private_json(raw):
    # Reject ambiguous private records instead of accepting last-key-wins.
    def unique(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError('duplicate private voice authority field')
            result[key] = value
        return result
    try:
        value = json.loads(raw, object_pairs_hook=unique)
    except RecursionError as exc:
        raise ValueError('private voice authority JSON exceeds parser depth') from exc
    if not isinstance(value, dict):
        raise ValueError('private voice authority record must be a JSON object')
    return value


class OperatorVoicePermissions:
    LOCK_TIMEOUT_SECONDS = .15

    def __init__(self, path):
        document = _private_json(_private_file(path))
        expected = {'schema', 'test_id', 'identity_required', 'reference_root', 'revocations_path',
                    'grant_seconds', 'target_seconds', 'min_voiced_seconds', 'speakers'}
        if (set(document) != expected or document['schema'] != 'emergmesh.voice_permissions.v1'
                or document['identity_required'] is not True):
            raise ValueError('invalid private voice permission store')
        _identifier(document['test_id'], 'active test identifier')
        self.identity_required = True
        if any(not isinstance(document[key], str) for key in ('reference_root', 'revocations_path')):
            raise ValueError('voice authority directories require path strings')
        self.reference_root = Path(document['reference_root'])
        self.revocations_path = Path(document['revocations_path'])
        for directory in (self.reference_root, self.revocations_path.parent):
            if (not directory.is_absolute() or directory.is_symlink() or directory.resolve() != directory
                    or not directory.is_dir() or stat.S_IMODE(directory.stat().st_mode) & 0o077):
                raise ValueError('voice authority directories must already be private absolute directories')
        if self.revocations_path.is_symlink() or self.revocations_path.resolve() != self.revocations_path:
            raise ValueError('revocation ledger must not redirect')
        self.target_seconds = document['target_seconds']
        self.min_voiced_seconds = document['min_voiced_seconds']
        self.grant_seconds = document['grant_seconds']
        if (any(type(x) not in (float, int) for x in (self.target_seconds, self.min_voiced_seconds, self.grant_seconds))
                or not 1 <= self.min_voiced_seconds <= self.target_seconds <= 12
                or not 1 <= self.grant_seconds <= 600):
            raise ValueError('invalid permission/enrollment budgets')
        speakers = document['speakers']
        if not isinstance(speakers, dict) or not 1 <= len(speakers) <= 16:
            raise ValueError('bounded preauthorized speaker mapping required')
        directory_info = self.revocations_path.parent.lstat()
        self._revocation_directory_identity = (directory_info.st_dev, directory_info.st_ino)
        self._speakers = {}
        self._pending_revocations = set()
        self._observed_revocations = set()
        self._revocation_lock_identity = None
        for speaker_id, value in speakers.items():
            _identifier(speaker_id, 'speaker identifier')
            if (not isinstance(value, dict) or set(value) != {'directions', 'single_speaker_route', 'scope',
                                                            'evidence_path', 'evidence_sha256', 'permission_ref'}
                    or value['single_speaker_route'] is not True or value['scope'] != 'current_test_only'
                    or not isinstance(value['directions'], list) or not value['directions']
                    or any(not isinstance(direction, str) for direction in value['directions'])
                    or len(value['directions']) != len(set(value['directions']))
                    or set(value['directions']) - {'incoming', 'outgoing'}
                    or not isinstance(value['evidence_path'], str)
                    or not isinstance(value['evidence_sha256'], str)
                    or not re.fullmatch(r'[a-f0-9]{64}', value['evidence_sha256'])):
                raise ValueError('invalid preauthorized single-speaker route')
            raw = _private_file(value['evidence_path'])
            if hashlib.sha256(raw).hexdigest() != value['evidence_sha256']:
                raise ValueError('permission evidence integrity failed')
            evidence = _private_json(raw)
            if (evidence.get('voice_identity_allowed') is not True
                    or not isinstance(evidence.get('basis'), str) or evidence.get('basis') not in ALLOWED_BASES
                    or evidence.get('permission_for_unrelated_voices_or_future_tasks_inferred') is not False):
                raise ConsentRequired('operator record does not permit this identity-transfer test')
            # Validate the private reference without creating a real grant.
            ConsentGrant(VoiceBinding('validation-only', speaker_id, value['directions'][0], 0),
                         'validation-only', value['evidence_sha256'], value['permission_ref'], 0)
            self._speakers[speaker_id] = dict(value)
        self._ledger(read_only=True)

    @classmethod
    def from_config(cls, config):
        if config is None:
            return None
        if not isinstance(config, dict) or set(config) != {'permission_store'}:
            raise ValueError('voice_identity requires only an operator permission_store path')
        return cls(config['permission_store'])

    def __repr__(self):
        return '<OperatorVoicePermissions private>'

    def public_speakers(self):
        return [{'id': key, 'directions': list(value['directions'])}
                for key, value in sorted(self._speakers.items())]

    def _record(self, speaker_id, direction):
        value = self._speakers.get(speaker_id)
        if value is None or direction not in value['directions']:
            raise ConsentRequired('speaker is not preauthorized for this capture route')
        return value

    def _key(self, speaker_id, direction):
        record = self._record(speaker_id, direction)
        return hashlib.sha256((speaker_id+'\0'+direction+'\0'+record['evidence_sha256']).encode()).hexdigest()

    @contextmanager
    def _locked(self):
        import fcntl
        directory = self.revocations_path.parent
        # A long-running authority must not keep trusting a directory whose
        # private-storage precondition has ceased to hold.
        def validate_directory():
            try:
                info = directory.lstat()
                mode = info.st_mode
                if ((info.st_dev, info.st_ino) != self._revocation_directory_identity
                        or not stat.S_ISDIR(mode) or stat.S_IMODE(mode) & 0o077
                        or directory.resolve() != directory):
                    raise ValueError('revocation directory must remain private and non-redirected')
            except RuntimeError as exc:
                raise ValueError('revocation directory cannot be resolved') from exc

        validate_directory()
        path = self.revocations_path.with_name(self.revocations_path.name+'.lock')
        if path.is_symlink():
            raise ValueError('revocation lock must not redirect')
        flags = os.O_RDWR | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0)
        if self._revocation_lock_identity is None:
            flags |= os.O_CREAT
        fd = os.open(path, flags, 0o600)
        with os.fdopen(fd, 'a+') as stream:
            def validate_lock():
                validate_directory()
                info = os.fstat(stream.fileno())
                named = path.lstat()
                identity = (info.st_dev, info.st_ino)
                if (not stat.S_ISREG(info.st_mode) or stat.S_IMODE(info.st_mode) & 0o077
                        or not stat.S_ISREG(named.st_mode)
                        or (named.st_dev, named.st_ino) != identity
                        or (self._revocation_lock_identity is not None
                            and self._revocation_lock_identity != identity)):
                    raise ValueError('revocation lock must remain the same private regular file')
                return identity

            validate_lock()
            deadline = time.monotonic() + self.LOCK_TIMEOUT_SECONDS
            while True:
                try:
                    fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise TimeoutError('voice authority lock deadline exceeded') from None
                    time.sleep(min(.01, remaining))
            # A replacement while waiting would otherwise let two workers
            # synchronize on unrelated inodes. Never adopt a different lock.
            self._revocation_lock_identity = validate_lock()
            yield validate_lock
            # Do not return a successful ledger result if its lock or
            # directory ceased to satisfy the authority contract during I/O.
            validate_lock()

    def _read_ledger(self):
        # lstat distinguishes a genuinely absent ledger from a dangling
        # symlink. An unexpected redirect must fail closed, not erase consent
        # withdrawals from the point of view of a long-running authority.
        try:
            self.revocations_path.lstat()
        except FileNotFoundError:
            return set()
        value = _private_json(_private_file(self.revocations_path, 524288))
        if (set(value) != {'schema', 'revoked'} or value['schema'] != 'emergmesh.voice_revocations.v1'
                or not isinstance(value['revoked'], list) or len(value['revoked']) > 4096
                or any(not isinstance(x, str) or not re.fullmatch(r'[a-f0-9]{64}', x) for x in value['revoked'])):
            raise ValueError('invalid durable revocation ledger')
        return set(value['revoked'])

    def _ledger(self, *, read_only=False, add=None):
        with self._locked() as validate_lock:
            values = self._read_ledger()
            # Withdrawals are monotonic within a running authority. A missing
            # or older ledger must not silently restore previously seen grants.
            if not self._observed_revocations.issubset(values):
                raise ValueError('durable revocation ledger rolled back')
            self._observed_revocations.update(values)
            if add is not None and add not in values:
                if len(values) >= 4096:
                    raise ValueError('durable revocation ledger budget exhausted')
                values.add(add)
                fd, temporary = tempfile.mkstemp(prefix='.voice-revoke-', dir=self.revocations_path.parent)
                try:
                    with os.fdopen(fd, 'w+b') as stream:
                        expected = json.dumps({'schema': 'emergmesh.voice_revocations.v1',
                                               'revoked': sorted(values)}).encode('ascii')
                        stream.write(expected)
                        stream.flush()
                        sealed = os.fstat(stream.fileno())
                        os.fsync(stream.fileno())
                        # Keep the descriptor open until publication, and
                        # reject a replaced or modified temporary record.
                        def identity(info):
                            return (info.st_dev, info.st_ino, info.st_mode,
                                    info.st_size, info.st_mtime_ns, info.st_ctime_ns)
                        # Lock validation can itself wait on filesystem I/O.
                        # Read the expected bytes after that validation.
                        validate_lock()
                        stream.seek(0)
                        if stream.read(len(expected) + 1) != expected:
                            raise ValueError('temporary revocation record changed')
                        if (identity(os.fstat(stream.fileno())) != identity(sealed)
                                or identity(os.lstat(temporary)) != identity(sealed)):
                            raise ValueError('temporary revocation record changed')
                        os.replace(temporary, self.revocations_path)
                finally:
                    if os.path.exists(temporary):
                        os.unlink(temporary)
            if add is not None:
                # A previous replace may have succeeded while directory fsync
                # failed. Retry the durability barrier even for an existing key.
                validate_lock()
                directory_fd = os.open(self.revocations_path.parent, os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0))
                try:
                    info = os.fstat(directory_fd)
                    if ((info.st_dev, info.st_ino) != self._revocation_directory_identity
                            or not stat.S_ISDIR(info.st_mode) or stat.S_IMODE(info.st_mode) & 0o077):
                        raise ValueError('revocation directory sync descriptor changed')
                    os.fsync(directory_fd)
                finally:
                    os.close(directory_fd)
                validate_lock()
                if self._read_ledger() != values:
                    raise ValueError('published revocation ledger changed')
            self._observed_revocations.update(values)
            return values

    def check(self, grant):
        """Distinguish a real withdrawal from unavailable private storage."""
        if not isinstance(grant, ConsentGrant):
            return 'unavailable'
        key = None
        try:
            record = self._record(grant.binding.speaker_id, grant.binding.direction)
            if (grant.evidence_sha256 != record['evidence_sha256']
                    or grant.permission_ref != record['permission_ref']
                    or grant.lifetime_seconds > self.grant_seconds):
                return 'unavailable'
            key = self._key(grant.binding.speaker_id, grant.binding.direction)
            if key in self._pending_revocations:
                return 'revoked'
            values = self._ledger(read_only=True)
            # The ledger read may wait on another writer. Recheck the local
            # fence after I/O so a withdrawal during that wait cannot be missed.
            if key in self._pending_revocations or key in values:
                return 'revoked'
            return 'authorized'
        except (ConsentRequired, ValueError, OSError):
            # A valid local withdrawal remains authoritative even when the
            # concurrent durable read failed. Do not invent a withdrawal for
            # an invalid grant or an unrelated speaker.
            if key is not None and key in self._pending_revocations:
                return 'revoked'
            return 'unavailable'

    def verify(self, grant):
        return self.check(grant) == 'authorized'

    def make_grant(self, binding, grant_id, boundary, rate, channels, *, lifetime_seconds=None):
        record = self._record(binding.speaker_id, binding.direction)
        if lifetime_seconds is not None and (
                type(lifetime_seconds) not in (int, float)
                or (type(lifetime_seconds) is float and not math.isfinite(lifetime_seconds))
                or lifetime_seconds < 1):
            raise ValueError('requested grant lifetime must be a finite number of at least one second')
        lifetime = self.grant_seconds if lifetime_seconds is None else min(self.grant_seconds, lifetime_seconds)
        grant = ConsentGrant(binding, grant_id, record['evidence_sha256'], record['permission_ref'],
                             boundary, rate, channels, lifetime)
        if not self.verify(grant):
            raise ConsentRequired('speaker authorization is withdrawn or unavailable')
        return grant

    def deny(self, speaker_id, direction):
        """Fence grants in this process immediately, even before a disk write."""
        self._pending_revocations.add(self._key(speaker_id, direction))

    def revoke(self, speaker_id, direction):
        # No session/epoch precondition: a queued withdrawal must survive
        # disconnect, newer configure and process restart. Idempotent by key.
        self.deny(speaker_id, direction)
        self._ledger(add=self._key(speaker_id, direction))
