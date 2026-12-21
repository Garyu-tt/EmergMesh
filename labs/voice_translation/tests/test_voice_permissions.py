"""Private authority integrity and durable withdrawal, with synthetic records."""
import json
import os
from pathlib import Path
import stat
import tempfile
import time
import unittest
from unittest import mock

from labs.voice_translation.voice_permissions import OperatorVoicePermissions, _private_file
from labs.voice_translation.voice_profiles import ConsentRequired, VoiceBinding
from labs.voice_translation.tests.test_worker_voice import permission_fixture


class PermissionTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.policy, self.path, self.value = permission_fixture(self.root)

    def tearDown(self):
        self.temp.cleanup()

    def grant(self, policy=None, speaker='operator', direction='outgoing', session='session-a', epoch=1):
        return (policy or self.policy).make_grant(VoiceBinding(session, speaker, direction, epoch),
                                                 'nonce', 0, 48000, 2)

    def test_requested_grant_lifetime_is_validated_before_clamping(self):
        binding = VoiceBinding('session-a', 'operator', 'outgoing', 1)
        def issue(lifetime):
            return self.policy.make_grant(binding, 'nonce', 0, 48000, 2,
                                          lifetime_seconds=lifetime)
        for invalid in (float('nan'), float('inf'), -float('inf'), True, False, '5', 0, -1):
            with self.subTest(invalid=invalid):
                with self.assertRaises(ValueError):
                    issue(invalid)
        self.assertEqual(issue(None).lifetime_seconds, self.policy.grant_seconds)
        self.assertEqual(issue(self.policy.grant_seconds + 1).lifetime_seconds,
                         self.policy.grant_seconds)
        self.assertEqual(issue(1).lifetime_seconds, 1)

    def test_exact_operator_submission_basis_and_bounded_private_mapping(self):
        self.assertTrue(self.policy.verify(self.grant()))
        with self.assertRaises(ConsentRequired):
            self.grant(speaker='unlisted')
        with self.assertRaises(ConsentRequired):
            self.grant(direction='incoming')
        with self.assertRaises(ValueError):
            OperatorVoicePermissions.from_config({'permission_store': str(self.path),
                                                   'permission_ref': 'client-supplied'})
        self.assertNotIn(str(self.root), repr(self.policy))
        self.assertEqual(set(self.policy.public_speakers()[0]), {'id', 'directions'})

    def test_malformed_policy_field_types_are_validation_errors(self):
        import copy
        for field, invalid in (('reference_root', []), ('revocations_path', {}),
                               ('reference_root', None)):
            with self.subTest(field=field, invalid=invalid):
                value = copy.deepcopy(self.value)
                value[field] = invalid
                self.path.write_text(json.dumps(value))
                with self.assertRaises(ValueError):
                    OperatorVoicePermissions(self.path)
        for field, invalid in (('directions', [[]]), ('directions', [{}]),
                               ('evidence_path', None)):
            with self.subTest(field=field, invalid=invalid):
                value = copy.deepcopy(self.value)
                value['speakers']['operator'][field] = invalid
                self.path.write_text(json.dumps(value))
                with self.assertRaises(ValueError):
                    OperatorVoicePermissions(self.path)

    def test_malformed_evidence_basis_is_consent_refusal(self):
        import hashlib
        evidence = Path(self.value['speakers']['operator']['evidence_path'])
        value = json.loads(evidence.read_bytes())
        for invalid in ([], {}, None):
            with self.subTest(invalid=invalid):
                value['basis'] = invalid
                evidence.write_text(json.dumps(value))
                for speaker in self.value['speakers'].values():
                    speaker['evidence_sha256'] = hashlib.sha256(evidence.read_bytes()).hexdigest()
                self.path.write_text(json.dumps(self.value))
                with self.assertRaises(ConsentRequired):
                    OperatorVoicePermissions(self.path)

    def test_evidence_must_explicitly_disclaim_unrelated_or_future_permission(self):
        import hashlib
        evidence = Path(self.value['speakers']['operator']['evidence_path'])
        original = json.loads(evidence.read_bytes())
        field = 'permission_for_unrelated_voices_or_future_tasks_inferred'
        for invalid in (True, 0, 1, 'false', [], {}, None, 'missing'):
            with self.subTest(invalid=invalid):
                value = dict(original)
                if invalid == 'missing':
                    del value[field]
                else:
                    value[field] = invalid
                evidence.write_text(json.dumps(value))
                for speaker in self.value['speakers'].values():
                    speaker['evidence_sha256'] = hashlib.sha256(evidence.read_bytes()).hexdigest()
                self.path.write_text(json.dumps(self.value))
                with self.assertRaises(ConsentRequired):
                    OperatorVoicePermissions(self.path)
        evidence.write_text(json.dumps(original))
        for speaker in self.value['speakers'].values():
            speaker['evidence_sha256'] = hashlib.sha256(evidence.read_bytes()).hexdigest()
        self.path.write_text(json.dumps(self.value))
        policy = OperatorVoicePermissions(self.path)
        self.assertTrue(policy.verify(self.grant(policy)))

    def test_modified_evidence_or_public_permissions_file_is_rejected(self):
        evidence = Path(self.value['speakers']['operator']['evidence_path'])
        evidence.write_bytes(evidence.read_bytes() + b' ')
        with self.assertRaisesRegex(ValueError, 'integrity'):
            OperatorVoicePermissions(self.path)
        evidence.write_bytes(evidence.read_bytes()[:-1])
        self.path.chmod(0o644)
        with self.assertRaisesRegex(ValueError, 'private'):
            OperatorVoicePermissions(self.path)

    def test_private_read_rechecks_size_on_open_descriptor(self):
        path = self.root / 'oversized.json'
        path.write_bytes(b'x' * 65)
        path.chmod(0o600)
        actual_stat = Path.stat
        def stale_stat(obj, *args, **kwargs):
            result = actual_stat(obj, *args, **kwargs)
            if obj == path:
                fields = list(result)
                fields[6] = 1
                return os.stat_result(fields)
            return result
        with mock.patch.object(Path, 'stat', stale_stat):
            with self.assertRaises(ValueError):
                _private_file(path, limit=64)
        path.write_bytes(b'x' * 64)
        self.assertEqual(_private_file(path, limit=64), b'x' * 64)

    def test_private_read_refuses_short_read_with_unchanged_metadata(self):
        from contextlib import contextmanager
        path = self.root / 'private.json'
        path.write_bytes(b'{}trailing-data')
        path.chmod(0o600)
        actual_fdopen = os.fdopen

        @contextmanager
        def short_open(*args, **kwargs):
            with actual_fdopen(*args, **kwargs) as stream:
                with mock.patch.object(stream, 'read', return_value=b'{}'):
                    yield stream

        with mock.patch.object(os, 'fdopen', side_effect=short_open):
            with self.assertRaises(ValueError):
                _private_file(path)
        self.assertEqual(_private_file(path), b'{}trailing-data')

    def test_ledger_path_resolution_failure_is_unavailable(self):
        grant = self.grant()
        self.policy.revoke('other', 'incoming')
        ledger = self.root / 'revocations.json'
        resolve = Path.resolve

        def fail_resolution(path, *args, **kwargs):
            if path == ledger:
                raise RuntimeError('synthetic symlink loop during resolution')
            return resolve(path, *args, **kwargs)

        with mock.patch.object(Path, 'resolve', fail_resolution):
            self.assertEqual(self.policy.check(grant), 'unavailable')
        self.assertEqual(self.policy.check(grant), 'authorized')

    def test_private_read_refuses_changes_during_read(self):
        path = self.root / 'private.json'
        actual_fstat = os.fstat
        for change in ('mode', 'replace'):
            with self.subTest(change=change):
                path.write_bytes(b'original')
                path.chmod(0o600)
                mutated = False
                def mutate_after_stat(fd):
                    nonlocal mutated
                    info = actual_fstat(fd)
                    if mutated:
                        return info
                    mutated = True
                    if change == 'mode':
                        path.chmod(0o644)
                    else:
                        path.rename(self.root / 'previous.json')
                        path.write_bytes(b'replacement')
                        path.chmod(0o600)
                    return info
                with mock.patch.object(os, 'fstat', side_effect=mutate_after_stat):
                    with self.assertRaises(ValueError):
                        _private_file(path)

    def test_revoke_persists_across_process_session_epoch_and_is_speaker_scoped(self):
        grant = self.grant()
        self.policy.revoke('operator', 'outgoing')
        self.policy.revoke('operator', 'outgoing')
        restarted = OperatorVoicePermissions(self.path)
        self.assertFalse(restarted.verify(grant))
        with self.assertRaises(ConsentRequired):
            self.grant(restarted, session='fresh-session', epoch=4)
        self.assertTrue(restarted.verify(self.grant(restarted, speaker='other', direction='incoming')))
        ledger = json.loads((self.root / 'revocations.json').read_text())
        self.assertEqual(len(ledger['revoked']), 1)
        self.assertEqual((self.root / 'revocations.json').stat().st_mode & 0o777, 0o600)
        self.assertNotIn('operator', json.dumps(ledger))

    def test_revocation_directory_no_longer_private_fails_closed(self):
        grant = self.grant()
        self.assertEqual(self.policy.check(grant), 'authorized')
        self.root.chmod(0o755)
        try:
            self.assertEqual(self.policy.check(grant), 'unavailable')
            with self.assertRaises(ConsentRequired):
                self.grant()
        finally:
            self.root.chmod(0o700)
        self.assertEqual(self.policy.check(grant), 'authorized')

    def test_replaced_private_directory_cannot_erase_known_withdrawal(self):
        grant = self.grant()
        observer = OperatorVoicePermissions(self.path)
        self.policy.revoke('operator', 'outgoing')
        self.assertEqual(observer.check(grant), 'revoked')
        moved = self.root.with_name(self.root.name + '-original')
        self.root.rename(moved)
        self.root.mkdir(mode=0o700)
        try:
            self.assertEqual(observer.check(grant), 'unavailable')
            with self.assertRaises(ConsentRequired):
                self.grant(observer)
        finally:
            for child in self.root.iterdir():
                child.unlink()
            self.root.rmdir()
            moved.rename(self.root)
        self.assertEqual(observer.check(grant), 'revoked')

    def test_observed_revocations_cannot_rollback_in_same_directory(self):
        grant = self.grant()
        observer = OperatorVoicePermissions(self.path)
        self.policy.revoke('operator', 'outgoing')
        self.assertEqual(observer.check(grant), 'revoked')
        ledger = self.root / 'revocations.json'
        saved = ledger.read_bytes()
        ledger.unlink()
        self.assertEqual(observer.check(grant), 'unavailable')
        ledger.write_text('{"schema":"emergmesh.voice_revocations.v1","revoked":[]}')
        ledger.chmod(0o600)
        self.assertEqual(observer.check(grant), 'unavailable')
        with self.assertRaises(ConsentRequired):
            self.grant(observer)
        ledger.write_bytes(saved)
        self.assertEqual(observer.check(grant), 'revoked')

    def test_failed_persistence_never_reenables_in_process_permission(self):
        with mock.patch.object(self.policy, '_ledger', side_effect=OSError('synthetic disk failure')):
            with self.assertRaises(OSError):
                self.policy.revoke('operator', 'outgoing')
        with self.assertRaises(ConsentRequired):
            self.grant()

    def test_dangling_revocation_link_cannot_restore_permission(self):
        grant = self.grant()
        self.policy.revoke('operator', 'outgoing')
        ledger = self.root / 'revocations.json'
        ledger.rename(self.root / 'withdrawal-backup.json')
        ledger.symlink_to(self.root / 'missing.json')
        # A different process must fail closed instead of seeing an empty ledger.
        with self.assertRaises(ValueError):
            OperatorVoicePermissions(self.path)
        # Use a separate preexisting authority without the pending in-memory fence.
        ledger.unlink()
        (self.root / 'withdrawal-backup.json').rename(ledger)
        other = OperatorVoicePermissions(self.path)
        ledger.rename(self.root / 'withdrawal-backup.json')
        ledger.symlink_to(self.root / 'missing.json')
        self.assertEqual(other.check(grant), 'unavailable')
        with self.assertRaises(ConsentRequired):
            self.grant(other)

    def test_duplicate_revocation_keys_fail_closed(self):
        grant = self.grant()
        other = OperatorVoicePermissions(self.path)
        self.policy.revoke('operator', 'outgoing')
        ledger = self.root / 'revocations.json'
        original = ledger.read_text()
        ledger.write_text(original[:-1] + ', "revoked": []}')
        self.assertEqual(other.check(grant), 'unavailable')
        with self.assertRaises(ValueError):
            OperatorVoicePermissions(self.path)
        ledger.write_text(original)
        self.assertEqual(other.check(grant), 'revoked')

    def test_malformed_top_level_revocation_documents_fail_closed(self):
        grant = self.grant()
        other = OperatorVoicePermissions(self.path)
        self.policy.revoke('operator', 'outgoing')
        ledger = self.root / 'revocations.json'
        original = ledger.read_bytes()
        for malformed in (b'null', b'true', b'1', b'[[1]]',
                          b'["schema", "revoked"]', b'"schema"'):
            with self.subTest(malformed=malformed):
                ledger.write_bytes(malformed)
                self.assertEqual(other.check(grant), 'unavailable')
                with self.assertRaises(ConsentRequired):
                    self.grant(other)
                with self.assertRaises(ValueError):
                    OperatorVoicePermissions(self.path)
        ledger.write_bytes(original)
        self.assertEqual(other.check(grant), 'revoked')

    def test_excessively_nested_revocation_document_fails_closed(self):
        grant = self.grant()
        other = OperatorVoicePermissions(self.path)
        self.policy.revoke('operator', 'outgoing')
        ledger = self.root / 'revocations.json'
        original = ledger.read_bytes()
        # The byte budget alone does not bound JSON recursion depth.
        ledger.write_bytes(b'[' * 10000 + b'0' + b']' * 10000)
        self.assertEqual(other.check(grant), 'unavailable')
        with self.assertRaises(ConsentRequired):
            self.grant(other)
        with self.assertRaises(ValueError):
            OperatorVoicePermissions(self.path)
        # Older supported Python JSON decoders raise RecursionError rather
        # than returning a nested object. Exercise that path on every runtime.
        with mock.patch('labs.voice_translation.voice_permissions.json.loads',
                        side_effect=RecursionError('synthetic parser depth limit')):
            self.assertEqual(other.check(grant), 'unavailable')
            with self.assertRaises(ConsentRequired):
                self.grant(other)
        ledger.write_bytes(original)
        self.assertEqual(other.check(grant), 'revoked')

    def test_duplicate_private_policy_keys_rejected(self):
        original = self.path.read_text()
        self.path.write_text(original[:-1] + ', "identity_required": true}')
        with self.assertRaises(ValueError):
            OperatorVoicePermissions(self.path)
        self.path.write_text(original)
        self.assertTrue(OperatorVoicePermissions(self.path).verify(self.grant()))

    def test_replaced_lock_cannot_split_authorities(self):
        import fcntl
        grant = self.grant()
        lock = self.root / 'revocations.json.lock'
        with lock.open('a+') as held:
            fcntl.flock(held, fcntl.LOCK_EX)
            lock.rename(self.root / 'original.lock')
            lock.touch(mode=0o600)
            self.assertEqual(self.policy.check(grant), 'unavailable')
            with self.assertRaises(ConsentRequired):
                self.grant()

    def test_lock_replacement_during_acquisition_fails_closed(self):
        import fcntl
        grant = self.grant()
        lock = self.root / 'revocations.json.lock'
        actual_flock = fcntl.flock

        def replace_after_acquire(stream, operation):
            actual_flock(stream, operation)
            lock.rename(self.root / 'original.lock')
            lock.touch(mode=0o600)

        with mock.patch.object(fcntl, 'flock', side_effect=replace_after_acquire):
            self.assertEqual(self.policy.check(grant), 'unavailable')

    def test_directory_privacy_changed_during_lock_acquisition(self):
        import fcntl
        grant = self.grant()
        actual_flock = fcntl.flock

        def expose_after_acquire(stream, operation):
            actual_flock(stream, operation)
            self.root.chmod(0o755)

        try:
            with mock.patch.object(fcntl, 'flock', side_effect=expose_after_acquire):
                self.assertEqual(self.policy.check(grant), 'unavailable')
        finally:
            self.root.chmod(0o700)
        self.assertEqual(self.policy.check(grant), 'authorized')

    def test_authorization_rechecks_lock_and_directory_after_ledger_read(self):
        grant = self.grant()
        lock = self.root / 'revocations.json.lock'
        original = self.root / 'original.lock'
        read = self.policy._read_ledger
        for change in ('lock', 'directory'):
            with self.subTest(change=change):
                def mutate_after_read():
                    result = read()
                    if change == 'lock':
                        lock.rename(original)
                        lock.touch(mode=0o600)
                    else:
                        self.root.chmod(0o755)
                    return result
                try:
                    with mock.patch.object(self.policy, '_read_ledger',
                                           side_effect=mutate_after_read):
                        self.assertEqual(self.policy.check(grant), 'unavailable')
                finally:
                    if original.exists():
                        lock.unlink()
                        original.rename(lock)
                    self.root.chmod(0o700)
                self.assertEqual(self.policy.check(grant), 'authorized')

    def test_withdrawal_does_not_publish_after_lock_replacement(self):
        grant = self.grant()
        ledger = self.root / 'revocations.json'
        self.policy.revoke('other', 'incoming')
        saved = ledger.read_bytes()
        lock = self.root / 'revocations.json.lock'
        preserved = self.root / 'original.lock'
        fsync = os.fsync
        replaced = False

        def replace_lock_during_write(fd):
            nonlocal replaced
            fsync(fd)
            if not replaced:
                replaced = True
                lock.rename(preserved)
                lock.touch(mode=0o600)

        try:
            with mock.patch.object(os, 'fsync', side_effect=replace_lock_during_write):
                with self.assertRaises(ValueError):
                    self.policy.revoke('operator', 'outgoing')
            self.assertEqual(ledger.read_bytes(), saved)
            self.assertFalse(list(self.root.glob('.voice-revoke-*')))
            self.assertEqual(self.policy.check(grant), 'revoked')
        finally:
            if preserved.exists():
                lock.unlink()
                preserved.rename(lock)
        self.policy.revoke('operator', 'outgoing')
        self.assertEqual(OperatorVoicePermissions(self.path).check(grant), 'revoked')

    def test_withdrawal_refuses_changed_temporary_record(self):
        grant = self.grant()
        self.policy.revoke('other', 'incoming')
        ledger = self.root / 'revocations.json'
        saved = ledger.read_bytes()
        fsync = os.fsync
        for change in ('replace', 'rewrite'):
            with self.subTest(change=change):
                def mutate(fd):
                    fsync(fd)
                    temporary = next(self.root.glob('.voice-revoke-*'), None)
                    if temporary is None:
                        return
                    if change == 'replace':
                        temporary.unlink()
                    temporary.write_bytes(saved)
                    temporary.chmod(0o600)
                with mock.patch.object(os, 'fsync', side_effect=mutate):
                    with self.assertRaises(ValueError):
                        self.policy.revoke('operator', 'outgoing')
                self.assertEqual(ledger.read_bytes(), saved)
                self.assertEqual(self.policy.check(grant), 'revoked')
        self.policy.revoke('operator', 'outgoing')
        self.assertEqual(OperatorVoicePermissions(self.path).check(grant), 'revoked')

    def test_same_tick_temporary_rewrite_does_not_publish(self):
        grant = self.grant()
        self.policy.revoke('other', 'incoming')
        ledger = self.root / 'revocations.json'
        saved = ledger.read_bytes()
        fsync, fstat, lstat = os.fsync, os.fstat, os.lstat
        sealed = []

        def mutate(fd):
            fsync(fd)
            info = fstat(fd)
            temporary = next(self.root.glob('.voice-revoke-*'), None)
            if temporary is None or not stat.S_ISREG(info.st_mode):
                return
            sealed.append(info)
            data = temporary.read_bytes()
            key = self.policy._key('operator', 'outgoing').encode()
            changed = data.replace(key, (b'0' if key[:1] != b'0' else b'1') + key[1:], 1)
            self.assertNotEqual(data, changed)
            self.assertEqual(len(data), len(changed))
            temporary.write_bytes(changed)

        def same_tick(info):
            if sealed and (info.st_dev, info.st_ino) == (sealed[0].st_dev, sealed[0].st_ino):
                return sealed[0]
            return info

        with mock.patch.object(os, 'fsync', side_effect=mutate), \
                mock.patch.object(os, 'fstat', side_effect=lambda fd: same_tick(fstat(fd))), \
                mock.patch.object(os, 'lstat', side_effect=lambda *a, **kw: same_tick(lstat(*a, **kw))):
            with self.assertRaises(ValueError):
                self.policy.revoke('operator', 'outgoing')
        self.assertEqual(len(sealed), 1)
        self.assertEqual(ledger.read_bytes(), saved)
        self.assertEqual(self.policy.check(grant), 'revoked')

    def test_withdrawal_refuses_temporary_rewrite_during_lock_validation(self):
        grant = self.grant()
        self.policy.revoke('other', 'incoming')
        ledger = self.root / 'revocations.json'
        saved = ledger.read_bytes()
        lstat, fstat, path_lstat = os.lstat, os.fstat, Path.lstat
        sealed = []
        lock = self.root / 'revocations.json.lock'

        def same_tick(info):
            if sealed and (info.st_dev, info.st_ino) == (sealed[0].st_dev, sealed[0].st_ino):
                return sealed[0]
            return info

        def mutate(path, *args, **kwargs):
            info = path_lstat(path, *args, **kwargs)
            if Path(path) == lock and not sealed:
                temporary = next(self.root.glob('.voice-revoke-*'), None)
                if temporary is not None:
                    data = temporary.read_bytes()
                    key = self.policy._key('operator', 'outgoing').encode()
                    changed = data.replace(key, (b'0' if key[:1] != b'0' else b'1') + key[1:], 1)
                    self.assertNotEqual(data, changed)
                    sealed.append(lstat(temporary))
                    temporary.write_bytes(changed)
            return same_tick(info)

        with mock.patch.object(Path, 'lstat', mutate), \
                mock.patch.object(os, 'lstat', side_effect=lambda *a, **kw: same_tick(lstat(*a, **kw))), \
                mock.patch.object(os, 'fstat', side_effect=lambda fd: same_tick(fstat(fd))):
            with self.assertRaises(ValueError):
                self.policy.revoke('operator', 'outgoing')
        self.assertEqual(len(sealed), 1)
        self.assertEqual(ledger.read_bytes(), saved)
        self.assertEqual(self.policy.check(grant), 'revoked')

    def test_withdrawal_refuses_ledger_rollback_during_directory_sync(self):
        grant = self.grant()
        self.policy.revoke('other', 'incoming')
        ledger = self.root / 'revocations.json'
        saved = ledger.read_bytes()
        fsync = os.fsync

        def rollback(fd):
            fsync(fd)
            if stat.S_ISDIR(os.fstat(fd).st_mode):
                ledger.write_bytes(saved)

        with mock.patch.object(os, 'fsync', side_effect=rollback):
            with self.assertRaises(ValueError):
                self.policy.revoke('operator', 'outgoing')
        self.assertEqual(self.policy.check(grant), 'revoked')
        self.policy.revoke('operator', 'outgoing')
        self.assertEqual(OperatorVoicePermissions(self.path).check(grant), 'revoked')

    def test_idempotent_withdrawal_retries_failed_directory_sync(self):
        grant = self.grant()
        fsync = os.fsync
        calls = []
        def fail_directory(fd):
            if stat.S_ISDIR(os.fstat(fd).st_mode):
                calls.append(True)
                raise OSError('synthetic directory sync failure')
            fsync(fd)

        with mock.patch.object(os, 'fsync', side_effect=fail_directory):
            for _ in range(2):
                with self.assertRaisesRegex(OSError, 'directory sync failure'):
                    self.policy.revoke('operator', 'outgoing')
                self.assertEqual(self.policy.check(grant), 'revoked')
        self.assertEqual(calls, [True, True])
        self.policy.revoke('operator', 'outgoing')
        self.assertEqual(OperatorVoicePermissions(self.path).check(grant), 'revoked')

    def test_withdrawal_refuses_wrong_directory_sync_descriptor(self):
        grant = self.grant()
        unrelated = self.root / 'unrelated'
        unrelated.mkdir(mode=0o700)
        actual_open = os.open
        def redirect_open(path, flags, *args, **kwargs):
            if Path(path) == self.root and flags & os.O_DIRECTORY:
                return actual_open(unrelated, flags, *args, **kwargs)
            return actual_open(path, flags, *args, **kwargs)
        with mock.patch.object(os, 'open', side_effect=redirect_open):
            with self.assertRaisesRegex(ValueError, 'directory'):
                self.policy.revoke('operator', 'outgoing')
        self.assertEqual(self.policy.check(grant), 'revoked')
        self.policy.revoke('operator', 'outgoing')
        self.assertEqual(OperatorVoicePermissions(self.path).check(grant), 'revoked')

    def test_pending_withdrawal_during_ledger_read_fences_current_check(self):
        grant = self.grant()
        other = self.grant(speaker='other', direction='incoming')
        read = self.policy._read_ledger

        def withdraw_after_read():
            values = read()
            self.policy.deny('operator', 'outgoing')
            return values

        with mock.patch.object(self.policy, '_read_ledger',
                               side_effect=withdraw_after_read):
            self.assertEqual(self.policy.check(grant), 'revoked')
        self.assertEqual(self.policy.check(other), 'authorized')
        self.assertFalse((self.root / 'revocations.json').exists())

    def test_pending_withdrawal_during_failed_ledger_read_is_revoked(self):
        grant = self.grant()
        other = self.grant(speaker='other', direction='incoming')
        for error in (ValueError('invalid ledger'), OSError('storage unavailable')):
            with self.subTest(error=error), mock.patch.object(
                    self.policy, '_ledger', side_effect=error):
                self.assertEqual(self.policy.check(other), 'unavailable')
        def withdraw_then_fail():
            self.policy.deny('operator', 'outgoing')
            raise OSError('storage unavailable')
        with mock.patch.object(self.policy, '_read_ledger',
                               side_effect=withdraw_then_fail):
            self.assertEqual(self.policy.check(grant), 'revoked')
        self.assertEqual(self.policy.check(other), 'authorized')

    def test_contended_ledger_has_deadline_without_fabricating_human_withdrawal(self):
        import fcntl
        grant = self.grant()
        lock_path = self.root / 'revocations.json.lock'
        with lock_path.open('a+') as held:
            fcntl.flock(held, fcntl.LOCK_EX)
            began = time.monotonic()
            self.assertEqual(self.policy.check(grant), 'unavailable')
            elapsed = time.monotonic() - began
            self.assertGreaterEqual(elapsed, .10)
            self.assertLess(elapsed, .60)
        self.assertEqual(self.policy.check(grant), 'authorized')


if __name__ == '__main__':
    unittest.main()
