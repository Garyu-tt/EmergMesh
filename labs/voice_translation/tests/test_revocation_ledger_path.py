"""A redirected missing ledger must never restore withdrawn voice authority."""
import hashlib
import json
from pathlib import Path
import tempfile
import unittest

from labs.voice_translation.voice_permissions import OperatorVoicePermissions
from labs.voice_translation.voice_profiles import ConsentRequired, VoiceBinding


class LedgerPathTests(unittest.TestCase):
    def test_dangling_ledger_is_unavailable_after_withdrawal(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            refs = root / 'refs'
            refs.mkdir(mode=0o700)
            evidence = root / 'evidence.json'
            evidence.write_text(json.dumps({
                'voice_identity_allowed': True, 'basis': 'speaker_explicit',
            }))
            evidence.chmod(0o600)
            ledger = root / 'revocations.json'
            policy_file = root / 'policy.json'
            policy_file.write_text(json.dumps({
                'schema': 'emergmesh.voice_permissions.v1', 'test_id': 'synthetic-test',
                'identity_required': True, 'reference_root': str(refs),
                'revocations_path': str(ledger), 'grant_seconds': 60,
                'target_seconds': 1, 'min_voiced_seconds': 1,
                'speakers': {'speaker': {
                    'directions': ['outgoing'], 'single_speaker_route': True,
                    'scope': 'current_test_only', 'evidence_path': str(evidence),
                    'evidence_sha256': hashlib.sha256(evidence.read_bytes()).hexdigest(),
                    'permission_ref': 'synthetic-permission',
                }},
            }))
            policy_file.chmod(0o600)
            writer = OperatorVoicePermissions(policy_file)
            reader = OperatorVoicePermissions(policy_file)
            binding = VoiceBinding('session-a', 'speaker', 'outgoing', 1)
            grant = reader.make_grant(binding, 'nonce', 0, 48000, 2)
            self.assertEqual(reader.check(grant), 'authorized')
            writer.revoke('speaker', 'outgoing')
            self.assertEqual(reader.check(grant), 'revoked')
            saved = root / 'saved-ledger.json'
            ledger.rename(saved)
            ledger.symlink_to(root / 'missing.json')
            self.assertEqual(reader.check(grant), 'unavailable')
            with self.assertRaises(ConsentRequired):
                reader.make_grant(binding, 'fresh', 0, 48000, 2)
            with self.assertRaises(ValueError):
                OperatorVoicePermissions(policy_file)
            ledger.unlink()
            saved.rename(ledger)
            self.assertEqual(reader.check(grant), 'revoked')


if __name__ == '__main__':
    unittest.main()
