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
import secrets
import time

from .voice_profiles import ConsentGrant, ConsentRequired, VoiceBinding, _identifier


ALLOWED_BASES = frozenset(('speaker_permission', 'speaker_explicit',
                          'operator_submitted_in_reply_to_voice_transfer_request'))


def _document_path(value):
    # JSON/config paths are text, not arbitrary Path constructor arguments.
    if not isinstance(value, str) or not value or '\0' in value:
        raise ValueError('private permission path must be nonempty text')
    return Path(value)


def _private_directory_identity(path):
    try:
        if not path.is_absolute() or path.is_symlink() or path.resolve() != path:
            raise ValueError('voice authority directory must not redirect')
        # Do not follow a final-component redirect installed after resolve().
        metadata = path.lstat()
        # lstat() protects only the final component. Recheck ancestors
        # without following their final components after resolution as well.
        # This is a point-in-time check, not an atomic directory traversal.
        if any(not stat.S_ISDIR(parent.lstat().st_mode) for parent in path.parents):
            raise ValueError('voice authority directory must not redirect')
        # Ancestor traversal can overlap a directory replacement or chmod.
        # Re-sample the named directory before accepting the earlier identity.
        final = path.lstat()
        if (metadata.st_dev, metadata.st_ino, metadata.st_mode) != (
                final.st_dev, final.st_ino, final.st_mode):
            raise ValueError('voice authority directory changed during validation')
    except RuntimeError as exc:
        raise ValueError('voice authority directory must not redirect') from exc
    if not stat.S_ISDIR(metadata.st_mode) or stat.S_IMODE(metadata.st_mode) & 0o077:
        raise ValueError('voice authority directories must already be private absolute directories')
    return metadata.st_dev, metadata.st_ino


def _private_file(path, limit=131072):
    path = Path(path)
    if (not path.is_absolute() or path.is_symlink() or path.resolve() != path or not path.is_file()
            or stat.S_IMODE(path.stat().st_mode) & 0o077 or path.stat().st_size > limit):
        raise ValueError('permission data must be a bounded private absolute regular file')
    # Check the actual opened object, not only the earlier pathname sample.
    # Nonblocking open avoids waiting on a FIFO substituted before open.
    fd = os.open(path, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0)
                 | getattr(os, 'O_NONBLOCK', 0))
    with os.fdopen(fd, 'rb') as stream:
        opened = os.fstat(stream.fileno())
        if (not stat.S_ISREG(opened.st_mode) or stat.S_IMODE(opened.st_mode) & 0o077
                or opened.st_nlink != 1 or opened.st_size > limit):
            raise ValueError('permission data must be a bounded private absolute regular file')
        raw = stream.read(limit + 1)
        if len(raw) > limit:
            raise ValueError('permission data exceeds private file budget')
        # Refuse a stale snapshot if the opened private object was replaced
        # or modified while reading it. In particular, an old ledger must
        # not authorize a grant after a newer withdrawal becomes visible.
        # Resolve before the final metadata samples: resolution itself
        # traverses the filesystem and can overlap a ledger publication.
        if path.resolve() != path:
            raise ValueError('private permission file changed during read')
        # A same-inode redirect through an ancestor can evade the file
        # identity comparison even if the final component is not a link.
        if any(not stat.S_ISDIR(parent.lstat().st_mode) for parent in path.parents):
            raise ValueError('private permission file changed during read')
        # Sample the opened and named file after the ancestor traversal, which
        # may itself overlap a permission change or replacement.
        final = os.fstat(stream.fileno())
        named = path.lstat()
        def identity(metadata):
            return (metadata.st_dev, metadata.st_ino, metadata.st_mode,
                    metadata.st_nlink, metadata.st_size, metadata.st_mtime_ns, metadata.st_ctime_ns)
        if (identity(opened) != identity(final)
                or identity(final) != identity(named)):
            raise ValueError('private permission file changed during read')
        return raw


