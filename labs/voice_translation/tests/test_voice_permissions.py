"""Private authority integrity and durable withdrawal, with synthetic records."""
import json
from pathlib import Path
import tempfile
import time
import unittest
from unittest import mock

from labs.voice_translation.voice_permissions import OperatorVoicePermissions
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

    def test_hardlinked_ledger_and_lock_fail_closed(self):
        import os
        grant = self.grant()
        ledger = self.root / 'revocations.json'
        self.policy.revoke('other', 'incoming')
        lock = self.root / 'revocations.json.lock'
        original = ledger.read_bytes()
        for target in (ledger, lock):
            with self.subTest(target=target.name):
                alias = self.root / 'alias'
                os.link(target, alias)
                try:
                    self.assertEqual(self.policy.check(grant), 'unavailable')
                    with self.assertRaises((ValueError, OSError)):
                        OperatorVoicePermissions(self.path)
                    self.assertEqual(ledger.read_bytes(), original)
                finally:
                    alias.unlink()
                self.assertEqual(self.policy.check(grant), 'authorized')
        restarted = OperatorVoicePermissions(self.path)
        with self.assertRaises(ConsentRequired):
            self.grant(restarted, speaker='other', direction='incoming')

    def test_private_read_rechecks_opened_file_metadata(self):
        from labs.voice_translation.voice_permissions import _private_file
        path = self.root / 'bounded-read.json'
        path.write_bytes(b'{}')
        path.chmod(0o600)
        original_stat = Path.stat
        stale = path.stat()
        # Model pathname metadata sampled just before an external update.
        def sampled_stat(candidate, *args, **kwargs):
            if candidate == path and kwargs.get('follow_symlinks', True):
                return stale
            return original_stat(candidate, *args, **kwargs)
        for data, mode in ((b'x' * 17, 0o600), (b'{}', 0o644)):
            with self.subTest(mode=mode, size=len(data)):
                path.write_bytes(data)
                path.chmod(mode)
                with mock.patch.object(Path, 'stat', sampled_stat):
                    with self.assertRaises(ValueError):
                        _private_file(path, 16)
        path.write_bytes(b'{}')
        path.chmod(0o600)
        self.assertEqual(_private_file(path, 16), b'{}')

    def test_private_file_rejects_mode_change_during_ancestor_checks(self):
        from labs.voice_translation.voice_permissions import _private_file
        parent = self.root / 'private-file-parent'
        parent.mkdir(mode=0o700)
        path = parent / 'authority.json'
        path.write_bytes(b'{}')
        path.chmod(0o600)
        original = Path.lstat
        changed = False

        def expose_during_ancestor_sample(candidate, *args, **kwargs):
            nonlocal changed
            result = original(candidate, *args, **kwargs)
            if candidate == parent and not changed:
                path.chmod(0o644)
                changed = True
            return result

        try:
            with mock.patch.object(Path, 'lstat', expose_during_ancestor_sample):
                with self.assertRaises(ValueError):
                    _private_file(path)
            self.assertTrue(changed)
        finally:
            path.chmod(0o600)
        self.assertEqual(_private_file(path), b'{}')

    def test_private_directory_rejects_mode_change_during_ancestor_checks(self):
        from labs.voice_translation.voice_permissions import _private_directory_identity
        parent = self.root / 'private-parent'
        parent.mkdir(mode=0o700)
        directory = parent / 'authority'
        directory.mkdir(mode=0o700)
        original = Path.lstat
        changed = False

        def expose_after_directory_sample(candidate, *args, **kwargs):
            nonlocal changed
            result = original(candidate, *args, **kwargs)
            if candidate == parent and not changed:
                directory.chmod(0o755)
                changed = True
            return result

        try:
            with mock.patch.object(Path, 'lstat', expose_after_directory_sample):
                with self.assertRaises(ValueError):
                    _private_directory_identity(directory)
            self.assertTrue(changed)
        finally:
            directory.chmod(0o700)
        self.assertEqual(_private_directory_identity(directory),
                         (directory.stat().st_dev, directory.stat().st_ino))

    def test_private_file_rejects_ancestor_redirect_after_final_resolution(self):
        from labs.voice_translation.voice_permissions import _private_file
        parent = self.root / 'permission-parent'
        parent.mkdir(mode=0o700)
        path = parent / 'permission.json'
        path.write_bytes(b'{}')
        path.chmod(0o600)
        saved = parent.with_name('permission-saved')
        resolve = Path.resolve
        samples = 0

        def redirect_after_resolution(candidate, *args, **kwargs):
            nonlocal samples
            result = resolve(candidate, *args, **kwargs)
            if candidate == path:
                samples += 1
                if samples == 2:
                    parent.rename(saved)
                    parent.symlink_to(saved, target_is_directory=True)
            return result

        try:
            with mock.patch.object(Path, 'resolve', redirect_after_resolution):
                with self.assertRaises(ValueError):
                    _private_file(path)
            self.assertEqual(samples, 2)
        finally:
            if saved.exists():
                parent.unlink()
                saved.rename(parent)
        self.assertEqual(_private_file(path), b'{}')

    def test_ledger_replaced_during_private_read_refuses_stale_snapshot(self):
        import os
        grant = self.grant()
        ledger = self.root / 'revocations.json'
        ledger.write_text(json.dumps({'schema': 'emergmesh.voice_revocations.v1', 'revoked': []}))
        ledger.chmod(0o600)
        replacement = self.root / 'new-ledger.json'
        replacement.write_text(json.dumps({'schema': 'emergmesh.voice_revocations.v1',
                                           'revoked': [self.policy._key('operator', 'outgoing')]}))
        replacement.chmod(0o600)
        old = ledger.stat()
        fstat = os.fstat
        swapped = False

        def swap_after_open(fd):
            nonlocal swapped
            meta = fstat(fd)
            if not swapped and (meta.st_dev, meta.st_ino) == (old.st_dev, old.st_ino):
                os.replace(replacement, ledger)
                swapped = True
            return meta

        with mock.patch('os.fstat', side_effect=swap_after_open):
            self.assertEqual(self.policy.check(grant), 'unavailable')
        self.assertTrue(swapped)
        self.assertEqual(self.policy.check(grant), 'revoked')
        self.assertTrue(self.policy.verify(self.grant(speaker='other', direction='incoming')))

    def test_ledger_replaced_during_final_path_resolution_refuses_old_grant(self):
        import os
        grant = self.grant()
        ledger = self.root / 'revocations.json'
        ledger.write_text(json.dumps({'schema': 'emergmesh.voice_revocations.v1', 'revoked': []}))
        ledger.chmod(0o600)
        replacement = self.root / 'replacement.json'
        replacement.write_text(json.dumps({'schema': 'emergmesh.voice_revocations.v1',
                                           'revoked': [self.policy._key('operator', 'outgoing')]}))
        replacement.chmod(0o600)
        resolve = Path.resolve
        samples = 0

        def replace_on_final_resolution(path, *args, **kwargs):
            nonlocal samples
            result = resolve(path, *args, **kwargs)
            if path == ledger:
                samples += 1
                if samples == 2:
                    os.replace(replacement, ledger)
            return result

        with mock.patch.object(Path, 'resolve', replace_on_final_resolution):
            self.assertEqual(self.policy.check(grant), 'unavailable')
        self.assertGreaterEqual(samples, 2)
        self.assertEqual(self.policy.check(grant), 'revoked')
        self.assertEqual(OperatorVoicePermissions(self.path).check(grant), 'revoked')
        self.assertTrue(self.policy.verify(self.grant(speaker='other', direction='incoming')))

    def test_requested_grant_lifetime_validated_before_clamping(self):
        binding = VoiceBinding('session-a', 'operator', 'outgoing', 1)
        def make(value):
            return self.policy.make_grant(binding, 'nonce', 0, 48000, 2,
                                          lifetime_seconds=value)
        for invalid in (True, False, '30', [], {}, float('nan'), float('inf'),
                        -float('inf'), 0, .5, -1):
            with self.subTest(value=invalid), self.assertRaises(ValueError):
                make(invalid)
        self.assertEqual(make(None).lifetime_seconds, self.policy.grant_seconds)
        self.assertEqual(make(1).lifetime_seconds, 1)
        self.assertEqual(make(1.5).lifetime_seconds, 1.5)
        self.assertEqual(make(self.policy.grant_seconds + 1).lifetime_seconds,
                         self.policy.grant_seconds)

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

    def test_modified_evidence_or_public_permissions_file_is_rejected(self):
        evidence = Path(self.value['speakers']['operator']['evidence_path'])
        evidence.write_bytes(evidence.read_bytes() + b' ')
        with self.assertRaisesRegex(ValueError, 'integrity'):
            OperatorVoicePermissions(self.path)
        evidence.write_bytes(evidence.read_bytes()[:-1])
        self.path.chmod(0o644)
        with self.assertRaisesRegex(ValueError, 'private'):
            OperatorVoicePermissions(self.path)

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

    def test_observed_durable_revocation_cannot_be_rolled_back(self):
        grant = self.grant()
        other_grant = self.grant(speaker='other', direction='incoming')
        writer = OperatorVoicePermissions(self.path)
        writer.revoke('operator', 'outgoing')
        ledger = self.root / 'revocations.json'
        saved = ledger.read_bytes()
        self.assertEqual(self.policy.check(grant), 'revoked')
        for missing in (True, False):
            with self.subTest(missing=missing):
                if missing:
                    ledger.unlink()
                else:
                    ledger.write_text(json.dumps({'schema': 'emergmesh.voice_revocations.v1',
                                                  'revoked': []}))
                    ledger.chmod(0o600)
                self.assertEqual(self.policy.check(grant), 'revoked')
                self.assertEqual(self.policy.check(other_grant), 'unavailable')
                with self.assertRaises(ValueError):
                    writer.revoke('other', 'incoming')
                ledger.write_bytes(saved)
                ledger.chmod(0o600)
                self.assertEqual(self.policy.check(grant), 'revoked')
                # Failed persistence must leave the durable ledger untouched.
                self.assertEqual(ledger.read_bytes(), saved)

    def test_divergent_ledger_cannot_forget_newly_observed_withdrawal(self):
        first = self.grant()
        second = self.grant(speaker='other', direction='incoming')
        writer = OperatorVoicePermissions(self.path)
        writer.revoke('operator', 'outgoing')
        self.assertEqual(self.policy.check(first), 'revoked')
        ledger = self.root / 'revocations.json'
        original = ledger.read_bytes()
        # A valid but divergent snapshot loses the first withdrawal and
        # contains a new one. It cannot authorize either grant.
        ledger.write_text(json.dumps({'schema': 'emergmesh.voice_revocations.v1',
                                      'revoked': [self.policy._key('other', 'incoming')]}))
        self.assertEqual(self.policy.check(second), 'revoked')
        # Restoring only the original snapshot must not resurrect the
        # second grant that this process has already seen withdrawn.
        ledger.write_bytes(original)
        self.assertEqual(self.policy.check(first), 'revoked')
        self.assertEqual(self.policy.check(second), 'revoked')

    def test_observed_external_withdrawal_survives_storage_failure(self):
        grant = self.grant()
        other = self.grant(speaker='other', direction='incoming')
        writer = OperatorVoicePermissions(self.path)
        writer.revoke('operator', 'outgoing')
        self.assertEqual(self.policy.check(grant), 'revoked')
        # The reader has independently observed the durable withdrawal,
        # but has never issued a local deny for this speaker.
        with mock.patch.object(self.policy, '_read_ledger', side_effect=OSError('synthetic disk failure')):
            self.assertEqual(self.policy.check(grant), 'revoked')
            self.assertEqual(self.policy.check(other), 'unavailable')
        self.assertEqual(self.policy.check(other), 'authorized')

    def test_concurrent_observation_fences_older_successful_snapshot(self):
        grant = self.grant()
        other = self.grant(speaker='other', direction='incoming')
        writer = OperatorVoicePermissions(self.path)
        ledger = self.policy._ledger

        def interleaved_read(**kwargs):
            snapshot = ledger(**kwargs)
            writer.revoke('operator', 'outgoing')
            # A concurrent check on this authority has read the newer ledger.
            self.assertIn(self.policy._key('operator', 'outgoing'),
                          ledger(read_only=True))
            return snapshot

        with mock.patch.object(self.policy, '_ledger', side_effect=interleaved_read):
            self.assertEqual(self.policy.check(grant), 'revoked')
        self.assertEqual(self.policy.check(grant), 'revoked')
        self.assertEqual(self.policy.check(other), 'authorized')
        self.assertEqual(OperatorVoicePermissions(self.path).check(grant), 'revoked')

    def test_in_process_deny_during_ledger_read_fences_current_check(self):
        grant = self.grant()
        other = self.grant(speaker='other', direction='incoming')
        read = self.policy._read_ledger

        def read_then_deny():
            values = read()
            self.policy.deny('operator', 'outgoing')
            return values

        with mock.patch.object(self.policy, '_read_ledger', side_effect=read_then_deny):
            self.assertEqual(self.policy.check(grant), 'revoked')
        self.assertEqual(self.policy.check(grant), 'revoked')
        self.assertEqual(self.policy.check(other), 'authorized')

    def test_local_withdrawal_during_failed_ledger_read_is_not_hidden(self):
        grant = self.grant()
        other = self.grant(speaker='other', direction='incoming')

        def deny_then_fail():
            self.policy.deny('operator', 'outgoing')
            raise OSError('synthetic disk failure')

        with mock.patch.object(self.policy, '_read_ledger', side_effect=deny_then_fail):
            self.assertEqual(self.policy.check(grant), 'revoked')
            self.assertEqual(self.policy.check(other), 'unavailable')
        self.assertEqual(self.policy.check(grant), 'revoked')
        self.assertEqual(self.policy.check(other), 'authorized')

    def test_idempotent_revoke_retries_directory_sync_after_failed_publish(self):
        import os
        import stat
        grant = self.grant()
        other = self.grant(speaker='other', direction='incoming')
        original_fsync = os.fsync
        failures = []

        def fail_directory(fd):
            if stat.S_ISDIR(os.fstat(fd).st_mode):
                failures.append(fd)
                raise OSError('simulated directory sync failure')
            return original_fsync(fd)

        with mock.patch('os.fsync', side_effect=fail_directory):
            for _ in range(2):
                with self.assertRaises(OSError):
                    self.policy.revoke('operator', 'outgoing')
                self.assertEqual(self.policy.check(grant), 'revoked')
                self.assertTrue(self.policy.verify(other))
        self.assertEqual(len(failures), 2)
        self.policy.revoke('operator', 'outgoing')
        restarted = OperatorVoicePermissions(self.path)
        self.assertEqual(restarted.check(grant), 'revoked')
        self.assertTrue(restarted.verify(other))

    @unittest.skipUnless(hasattr(__import__('os'), 'O_NOFOLLOW'), 'requires no-follow open')
    def test_publish_does_not_replace_ledger_in_substituted_directory(self):
        import os
        directory = self.root / 'ledger-private'
        directory.mkdir(mode=0o700)
        self.value['revocations_path'] = str(directory / 'revocations.json')
        self.path.write_text(json.dumps(self.value))
        policy = OperatorVoicePermissions(self.path)
        policy.revoke('other', 'incoming')
        grant = self.grant(policy)
        other = self.grant(speaker='other', direction='incoming')
        ledger = policy.revocations_path
        original = ledger.read_bytes()
        saved = directory.with_name('ledger-saved')
        real_replace = os.replace
        swapped = False

        def swap_at_publish(source, destination, *args, **kwargs):
            nonlocal swapped
            if Path(destination).name == ledger.name and not swapped:
                directory.rename(saved)
                directory.mkdir(mode=0o700)
                ledger.write_bytes(original)
                ledger.chmod(0o600)
                candidate = saved / Path(source).name
                alternate = directory / candidate.name
                alternate.write_bytes(candidate.read_bytes())
                alternate.chmod(0o600)
                swapped = True
            return real_replace(source, destination, *args, **kwargs)

        try:
            with mock.patch('os.replace', side_effect=swap_at_publish):
                with self.assertRaisesRegex(ValueError, 'directory'):
                    policy.revoke('operator', 'outgoing')
            self.assertTrue(swapped)
            self.assertEqual(ledger.read_bytes(), original)
            self.assertEqual(policy.check(grant), 'revoked')
        finally:
            if swapped:
                for entry in directory.iterdir():
                    entry.unlink()
                directory.rmdir()
                saved.rename(directory)
        policy.revoke('operator', 'outgoing')
        restarted = OperatorVoicePermissions(self.path)
        self.assertEqual(restarted.check(grant), 'revoked')
        self.assertEqual(restarted.check(other), 'revoked')

    def test_lock_open_does_not_create_file_in_substituted_directory(self):
        import os
        directory = self.root / 'ledger-private'
        directory.mkdir(mode=0o700)
        self.value['revocations_path'] = str(directory / 'revocations.json')
        self.path.write_text(json.dumps(self.value))
        policy = OperatorVoicePermissions(self.path)
        grant = self.grant(policy)
        saved = directory.with_name('ledger-saved')
        alternate = directory.with_name('ledger-alternate')
        alternate.mkdir(mode=0o700)
        real_open = os.open
        attempts = []

        def substitute(path, flags, *args, **kwargs):
            if Path(path).name == 'revocations.json.lock' and flags & os.O_CREAT:
                attempts.append(True)
                directory.rename(saved)
                alternate.rename(directory)
                try:
                    return real_open(path, flags, *args, **kwargs)
                finally:
                    directory.rename(alternate)
                    saved.rename(directory)
            return real_open(path, flags, *args, **kwargs)

        with mock.patch('os.open', side_effect=substitute):
            self.assertEqual(policy.check(grant), 'authorized')
        self.assertEqual(attempts, [True])
        self.assertEqual(list(alternate.iterdir()), [])
        policy.revoke('operator', 'outgoing')
        self.assertEqual(OperatorVoicePermissions(self.path).check(grant), 'revoked')

    def test_directory_sync_refuses_transient_final_symlink(self):
        import os
        grant = self.grant()
        other = self.grant(speaker='other', direction='incoming')
        original_open = os.open
        saved = self.root.with_name(self.root.name + '-saved')
        attempted = []

        def redirect_at_open(path, flags, *args, **kwargs):
            if Path(path) == self.root and flags & os.O_DIRECTORY:
                attempted.append(True)
                self.root.rename(saved)
                self.root.symlink_to(saved, target_is_directory=True)
                try:
                    return original_open(path, flags, *args, **kwargs)
                finally:
                    self.root.unlink()
                    saved.rename(self.root)
            return original_open(path, flags, *args, **kwargs)

        with mock.patch('os.open', side_effect=redirect_at_open):
            with self.assertRaises(OSError):
                self.policy.revoke('operator', 'outgoing')
        self.assertEqual(attempted, [True])
        self.assertEqual(self.policy.check(grant), 'revoked')
        self.assertTrue(self.policy.verify(other))
        self.policy.revoke('operator', 'outgoing')
        restarted = OperatorVoicePermissions(self.path)
        self.assertEqual(restarted.check(grant), 'revoked')
        self.assertTrue(restarted.verify(other))

    def test_directory_sync_refuses_opened_directory_exposure(self):
        import os
        import stat
        grant = self.grant()
        other = self.grant(speaker='other', direction='incoming')
        real_fstat = os.fstat
        exposed = []

        def sample_exposed_directory(fd):
            metadata = real_fstat(fd)
            if stat.S_ISDIR(metadata.st_mode):
                self.root.chmod(0o755)
                try:
                    metadata = real_fstat(fd)
                    exposed.append(stat.S_IMODE(metadata.st_mode))
                finally:
                    self.root.chmod(0o700)
            return metadata

        with mock.patch('os.fstat', side_effect=sample_exposed_directory):
            with self.assertRaisesRegex(ValueError, 'directory'):
                self.policy.revoke('operator', 'outgoing')
        self.assertEqual(exposed, [0o755])
        self.assertEqual(self.policy.check(grant), 'revoked')
        self.assertTrue(self.policy.verify(other))
        self.policy.revoke('operator', 'outgoing')
        restarted = OperatorVoicePermissions(self.path)
        self.assertEqual(restarted.check(grant), 'revoked')
        self.assertTrue(restarted.verify(other))

    def test_revoke_refuses_ledger_replaced_during_directory_sync(self):
        import os
        import stat
        grant = self.grant()
        other = self.grant(speaker='other', direction='incoming')
        ledger = self.root / 'revocations.json'
        replacement = self.root / 'old-ledger.json'
        replacement.write_text(json.dumps({'schema': 'emergmesh.voice_revocations.v1',
                                           'revoked': []}))
        replacement.chmod(0o600)
        real_fsync = os.fsync

        def replace_after_sync(fd):
            real_fsync(fd)
            if stat.S_ISDIR(os.fstat(fd).st_mode):
                os.replace(replacement, ledger)

        with mock.patch('os.fsync', side_effect=replace_after_sync):
            with self.assertRaisesRegex(ValueError, 'ledger changed'):
                self.policy.revoke('operator', 'outgoing')
        self.assertEqual(self.policy.check(grant), 'revoked')
        self.policy.revoke('operator', 'outgoing')
        restarted = OperatorVoicePermissions(self.path)
        self.assertEqual(restarted.check(grant), 'revoked')
        self.assertTrue(restarted.verify(other))

    def test_revoke_does_not_overwrite_ledger_changed_during_candidate_sync(self):
        import os
        import stat
        grant = self.grant()
        other = self.grant(speaker='other', direction='incoming')
        ledger = self.root / 'revocations.json'
        replacement = self.root / 'new-ledger.json'
        replacement.write_text(json.dumps({'schema': 'emergmesh.voice_revocations.v1',
                                           'revoked': [self.policy._key('other', 'incoming')]}))
        replacement.chmod(0o600)
        real_fsync = os.fsync
        changed = False

        def replace_during_candidate_sync(fd):
            nonlocal changed
            real_fsync(fd)
            if not changed and stat.S_ISREG(os.fstat(fd).st_mode):
                changed = True
                os.replace(replacement, ledger)

        with mock.patch('os.fsync', side_effect=replace_during_candidate_sync):
            with self.assertRaisesRegex(ValueError, 'ledger changed'):
                self.policy.revoke('operator', 'outgoing')
        self.assertTrue(changed)
        self.assertEqual(self.policy.check(grant), 'revoked')
        self.assertEqual(OperatorVoicePermissions(self.path).check(other), 'revoked')
        self.policy.revoke('operator', 'outgoing')
        restarted = OperatorVoicePermissions(self.path)
        self.assertEqual(restarted.check(grant), 'revoked')
        self.assertEqual(restarted.check(other), 'revoked')

    def test_candidate_corruption_does_not_replace_durable_withdrawal(self):
        import os
        import stat
        grant = self.grant()
        other = self.grant(speaker='other', direction='incoming')
        self.policy.revoke('other', 'incoming')
        ledger = self.policy.revocations_path
        previous = ledger.read_bytes()
        real_fsync = os.fsync
        modified = []

        def corrupt_candidate(fd):
            real_fsync(fd)
            if not modified and stat.S_ISREG(os.fstat(fd).st_mode):
                candidate, = self.root.glob('.voice-revoke-*')
                candidate.write_text(json.dumps({
                    'schema': 'emergmesh.voice_revocations.v1', 'revoked': []}))
                modified.append(True)

        with mock.patch('os.fsync', side_effect=corrupt_candidate):
            with self.assertRaises(ValueError):
                self.policy.revoke('operator', 'outgoing')
        self.assertEqual(modified, [True])
        self.assertEqual(ledger.read_bytes(), previous)
        self.assertEqual(self.policy.check(grant), 'revoked')
        self.assertEqual(OperatorVoicePermissions(self.path).check(other), 'revoked')
        self.policy.revoke('operator', 'outgoing')
        restarted = OperatorVoicePermissions(self.path)
        self.assertEqual(restarted.check(grant), 'revoked')
        self.assertEqual(restarted.check(other), 'revoked')

    def test_lock_change_during_candidate_validation_refuses_publish(self):
        from labs.voice_translation.voice_permissions import _private_file
        grant = self.grant()
        other = self.grant(speaker='other', direction='incoming')
        ledger = self.policy.revocations_path
        lock = ledger.with_name(ledger.name + '.lock')
        saved = lock.with_suffix('.saved')
        changed = False
        writer = OperatorVoicePermissions(self.path)

        def read_then_replace_lock(path, *args, **kwargs):
            nonlocal changed
            raw = _private_file(path, *args, **kwargs)
            if Path(path).name.startswith('.voice-revoke-') and not changed:
                changed = True
                lock.rename(saved)
                lock.touch(mode=0o600)
                writer.revoke('other', 'incoming')
            return raw

        try:
            with mock.patch('labs.voice_translation.voice_permissions._private_file',
                            side_effect=read_then_replace_lock):
                with self.assertRaises(ValueError):
                    self.policy.revoke('operator', 'outgoing')
        finally:
            if saved.exists():
                lock.unlink()
                saved.rename(lock)
        self.assertTrue(changed)
        self.assertEqual(self.policy.check(grant), 'revoked')
        self.assertEqual(OperatorVoicePermissions(self.path).check(other), 'revoked')
        self.policy.revoke('operator', 'outgoing')
        restarted = OperatorVoicePermissions(self.path)
        self.assertEqual(restarted.check(grant), 'revoked')
        self.assertEqual(restarted.check(other), 'revoked')

    def test_ledger_change_during_candidate_validation_refuses_publish(self):
        import os
        from labs.voice_translation.voice_permissions import _private_file
        grant = self.grant()
        other = self.grant(speaker='other', direction='incoming')
        ledger = self.policy.revocations_path
        replacement = ledger.with_name('external-revocations.json')
        replacement.write_text(json.dumps({
            'schema': 'emergmesh.voice_revocations.v1',
            'revoked': [self.policy._key('other', 'incoming')]}))
        replacement.chmod(0o600)

        def read_then_publish(path, *args, **kwargs):
            raw = _private_file(path, *args, **kwargs)
            if Path(path).name.startswith('.voice-revoke-') and replacement.exists():
                os.replace(replacement, ledger)
            return raw

        with mock.patch('labs.voice_translation.voice_permissions._private_file',
                        side_effect=read_then_publish):
            with self.assertRaisesRegex(ValueError, 'ledger changed'):
                self.policy.revoke('operator', 'outgoing')
        self.assertFalse(replacement.exists())
        self.assertEqual(self.policy.check(grant), 'revoked')
        self.assertEqual(OperatorVoicePermissions(self.path).check(other), 'revoked')
        self.policy.revoke('operator', 'outgoing')
        restarted = OperatorVoicePermissions(self.path)
        self.assertEqual(restarted.check(grant), 'revoked')
        self.assertEqual(restarted.check(other), 'revoked')

    def test_candidate_change_during_final_ledger_read_refuses_publish(self):
        from labs.voice_translation.voice_permissions import _private_file
        grant = self.grant()
        other = self.grant(speaker='other', direction='incoming')
        self.policy.revoke('other', 'incoming')
        ledger = self.policy.revocations_path
        before = ledger.read_bytes()
        candidate_checked = False

        def read_then_corrupt(path, *args, **kwargs):
            nonlocal candidate_checked
            raw = _private_file(path, *args, **kwargs)
            if Path(path).name.startswith('.voice-revoke-'):
                candidate_checked = True
            elif Path(path) == ledger and candidate_checked:
                candidates = list(self.root.glob('.voice-revoke-*'))
                if candidates:
                    candidates[0].write_bytes(b'{"schema":"emergmesh.voice_revocations.v1","revoked":[]}')
            return raw

        with mock.patch('labs.voice_translation.voice_permissions._private_file',
                        side_effect=read_then_corrupt):
            with self.assertRaisesRegex(ValueError, 'candidate changed'):
                self.policy.revoke('operator', 'outgoing')
        self.assertTrue(candidate_checked)
        self.assertEqual(ledger.read_bytes(), before)
        self.assertEqual(self.policy.check(grant), 'revoked')
        self.assertEqual(OperatorVoicePermissions(self.path).check(other), 'revoked')
        self.policy.revoke('operator', 'outgoing')
        restarted = OperatorVoicePermissions(self.path)
        self.assertEqual(restarted.check(grant), 'revoked')
        self.assertEqual(restarted.check(other), 'revoked')

    def test_failed_publish_recheck_retains_new_withdrawal(self):
        import os
        import stat
        for during_directory in (False, True):
            with self.subTest(during_directory=during_directory), tempfile.TemporaryDirectory() as root:
                policy, path, _ = permission_fixture(Path(root))
                other = self.grant(policy, speaker='other', direction='incoming')
                ledger = policy.revocations_path
                replacement = ledger.with_name('replacement.json')
                replacement.write_text(json.dumps({'schema': 'emergmesh.voice_revocations.v1',
                                                   'revoked': [policy._key('other', 'incoming')]}))
                replacement.chmod(0o600)
                real_fsync = os.fsync
                def replace_at_sync(fd):
                    real_fsync(fd)
                    if stat.S_ISDIR(os.fstat(fd).st_mode) == during_directory and replacement.exists():
                        os.replace(replacement, ledger)
                with mock.patch('os.fsync', side_effect=replace_at_sync):
                    with self.assertRaisesRegex(ValueError, 'ledger changed'):
                        policy.revoke('operator', 'outgoing')
                # The competing withdrawal was read during the failed transaction.
                # An immediate rollback must not let it become authorized again.
                ledger.unlink()
                self.assertEqual(policy.check(other), 'revoked')

    def test_failed_persistence_never_reenables_in_process_permission(self):
        with mock.patch.object(self.policy, '_ledger', side_effect=OSError('synthetic disk failure')):
            with self.assertRaises(OSError):
                self.policy.revoke('operator', 'outgoing')
        with self.assertRaises(ConsentRequired):
            self.grant()

    def test_existing_authority_refuses_replaced_or_exposed_ledger_directory(self):
        directory = self.root / 'ledger-private'
        directory.mkdir(mode=0o700)
        self.value['revocations_path'] = str(directory / 'revocations.json')
        self.path.write_text(json.dumps(self.value))
        policy = OperatorVoicePermissions(self.path)
        grant = self.grant(policy)
        other_grant = self.grant(policy, speaker="other", direction="incoming")
        other = OperatorVoicePermissions(self.path)
        other.revoke('operator', 'outgoing')
        self.assertEqual(policy.check(grant), 'revoked')
        directory.chmod(0o755)
        with self.subTest(change='permissions'):
            self.assertEqual(policy.check(grant), 'revoked')
            self.assertEqual(policy.check(other_grant), 'unavailable')
        directory.chmod(0o700)
        saved = directory.with_name('ledger-saved')
        directory.rename(saved)
        try:
            directory.mkdir(mode=0o700)
            try:
                with self.subTest(change='replacement'):
                    self.assertEqual(policy.check(grant), 'revoked')
                    self.assertEqual(policy.check(other_grant), 'unavailable')
                    with self.assertRaises(ConsentRequired):
                        self.grant(policy)
                    self.assertFalse((directory / 'revocations.json').exists())
            finally:
                for entry in directory.iterdir():
                    entry.unlink()
                directory.rmdir()
            alternate = self.root / 'alternate-ledger'
            alternate.mkdir(mode=0o700)
            directory.symlink_to(alternate, target_is_directory=True)
            try:
                with self.subTest(change='redirect'):
                    self.assertEqual(policy.check(grant), 'revoked')
                    self.assertEqual(policy.check(other_grant), 'unavailable')
                    self.assertEqual(list(alternate.iterdir()), [])
            finally:
                directory.unlink()
        finally:
            saved.rename(directory)
        self.assertEqual(policy.check(grant), 'revoked')

    def test_directory_change_during_ledger_read_fails_closed(self):
        directory = self.root / 'ledger-private'
        directory.mkdir(mode=0o700)
        self.value['revocations_path'] = str(directory / 'revocations.json')
        self.path.write_text(json.dumps(self.value))
        policy = OperatorVoicePermissions(self.path)
        grant = self.grant(policy)
        OperatorVoicePermissions(self.path).revoke('operator', 'outgoing')
        saved = directory.with_name('ledger-saved')
        original = policy._read_ledger
        def replace_before_read():
            directory.rename(saved)
            directory.mkdir(mode=0o700)
            return original()
        try:
            with mock.patch.object(policy, '_read_ledger', side_effect=replace_before_read):
                self.assertEqual(policy.check(grant), 'unavailable')
        finally:
            if saved.exists():
                directory.rmdir()
                saved.rename(directory)
        self.assertEqual(policy.check(grant), 'revoked')

    def test_directory_redirect_during_final_revalidation_fails_closed(self):
        directory = self.root / 'ledger-private'
        directory.mkdir(mode=0o700)
        self.value['revocations_path'] = str(directory / 'revocations.json')
        self.path.write_text(json.dumps(self.value))
        policy = OperatorVoicePermissions(self.path)
        grant = self.grant(policy)
        saved = directory.with_name('ledger-saved')
        resolve = Path.resolve
        samples = 0

        def redirect_after_resolution(path, *args, **kwargs):
            nonlocal samples
            result = resolve(path, *args, **kwargs)
            if path == directory:
                samples += 1
                # The final lock revalidation runs after reading the ledger.
                if samples == 4:
                    directory.rename(saved)
                    directory.symlink_to(saved, target_is_directory=True)
            return result

        try:
            with mock.patch.object(Path, 'resolve', redirect_after_resolution):
                self.assertEqual(policy.check(grant), 'unavailable')
            self.assertEqual(samples, 4)
        finally:
            if saved.exists():
                directory.unlink()
                saved.rename(directory)
        self.assertEqual(policy.check(grant), 'authorized')

    def test_ancestor_redirect_during_final_directory_resolution_fails_closed(self):
        parent = self.root / 'ledger-parent'
        directory = parent / 'private'
        parent.mkdir(mode=0o700)
        directory.mkdir(mode=0o700)
        self.value['revocations_path'] = str(directory / 'revocations.json')
        self.path.write_text(json.dumps(self.value))
        policy = OperatorVoicePermissions(self.path)
        grant = self.grant(policy)
        saved = parent.with_name('ledger-parent-saved')
        resolve = Path.resolve
        samples = 0

        def redirect_after_resolution(path, *args, **kwargs):
            nonlocal samples
            result = resolve(path, *args, **kwargs)
            if path == directory:
                samples += 1
                if samples == 4:
                    parent.rename(saved)
                    parent.symlink_to(saved, target_is_directory=True)
            return result

        try:
            with mock.patch.object(Path, 'resolve', redirect_after_resolution):
                self.assertEqual(policy.check(grant), 'unavailable')
            self.assertEqual(samples, 4)
        finally:
            if saved.exists():
                parent.unlink()
                saved.rename(parent)
        self.assertEqual(policy.check(grant), 'authorized')

    def test_lock_replacement_or_exposure_after_acquisition_fails_closed(self):
        import fcntl
        grant = self.grant()
        lock = self.root / 'revocations.json.lock'
        saved = lock.with_suffix('.saved')
        real_flock = fcntl.flock
        for change in ('replacement', 'permissions'):
            with self.subTest(change=change):
                def acquire_then_change(stream, operation):
                    real_flock(stream, operation)
                    if change == 'replacement':
                        lock.rename(saved)
                        lock.touch(mode=0o600)
                    else:
                        lock.chmod(0o644)
                try:
                    with mock.patch.object(fcntl, 'flock', side_effect=acquire_then_change):
                        self.assertEqual(self.policy.check(grant), 'unavailable')
                finally:
                    if saved.exists():
                        lock.unlink()
                        saved.rename(lock)
                    lock.chmod(0o600)
                self.assertEqual(self.policy.check(grant), 'authorized')

    def test_directory_exposure_during_final_lock_stat_fails_closed(self):
        directory = self.root / 'ledger-private'
        directory.mkdir(mode=0o700)
        self.value['revocations_path'] = str(directory / 'revocations.json')
        self.path.write_text(json.dumps(self.value))
        policy = OperatorVoicePermissions(self.path)
        grant = self.grant(policy)
        lock = directory / 'revocations.json.lock'
        original = Path.lstat
        samples = 0

        def expose_after_named_lock_sample(path, *args, **kwargs):
            nonlocal samples
            result = original(path, *args, **kwargs)
            if path == lock:
                samples += 1
                if samples == 4:
                    directory.chmod(0o755)
            return result

        try:
            with mock.patch.object(Path, 'lstat', expose_after_named_lock_sample):
                self.assertEqual(policy.check(grant), 'unavailable')
            self.assertGreaterEqual(samples, 4)
        finally:
            directory.chmod(0o700)
        self.assertEqual(policy.check(grant), 'authorized')

    def test_lock_changed_during_read_rejects_stale_authorization(self):
        grant = self.grant()
        other = OperatorVoicePermissions(self.path)
        lock = self.root / 'revocations.json.lock'
        saved = lock.with_suffix('.saved')
        original = self.policy._read_ledger

        def read_then_replace():
            stale = original()
            lock.rename(saved)
            lock.touch(mode=0o600)
            other.revoke('operator', 'outgoing')
            return stale

        try:
            with mock.patch.object(self.policy, '_read_ledger', side_effect=read_then_replace):
                self.assertEqual(self.policy.check(grant), 'unavailable')
        finally:
            if saved.exists():
                lock.unlink()
                saved.rename(lock)
        self.assertEqual(self.policy.check(grant), 'revoked')

    def test_withdrawal_read_before_lock_replacement_is_not_forgotten(self):
        grant = self.grant()
        other = self.grant(speaker='other', direction='incoming')
        writer = OperatorVoicePermissions(self.path)
        writer.revoke('operator', 'outgoing')
        ledger = self.policy.revocations_path
        durable = ledger.read_bytes()
        lock = ledger.with_name(ledger.name + '.lock')
        saved = lock.with_suffix('.saved')
        read = self.policy._read_ledger

        def read_then_replace_lock():
            values = read()
            lock.rename(saved)
            lock.touch(mode=0o600)
            return values

        try:
            with mock.patch.object(self.policy, '_read_ledger', side_effect=read_then_replace_lock):
                self.assertEqual(self.policy.check(grant), 'revoked')
        finally:
            if saved.exists():
                lock.unlink()
                saved.rename(lock)
        ledger.unlink()
        self.assertEqual(self.policy.check(grant), 'revoked')
        self.assertEqual(self.policy.check(other), 'unavailable')
        ledger.write_bytes(durable)
        ledger.chmod(0o600)
        self.assertEqual(self.policy.check(other), 'authorized')
        self.assertEqual(OperatorVoicePermissions(self.path).check(grant), 'revoked')

    def test_lock_changed_during_write_does_not_overwrite_concurrent_withdrawal(self):
        import os
        other = OperatorVoicePermissions(self.path)
        grant = self.grant(speaker='other', direction='incoming')
        lock = self.root / 'revocations.json.lock'
        saved = lock.with_suffix('.saved')
        real_fsync = os.fsync
        changed = False

        def fsync_then_replace(fd):
            nonlocal changed
            real_fsync(fd)
            if not changed:
                changed = True
                lock.rename(saved)
                lock.touch(mode=0o600)
                other.revoke('other', 'incoming')

        try:
            with mock.patch.object(os, 'fsync', side_effect=fsync_then_replace):
                with self.assertRaises(ValueError):
                    self.policy.revoke('operator', 'outgoing')
        finally:
            if saved.exists():
                lock.unlink()
                saved.rename(lock)
        self.assertEqual(self.policy.check(grant), 'revoked')
        self.assertEqual(OperatorVoicePermissions(self.path).check(grant), 'revoked')
        self.policy.revoke('operator', 'outgoing')
        self.assertEqual(self.policy.check(grant), 'revoked')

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


    def test_ledger_appearing_after_absence_sample_is_not_ignored(self):
        grant = self.grant()
        other = self.grant(speaker='other', direction='incoming')
        ledger = self.policy.revocations_path
        replacement = ledger.with_name('incoming-ledger.json')
        replacement.write_text(json.dumps({'schema': 'emergmesh.voice_revocations.v1',
                                           'revoked': [self.policy._key('operator', 'outgoing')]}))
        replacement.chmod(0o600)
        real_lstat = Path.lstat
        injected = False

        def appear_after_missing(path):
            nonlocal injected
            if path == ledger and not injected:
                try:
                    return real_lstat(path)
                except FileNotFoundError:
                    injected = True
                    replacement.replace(ledger)
                    raise
            return real_lstat(path)

        with mock.patch.object(Path, 'lstat', appear_after_missing):
            self.assertEqual(self.policy.check(grant), 'revoked')
        self.assertTrue(injected)
        self.assertEqual(self.policy.check(other), 'authorized')
        self.assertEqual(OperatorVoicePermissions(self.path).check(grant), 'revoked')

    def test_dangling_ledger_redirect_fails_closed_for_existing_authority(self):
        grant = self.grant()
        other_grant = self.grant(speaker="other", direction="incoming")
        other = OperatorVoicePermissions(self.path)
        other.revoke('operator', 'outgoing')
        ledger = self.root / 'revocations.json'
        self.assertEqual(self.policy.check(grant), 'revoked')
        saved = ledger.read_bytes()
        ledger.unlink()
        ledger.symlink_to(self.root / 'missing-ledger.json')
        self.assertEqual(self.policy.check(grant), 'revoked')
        self.assertEqual(self.policy.check(other_grant), 'unavailable')
        with self.assertRaises(ConsentRequired):
            self.grant()
        with self.assertRaises(ValueError):
            self.policy.revoke('other', 'incoming')
        self.assertTrue(ledger.is_symlink())
        ledger.unlink()
        ledger.write_bytes(saved)
        ledger.chmod(0o600)
        self.assertEqual(self.policy.check(grant), 'revoked')

    def test_malformed_ledger_root_returns_unavailable_and_recovers(self):
        grant = self.grant()
        other = OperatorVoicePermissions(self.path)
        other.revoke('operator', 'outgoing')
        ledger = self.root / 'revocations.json'
        saved = ledger.read_bytes()
        for malformed in (None, True, 1, 'schema', [], [{}], ['schema', 'revoked']):
            with self.subTest(root=malformed):
                ledger.write_text(json.dumps(malformed))
                self.assertEqual(self.policy.check(grant), 'unavailable')
                with self.assertRaises(ConsentRequired):
                    self.grant()
                with self.assertRaises(ValueError):
                    self.policy.revoke('other', 'incoming')
                self.assertEqual(json.loads(ledger.read_text()), malformed)
        ledger.write_bytes(saved)
        self.assertEqual(self.policy.check(grant), 'revoked')


    def test_duplicate_ledger_keys_cannot_override_durable_withdrawal(self):
        grant = self.grant()
        other = OperatorVoicePermissions(self.path)
        other.revoke('operator', 'outgoing')
        ledger = self.root / 'revocations.json'
        saved = ledger.read_bytes()
        revoked = json.loads(saved)['revoked']
        for duplicate in ('"revoked"', r'"rev\u006fked"'):
            for first, second in ((revoked, []), ([], revoked)):
                raw = ('{"schema":"emergmesh.voice_revocations.v1","revoked":'
                       + json.dumps(first) + ',' + duplicate + ':'
                       + json.dumps(second) + '}').encode()
                with self.subTest(duplicate=duplicate, first=first):
                    ledger.write_bytes(raw)
                    self.assertEqual(self.policy.check(grant), 'unavailable')
                    with self.assertRaises(ConsentRequired):
                        self.grant()
                    with self.assertRaises(ValueError):
                        OperatorVoicePermissions(self.path)
                    with self.assertRaises(ValueError):
                        self.policy.revoke('other', 'incoming')
                    self.assertEqual(ledger.read_bytes(), raw)
        ledger.write_bytes(saved)
        self.assertEqual(self.policy.check(grant), 'revoked')

    def test_evidence_requires_explicit_no_scope_expansion(self):
        import hashlib
        evidence = Path(self.value['speakers']['operator']['evidence_path'])
        original = evidence.read_bytes()
        store = self.path.read_bytes()
        key = 'permission_for_unrelated_voices_or_future_tasks_inferred'
        try:
            for variant in (None, True, 0, "false", [], {}, "true", "missing"):
                with self.subTest(variant=variant):
                    record = json.loads(original)
                    if variant == "missing":
                        del record[key]
                    else:
                        record[key] = variant
                    raw = json.dumps(record).encode()
                    evidence.write_bytes(raw)
                    document = json.loads(store)
                    for speaker in document['speakers'].values():
                        speaker['evidence_sha256'] = hashlib.sha256(raw).hexdigest()
                    self.path.write_text(json.dumps(document))
                    with self.assertRaises(ConsentRequired):
                        OperatorVoicePermissions(self.path)
        finally:
            evidence.write_bytes(original)
            self.path.write_bytes(store)
        self.assertTrue(OperatorVoicePermissions(self.path).verify(self.grant()))

    def test_malformed_private_path_values_are_refused(self):
        original = self.path.read_bytes()
        grant = self.grant()
        try:
            for field in ('reference_root', 'revocations_path', 'evidence_path'):
                for invalid in (None, True, 1, [], {}, '', 'relative', '/bad\x00path'):
                    with self.subTest(field=field, value=invalid):
                        document = json.loads(original)
                        target = (document['speakers']['operator']
                                  if field == 'evidence_path' else document)
                        target[field] = invalid
                        self.path.write_text(json.dumps(document))
                        with self.assertRaises(ValueError):
                            OperatorVoicePermissions(self.path)
            for invalid in (None, True, 1, [], {}, '', 'relative', '/bad\x00path'):
                with self.subTest(config_path=invalid):
                    with self.assertRaises(ValueError):
                        OperatorVoicePermissions.from_config({'permission_store': invalid})
        finally:
            self.path.write_bytes(original)
        self.assertTrue(OperatorVoicePermissions.from_config(
            {'permission_store': str(self.path)}).verify(grant))

    def test_malformed_permission_records_have_controlled_refusal(self):
        import hashlib
        evidence = Path(self.value['speakers']['operator']['evidence_path'])
        original = evidence.read_bytes()
        store = self.path.read_bytes()
        try:
            for invalid in (None, True, 1, "record", [], [{}]):
                with self.subTest(store_root=invalid):
                    self.path.write_text(json.dumps(invalid))
                    with self.assertRaises(ValueError):
                        OperatorVoicePermissions(self.path)
            for invalid in (None, True, 1, "record", [], [{}],
                            dict(json.loads(original), basis=[]),
                            dict(json.loads(original), basis={})):
                with self.subTest(evidence=invalid):
                    raw = json.dumps(invalid).encode()
                    evidence.write_bytes(raw)
                    document = json.loads(store)
                    for speaker in document['speakers'].values():
                        speaker['evidence_sha256'] = hashlib.sha256(raw).hexdigest()
                    self.path.write_text(json.dumps(document))
                    with self.assertRaises((ValueError, ConsentRequired)):
                        OperatorVoicePermissions(self.path)
            evidence.write_bytes(original)
            for directions in ([[]], [{}], [None], [1], ["incoming", []]):
                with self.subTest(directions=directions):
                    document = json.loads(store)
                    document['speakers']['operator']['directions'] = directions
                    self.path.write_text(json.dumps(document))
                    with self.assertRaises(ValueError):
                        OperatorVoicePermissions(self.path)
        finally:
            evidence.write_bytes(original)
            self.path.write_bytes(store)
        self.assertTrue(OperatorVoicePermissions(self.path).verify(self.grant()))

    def test_nonstandard_json_constants_in_evidence_are_refused(self):
        import hashlib
        evidence = Path(self.value['speakers']['operator']['evidence_path'])
        original = evidence.read_bytes()
        store_bytes = self.path.read_bytes()
        try:
            for token in (b'NaN', b'Infinity', b'-Infinity'):
                with self.subTest(token=token):
                    raw = original.rstrip()[:-1] + b', "extra_metadata": ' + token + b'}'
                    evidence.write_bytes(raw)
                    store = json.loads(store_bytes)
                    for record in store['speakers'].values():
                        if record['evidence_path'] == str(evidence):
                            record['evidence_sha256'] = hashlib.sha256(raw).hexdigest()
                    self.path.write_text(json.dumps(store))
                    with self.assertRaises(ValueError):
                        OperatorVoicePermissions(self.path)
        finally:
            evidence.write_bytes(original)
            self.path.write_bytes(store_bytes)
        self.assertTrue(OperatorVoicePermissions(self.path).verify(self.grant()))

    def test_overflowing_json_numbers_in_evidence_are_refused(self):
        import hashlib
        evidence = Path(self.value['speakers']['operator']['evidence_path'])
        original = evidence.read_bytes()
        store_bytes = self.path.read_bytes()
        try:
            for token, accepted in ((b'1e309', False), (b'-1e309', False),
                                    (b'1.25E+999', False), (b'-2.5E999', False),
                                    (b'1e308', True), (b'-1e308', True)):
                with self.subTest(token=token):
                    raw = original.rstrip()[:-1] + b', "extra_metadata": ' + token + b'}'
                    evidence.write_bytes(raw)
                    store = json.loads(store_bytes)
                    for record in store['speakers'].values():
                        if record['evidence_path'] == str(evidence):
                            record['evidence_sha256'] = hashlib.sha256(raw).hexdigest()
                    self.path.write_text(json.dumps(store))
                    if accepted:
                        OperatorVoicePermissions(self.path)
                    else:
                        with self.assertRaises(ValueError):
                            OperatorVoicePermissions(self.path)
        finally:
            evidence.write_bytes(original)
            self.path.write_bytes(store_bytes)
        self.assertTrue(OperatorVoicePermissions(self.path).verify(self.grant()))

    def test_ambiguous_operator_records_are_rejected(self):
        import hashlib
        original = self.path.read_bytes()
        evidence = Path(self.value['speakers']['operator']['evidence_path'])
        original_evidence = evidence.read_bytes()
        try:
            raw = original.rstrip()[:-1] + b', "identity_required": true}'
            self.path.write_bytes(raw)
            with self.subTest(record='store'):
                with self.assertRaises(ValueError):
                    OperatorVoicePermissions(self.path)
            # A matching hash establishes byte integrity, not JSON uniqueness.
            raw = (b'{"voice_identity_allowed":false,'
                   + original_evidence.lstrip()[1:])
            evidence.write_bytes(raw)
            store = json.loads(original)
            for record in store['speakers'].values():
                record['evidence_sha256'] = hashlib.sha256(raw).hexdigest()
            self.path.write_text(json.dumps(store))
            with self.subTest(record='evidence'):
                with self.assertRaises(ValueError):
                    OperatorVoicePermissions(self.path)
        finally:
            self.path.write_bytes(original)
            evidence.write_bytes(original_evidence)
        self.assertTrue(OperatorVoicePermissions(self.path).verify(self.grant()))


if __name__ == '__main__':
    unittest.main()
