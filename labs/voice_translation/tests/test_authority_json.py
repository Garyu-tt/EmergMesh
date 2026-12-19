"""Synthetic authority records: reject ambiguous JSON before interpreting consent."""
import hashlib
import json
from pathlib import Path
import tempfile
import unittest

from labs.voice_translation.voice_permissions import OperatorVoicePermissions
from labs.voice_translation.voice_profiles import VoiceBinding


class AuthorityJsonTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        root = Path(self.temp.name)
        refs = root / 'refs'
        refs.mkdir(mode=0o700)
        self.evidence = root / 'evidence.json'
        self.ledger = root / 'revocations.json'
        self.path = root / 'permissions.json'
        self.write(self.evidence, '{"basis":"speaker_explicit","voice_identity_allowed":true}')
        self.record = {
            'schema': 'emergmesh.voice_permissions.v1', 'test_id': 'synthetic',
            'identity_required': True, 'reference_root': str(refs),
            'revocations_path': str(self.ledger), 'grant_seconds': 60,
            'target_seconds': 1, 'min_voiced_seconds': 1,
            'speakers': {'fixture': {'directions': ['outgoing'], 'single_speaker_route': True,
                'scope': 'current_test_only', 'evidence_path': str(self.evidence),
                'evidence_sha256': self.digest(), 'permission_ref': 'synthetic fixture'}}
        }
        self.write(self.path, json.dumps(self.record))
        self.policy = OperatorVoicePermissions(self.path)
        self.grant = self.policy.make_grant(VoiceBinding('session', 'fixture', 'outgoing', 1),
                                           'nonce', 0, 48000, 2)
        self.assertTrue(self.policy.verify(self.grant))

    @staticmethod
    def write(path, source):
        path.write_text(source, encoding='utf-8')
        path.chmod(0o600)

    def digest(self):
        return hashlib.sha256(self.evidence.read_bytes()).hexdigest()

    def test_duplicate_policy_key(self):
        raw = self.path.read_text()
        self.write(self.path, raw.replace('"identity_required": true',
                                          '"identity_required": false, "identity_required": true'))
        with self.assertRaisesRegex(ValueError, 'duplicate'):
            OperatorVoicePermissions(self.path)

    def test_duplicate_nested_route_key(self):
        raw = self.path.read_text()
        self.write(self.path, raw.replace('"scope": "current_test_only"',
                                          '"scope": "other", "scope": "current_test_only"'))
        with self.assertRaisesRegex(ValueError, 'duplicate'):
            OperatorVoicePermissions(self.path)

    def test_duplicate_evidence_key_even_with_matching_digest(self):
        self.write(self.evidence, '{"basis":"speaker_explicit","voice_identity_allowed":false,'
                                  '"voice_identity_allowed":true}')
        self.record['speakers']['fixture']['evidence_sha256'] = self.digest()
        self.write(self.path, json.dumps(self.record))
        with self.assertRaisesRegex(ValueError, 'duplicate'):
            OperatorVoicePermissions(self.path)

    def test_duplicate_ledger_key_cannot_hide_withdrawal(self):
        self.policy.revoke('fixture', 'outgoing')
        raw = self.ledger.read_text()
        self.write(self.ledger, raw[:-1] + ', "revoked": []}')
        with self.assertRaisesRegex(ValueError, 'duplicate'):
            OperatorVoicePermissions(self.path)

    def test_ambiguous_ledger_is_unavailable_to_existing_reader(self):
        self.write(self.ledger, '{"schema":"emergmesh.voice_revocations.v1","revoked":[],"revoked":[]}')
        self.assertEqual(self.policy.check(self.grant), 'unavailable')
        self.assertFalse(self.policy.verify(self.grant))
