"""Synthetic PCM and verifier doubles; no human consent or voice quality claim."""
import struct
import tempfile
from pathlib import Path
import threading
import unittest
import wave

from labs.voice_translation.audio import PCMFrame
from labs.voice_translation.voice_profiles import (
    ConsentGrant, ConsentRequired, ProfileInvalidated, ProfileNotReady,
    ProfileScopeError, VoiceBinding, VoiceProfileError, VoiceProfileStore,
    synthesis_reference, guard_profile_output,
)


class VoiceProfileTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.now = [0.0]
        self.store = self.make_store()
        self.alice = VoiceBinding('test-session', 'speaker-a', 'outgoing', 0)
        self.bob = VoiceBinding('test-session', 'speaker-b', 'outgoing', 0)

    def tearDown(self):
        self.store.close()
        self.tmp.cleanup()

    def make_store(self, **kwargs):
        values = dict(verify_consent=lambda grant: True, reference_root=Path(self.tmp.name),
                      target_seconds=1., min_voiced_seconds=1., max_seconds=3.,
                      clock=lambda: self.now[0])
        values.update(kwargs)
        store = VoiceProfileStore('test-session', **values)
        store.reset('outgoing', 0)
        store.reset('incoming', 0)
        return store

    def grant(self, binding=None, **kwargs):
        binding = binding or self.alice
        values = dict(binding=binding, consent_id='fixture-' + binding.speaker_id,
                      evidence_sha256='a'*64, permission_ref='policy-test fixture; no real human consent',
                      not_before_source_frame=0, sample_rate=16000, lifetime_seconds=5.)
        values.update(kwargs)
        grant = ConsentGrant(**values)
        self.store.grant(grant)
        return grant

    def frame(self, sequence, *, start=None, value=1000, rate=16000):
        frames = rate // 50
        return PCMFrame(struct.pack('<h', value)*frames, rate, 1, sequence, sequence*.02,
                        sequence*frames if start is None else start)

    def fill(self, binding=None, count=50, start_sequence=0, value=1000):
        for i in range(start_sequence, start_sequence+count):
            result = self.store.append(binding or self.alice, self.frame(i, value=value),
                                       speech=True, isolated_speaker=True)
        return result

    def test_oversized_numeric_budgets_are_validation_errors(self):
        for invalid in (10**1000, -(10**1000), float('nan'), float('inf'), True, '5'):
            with self.subTest(invalid=type(invalid).__name__):
                with self.assertRaises(ValueError):
                    ConsentGrant(self.alice, 'fixture', 'a'*64, 'synthetic', 0,
                                 lifetime_seconds=invalid)
            for field in ('min_voiced_seconds', 'target_seconds', 'max_seconds', 'lease_seconds'):
                with self.subTest(field=field, invalid=type(invalid).__name__):
                    with self.assertRaises(ValueError):
                        self.make_store(**{field: invalid})
        for seconds in (1, 3600, 1.5):
            grant = ConsentGrant(self.alice, 'fixture', 'a'*64, 'synthetic', 0,
                                 lifetime_seconds=seconds)
            self.assertEqual(grant.lifetime_seconds, seconds)

    def test_no_pcm_inspection_without_verified_consent(self):
        class PoisonFrame:
            def __getattribute__(self, _):
                raise AssertionError('unapproved audio was inspected')
        with self.assertRaises(ConsentRequired):
            self.store.append(self.alice, PoisonFrame(), speech=True, isolated_speaker=True)
        self.store._verify = lambda _: False
        with self.assertRaises(ConsentRequired):
            self.grant()
        self.assertEqual(list(Path(self.tmp.name).iterdir()), [])
        with self.assertRaises(ConsentRequired):
            ConsentGrant(self.alice, 'dataset', 'a'*64, 'CC-BY dataset', 0, basis='licensed_dataset')

    def test_capture_boundary_frozen_profile_and_private_wav(self):
        self.grant(not_before_source_frame=160)
        first = PCMFrame(struct.pack('<h', 111)*160 + struct.pack('<h', 222)*160,
                         16000, 1, 0, 0., 0)
        self.store.append(self.alice, first, speech=True, isolated_speaker=True)
        self.assertAlmostEqual(self.store.status(self.alice).buffered_seconds, .01)
        status = self.fill(count=50, start_sequence=1, value=333)
        self.assertTrue(status.ready)
        self.assertAlmostEqual(status.buffered_seconds, 1.01)
        self.fill(count=10, start_sequence=51, value=444)
        self.assertEqual(self.store.status(self.alice).buffered_seconds, status.buffered_seconds)
        with self.store.acquire(self.alice) as lease:
            with lease.reference_path(self.alice) as path:
                self.assertEqual(path.stat().st_mode & 0o777, 0o600)
                with wave.open(str(path), 'rb') as wav:
                    self.assertEqual((wav.getframerate(), wav.getnchannels()), (16000, 1))
                    data = wav.readframes(wav.getnframes())
                self.assertEqual(data[:320], struct.pack('<h', 222)*160)
                self.assertNotIn(struct.pack('<h', 111), data)
                self.assertNotIn(struct.pack('<h', 444), data)
            self.assertFalse(path.exists())
        self.assertEqual(list(Path(self.tmp.name).iterdir()), [])

    def test_scopes_and_epoch_reset_cannot_reuse_an_old_profile(self):
        grant = self.grant()
        with self.assertRaises(ProfileNotReady):
            self.store.acquire(self.alice)
        self.fill()
        lease = self.store.acquire(self.alice)
        for wrong in (self.bob, VoiceBinding('another-session', 'speaker-a', 'outgoing', 0),
                      VoiceBinding('test-session', 'speaker-a', 'incoming', 0)):
            with self.subTest(binding=wrong), self.assertRaises(ProfileInvalidated):
                lease.assert_active(wrong)
        self.store.reset('outgoing', 1)
        with self.assertRaises(ProfileInvalidated):
            lease.assert_active(self.alice)
        with self.assertRaises(ProfileInvalidated):
            self.store.append(self.alice, self.frame(50), speech=True, isolated_speaker=True)
        fresh = VoiceBinding('test-session', 'speaker-a', 'outgoing', 1)
        with self.assertRaises(ConsentRequired):
            self.store.acquire(fresh)
        with self.assertRaises(ConsentRequired):
            self.grant(fresh, consent_id=grant.consent_id)
        # A session reset needs a fresh scoped grant nonce, not a fictional new
        # human confirmation when the existing authorization still covers it.
        self.grant(fresh, consent_id='new-scoped-grant')
        lease.close()

    def test_revocation_removes_reference_and_does_not_affect_another_speaker(self):
        grant = self.grant()
        self.grant(self.bob)
        self.fill()
        self.fill(self.bob, value=2000)
        mutable_buffer = self.store._entries[self.alice].pcm
        lease = self.store.acquire(self.alice)
        with lease.reference_path(self.alice) as path:
            self.assertTrue(path.exists())
            self.assertTrue(self.store.revoke(self.alice))
            self.assertFalse(path.exists())
            self.assertEqual(len(mutable_buffer), 0)
            with self.assertRaises(ProfileInvalidated):
                guard_profile_output(lease, self.alice)
        with self.assertRaises(ConsentRequired):
            self.store.grant(grant)
        with self.assertRaises(ConsentRequired):
            self.grant(consent_id='attempt-to-reuse-revoked-evidence')
        with self.store.acquire(self.bob) as other:
            other.assert_active(self.bob)
        lease.close()

    def test_expiry_duplicate_grant_and_lease_deadline(self):
        self.store.close()
        self.store = self.make_store(lease_seconds=1.)
        grant = self.grant()
        self.fill()
        lease = self.store.acquire(self.alice)
        self.now[0] = 1.1
        with self.assertRaises(ProfileInvalidated):
            lease.assert_active(self.alice)
        self.assertTrue(self.store.grant(grant).ready)  # idempotent, no extension
        self.now[0] = 5.
        self.store.sweep()
        with self.assertRaises(ConsentRequired):
            self.store.acquire(self.alice)
        self.assertFalse(self.store._entries)

    def test_no_replay_no_gap_splicing_and_uncertain_speaker_clears_buffer(self):
        self.grant()
        self.fill(count=10)
        before = self.store.status(self.alice).buffered_seconds
        self.store.append(self.alice, self.frame(9), speech=True, isolated_speaker=True)
        self.assertEqual(self.store.status(self.alice).buffered_seconds, before)
        self.store.append(self.alice, self.frame(20), speech=True, isolated_speaker=True)
        self.assertAlmostEqual(self.store.status(self.alice).buffered_seconds, .02)
        status = self.store.append(self.alice, object(), speech=True, isolated_speaker=False)
        self.assertEqual(status.reason, 'speaker_isolation_required')
        self.assertEqual(status.buffered_seconds, 0.)

    def test_memory_and_runtime_fallback_are_bounded(self):
        self.store.close()
        self.store = self.make_store(max_pcm_bytes=192000, target_seconds=3., max_seconds=3.,
                                     max_leases_per_profile=1)
        self.grant(sample_rate=48000)
        with self.assertRaisesRegex(VoiceProfileError, 'PCM memory budget'):
            for i in range(150):
                self.store.append(self.alice, self.frame(i, rate=48000), speech=True, isolated_speaker=True)
        self.assertLessEqual(sum(len(x.pcm) for x in self.store._entries.values()), 192000)
        with self.assertRaises(ConsentRequired):
            with synthesis_reference(None, None, required=True):
                self.fail('live fixed-voice fallback must never run')
        with synthesis_reference(None, None, required=False) as fixed:
            self.assertIsNone(fixed)  # existing explicitly separate benchmark mode

    def test_revoke_during_verification_blocks_late_grant(self):
        entered, release = threading.Event(), threading.Event()
        results = []
        def verify(_):
            entered.set()
            release.wait(2)
            return True
        self.store._verify = verify
        def run():
            try:
                self.grant()
            except Exception as exc:
                results.append(exc)
        thread = threading.Thread(target=run)
        thread.start()
        self.assertTrue(entered.wait(2))
        self.store.revoke(self.alice)
        release.set()
        thread.join(2)
        self.assertFalse(thread.is_alive())
        self.assertIsInstance(results[0], ConsentRequired)
        with self.assertRaises(ConsentRequired):
            self.store.acquire(self.alice)


if __name__ == '__main__':
    unittest.main()