def _strict_json(raw):
    def unique_object(pairs):
        result = {}
        for key, item in pairs:
            if key in result:
                raise ValueError('duplicate private permission JSON key')
            result[key] = item
        return result
    def reject_constant(_token):
        raise ValueError("nonstandard private permission JSON constant")
    def finite_float(token):
        value = float(token)
        if not math.isfinite(value):
            raise ValueError('private permission JSON number exceeds finite float range')
        return value
    try:
        return json.loads(raw, object_pairs_hook=unique_object, parse_constant=reject_constant,
                          parse_float=finite_float)
    except RecursionError as exc:
        raise ValueError('private permission JSON nesting exceeds parser limit') from exc


class OperatorVoicePermissions:
    LOCK_TIMEOUT_SECONDS = .15

    def __init__(self, path):
        document = _strict_json(_private_file(path))
        expected = {'schema', 'test_id', 'identity_required', 'reference_root', 'revocations_path',
                    'grant_seconds', 'target_seconds', 'min_voiced_seconds', 'speakers'}
        if (not isinstance(document, dict) or set(document) != expected or document['schema'] != 'emergmesh.voice_permissions.v1'
                or document['identity_required'] is not True):
            raise ValueError('invalid private voice permission store')
        _identifier(document['test_id'], 'active test identifier')
        self.identity_required = True
        self.reference_root = _document_path(document['reference_root'])
        self.revocations_path = _document_path(document['revocations_path'])
        _private_directory_identity(self.reference_root)
        self._ledger_directory_identity = _private_directory_identity(self.revocations_path.parent)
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
        self._speakers = {}
        self._pending_revocations = set()
        self._observed_revocations = set()
        for speaker_id, value in speakers.items():
            _identifier(speaker_id, 'speaker identifier')
            if (not isinstance(value, dict) or set(value) != {'directions', 'single_speaker_route', 'scope',
                                                            'evidence_path', 'evidence_sha256', 'permission_ref'}
                    or value['single_speaker_route'] is not True or value['scope'] != 'current_test_only'
                    or not isinstance(value['directions'], list) or not value['directions']
                    or any(not isinstance(direction, str) for direction in value['directions'])
                    or len(value['directions']) != len(set(value['directions']))
                    or set(value['directions']) - {'incoming', 'outgoing'}
                    or not isinstance(value['evidence_sha256'], str)
                    or not re.fullmatch(r'[a-f0-9]{64}', value['evidence_sha256'])):
                raise ValueError('invalid preauthorized single-speaker route')
            raw = _private_file(_document_path(value['evidence_path']))
            if hashlib.sha256(raw).hexdigest() != value['evidence_sha256']:
                raise ValueError('permission evidence integrity failed')
            evidence = _strict_json(raw)
            if (not isinstance(evidence, dict) or evidence.get('voice_identity_allowed') is not True
                    or not isinstance(evidence.get('basis'), str) or evidence['basis'] not in ALLOWED_BASES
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
        return cls(_document_path(config['permission_store']))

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

    def _check_ledger_directory(self):
        # An absent ledger is valid only in the private directory provisioned
        # for this authority. A substituted directory must not erase revocations.
        if _private_directory_identity(self.revocations_path.parent) != self._ledger_directory_identity:
            raise ValueError('revocation ledger directory identity changed')

    @contextmanager
    def _open_ledger_directory(self):
        # Anchor namespace operations to the verified directory inode.
        # A pathname can be replaced even after the final identity check.
        fd = os.open(self.revocations_path.parent, os.O_RDONLY
                     | getattr(os, 'O_DIRECTORY', 0)
                     | getattr(os, 'O_NOFOLLOW', 0))
        try:
            metadata = os.fstat(fd)
            if (not stat.S_ISDIR(metadata.st_mode)
                    or stat.S_IMODE(metadata.st_mode) & 0o077
                    or (metadata.st_dev, metadata.st_ino) != self._ledger_directory_identity):
                raise ValueError('revocation ledger directory identity or privacy changed')
            yield fd
        finally:
            os.close(fd)

    @contextmanager
    def _locked(self):
        import fcntl
        self._check_ledger_directory()
        path = self.revocations_path.with_name(self.revocations_path.name+'.lock')
        if path.is_symlink():
            raise ValueError('revocation lock must not redirect')
        # Create or open the lock relative to the verified directory, never
        # through a parent pathname that could change at the actual open.
        with self._open_ledger_directory() as directory_fd:
            fd = os.open(path.name, os.O_CREAT | os.O_RDWR
                         | getattr(os, 'O_NOFOLLOW', 0)
                         | getattr(os, 'O_NONBLOCK', 0), 0o600,
                         dir_fd=directory_fd)
        with os.fdopen(fd, 'a+') as stream:
            metadata = os.fstat(stream.fileno())
            mode = metadata.st_mode
            if (not stat.S_ISREG(mode) or stat.S_IMODE(mode) & 0o077
                    or metadata.st_nlink != 1):
                raise ValueError('revocation lock must be a private regular file')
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
            def revalidate():
                self._check_ledger_directory()
                # A lock on a replaced inode no longer serializes the ledger.
                opened = os.fstat(stream.fileno())
                named = path.lstat()
                if (not stat.S_ISREG(opened.st_mode) or not stat.S_ISREG(named.st_mode)
                        or opened.st_nlink != 1 or named.st_nlink != 1
                        or (stat.S_IMODE(opened.st_mode) | stat.S_IMODE(named.st_mode)) & 0o077
                        or (opened.st_dev, opened.st_ino) != (named.st_dev, named.st_ino)):
                    raise ValueError('revocation lock identity or privacy changed')
                # Sampling the lock pathname traverses the directory again.
                # Refuse exposure or replacement during that last sample.
                self._check_ledger_directory()
            revalidate()
            yield revalidate

    def _read_ledger(self):
        # exists() follows symlinks and treats a dangling redirect as an
        # absent ledger, which could silently reauthorize a revoked grant.
        try:
            self.revocations_path.lstat()
        except FileNotFoundError:
            # A writer outside the lock protocol may publish between the
            # absence sample and our decision. Sample again before treating
            # a missing ledger as an empty one; a now-present file must be
            # validated normally, including redirects and private metadata.
            try:
                self.revocations_path.lstat()
            except FileNotFoundError:
                return set()
        value = _strict_json(_private_file(self.revocations_path, 524288))
        if (not isinstance(value, dict) or set(value) != {'schema', 'revoked'}
                or value['schema'] != 'emergmesh.voice_revocations.v1'
                or not isinstance(value['revoked'], list) or len(value['revoked']) > 4096
                or any(not isinstance(x, str) or not re.fullmatch(r'[a-f0-9]{64}', x) for x in value['revoked'])):
            raise ValueError('invalid durable revocation ledger')
        return set(value['revoked'])

    def _observe_known_withdrawals(self, values):
        # Even a conflicting snapshot can contain a real withdrawal. Keep
        # this conservative fence bounded to the configured voice routes.
        known_keys = {self._key(speaker, direction)
                      for speaker, record in self._speakers.items()
                      for direction in record['directions']}
        self._observed_revocations.update(values & known_keys)

    def _ledger(self, *, read_only=False, add=None):
        with self._locked() as revalidate:
            def read_revalidated():
                snapshot = self._read_ledger()
                try:
                    revalidate()
                except (ValueError, OSError):
                    # The snapshot cannot authorize anyone once serialization
                    # fails. Still fence configured routes seen withdrawn in
                    # the validated private file, even if storage rolls back.
                    self._observe_known_withdrawals(snapshot)
                    raise
                return snapshot

            values = read_revalidated()
            # Revocations are append-only for this authority. A valid-looking
            # older snapshot (or deletion) must not undo observed withdrawals.
            if not self._observed_revocations.issubset(values):
                # A divergent snapshot may still contain new withdrawals.
                # Fence known routes conservatively, without accumulating
                # arbitrary hashes from repeatedly corrupted snapshots.
                self._observe_known_withdrawals(values)
                raise ValueError('durable revocation ledger regressed')
            self._observed_revocations.update(values)
            if add is not None and add not in values:
                if len(values) >= 4096:
                    raise ValueError('durable revocation ledger budget exhausted')
                previous = values.copy()
                values.add(add)
                with self._open_ledger_directory() as directory_fd:
                    candidate_name = '.voice-revoke-' + secrets.token_hex(16)
                    temporary = self.revocations_path.parent / candidate_name
                    fd = os.open(candidate_name, os.O_WRONLY | os.O_CREAT | os.O_EXCL
                                 | getattr(os, 'O_NOFOLLOW', 0), 0o600,
                                 dir_fd=directory_fd)
                    try:
                        payload = json.dumps({'schema': 'emergmesh.voice_revocations.v1',
                                              'revoked': sorted(values)}).encode('ascii')
                        with os.fdopen(fd, 'wb') as stream:
                            stream.write(payload)
                            stream.flush()
                            os.fsync(stream.fileno())
                        revalidate()
                        # Refuse to overwrite a changed ledger even if a writer
                        # outside the lock protocol left the lock inode intact.
                        current = read_revalidated()
                        if current != previous:
                            self._observe_known_withdrawals(current)
                            raise ValueError('durable revocation ledger changed before publish')
                        revalidate()
                        # The candidate is not authoritative until publication.
                        # Refuse a changed or exposed candidate before it can
                        # overwrite previously durable withdrawals.
                        if _private_file(temporary, 524288) != payload:
                            raise ValueError('revocation ledger candidate changed before publish')
                        # Candidate validation traverses the filesystem too.
                        # Check serialization again before publishing its result.
                        revalidate()
                        # A publisher outside the lock protocol may have changed
                        # the ledger while the candidate was being validated.
                        current = read_revalidated()
                        if current != previous:
                            self._observe_known_withdrawals(current)
                            raise ValueError('durable revocation ledger changed before publish')
                        # The last ledger read can itself overlap a change to
                        # the unpublished candidate. Reject a stale candidate
                        # snapshot before replacing the durable ledger.
                        if _private_file(temporary, 524288) != payload:
                            raise ValueError('revocation ledger candidate changed before publish')
                        revalidate()
                        os.replace(candidate_name, self.revocations_path.name,
                                   src_dir_fd=directory_fd, dst_dir_fd=directory_fd)
                    finally:
                        # Never clean up a file in a substituted directory.
                        try:
                            os.unlink(candidate_name, dir_fd=directory_fd)
                        except FileNotFoundError:
                            pass
            if add is not None:
                # A previous replace may have succeeded before directory fsync
                # failed. Even an idempotent retry must confirm durability.
                revalidate()
                # Reject a final-component redirect at the actual open, even
                # if it points back to the same directory inode and is removed
                # before the subsequent pathname revalidation.
                with self._open_ledger_directory() as directory_fd:
                    os.fsync(directory_fd)
                # Do not acknowledge a withdrawal if the published ledger
                # was replaced or rolled back during directory synchronization.
                current = read_revalidated()
                if current != values:
                    self._observe_known_withdrawals(current)
                    raise ValueError('durable revocation ledger changed during sync')
            revalidate()
            self._observed_revocations.update(values)
            return values

    def check(self, grant):
        """Distinguish a real withdrawal from unavailable private storage."""
        if not isinstance(grant, ConsentGrant):
            return 'unavailable'
        try:
            record = self._record(grant.binding.speaker_id, grant.binding.direction)
            if (grant.evidence_sha256 != record['evidence_sha256']
                    or grant.permission_ref != record['permission_ref']
                    or grant.lifetime_seconds > self.grant_seconds):
                return 'unavailable'
            key = self._key(grant.binding.speaker_id, grant.binding.direction)
            if key in self._pending_revocations or key in self._observed_revocations:
                return 'revoked'
            try:
                values = self._ledger(read_only=True)
            except (ValueError, OSError):
                # A confirmed local or previously observed durable withdrawal
                # remains a withdrawal when private storage becomes unavailable.
                return ('revoked' if key in self._pending_revocations or key in self._observed_revocations
                        else 'unavailable')
            # A local withdrawal or a newer durable observation may arrive
            # after this snapshot was read. Recheck both process-local fences.
            if key in values or key in self._pending_revocations or key in self._observed_revocations:
                return 'revoked'
            return 'authorized'
        except (ConsentRequired, ValueError, OSError):
            return 'unavailable'

    def verify(self, grant):
        return self.check(grant) == 'authorized'

    def make_grant(self, binding, grant_id, boundary, rate, channels, *, lifetime_seconds=None):
        record = self._record(binding.speaker_id, binding.direction)
        # Reject invalid requests before min() can hide NaN or infinity.
        if lifetime_seconds is not None and (
                type(lifetime_seconds) not in (int, float)
                or not 1 <= lifetime_seconds < float('inf')):
            raise ValueError('requested consent lifetime must be finite and at least one second')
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
