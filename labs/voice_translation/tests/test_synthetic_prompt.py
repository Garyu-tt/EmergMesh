"""Provenance guards; no real voice or model is synthesized by these tests."""
from pathlib import Path
import unittest

from labs.voice_translation.deploy.make_synthetic_prompt import build_records


class SyntheticPromptTests(unittest.TestCase):
    def setUp(self):
        self.voice = {'voice_id': 'en_US-ljspeech-high', 'repo': 'rhasspy/piper-voices',
                      'revision': 'a'*40, 'repository_license': 'mit',
                      'dataset_license': 'public-domain', 'license_scope': 'repository and dataset are separate',
                      'card_url': 'https://huggingface.co/example/model-card'}
        self.result = {'status': 'ok', 'artifact': {'complete': True, 'sha256': 'b'*64,
                                                  'duration_seconds': 5., 'path': 'reference.wav'}}

    def test_explicit_synthetic_permission_is_bound_to_actual_output_and_never_human_consent(self):
        provenance, approval = build_records(Path('/unused'), self.voice, [], 'c'*64, [],
                                             self.result, 'operator:test-run:synthetic-only')
        self.assertEqual(approval['audio_sha256'], self.result['artifact']['sha256'])
        self.assertEqual(approval['basis'], 'operator_owned_synthetic')
        self.assertFalse(approval['human_speaker_permission_claimed'])
        self.assertFalse(approval['incoming_speaker_identity_transfer'])
        self.assertFalse(provenance['fleurs_or_test_speaker_audio_used'])
        self.assertFalse(provenance['external_input_audio_used'])

    def test_failed_partial_or_oversized_output_never_receives_an_approval(self):
        cases = [dict(self.result, status='failed'),
                 dict(self.result, artifact=dict(self.result['artifact'], complete=False)),
                 dict(self.result, artifact=dict(self.result['artifact'], duration_seconds=20))]
        for result in cases:
            with self.assertRaises(ValueError):
                build_records(Path('/unused'), self.voice, [], 'c'*64, [], result, 'operator:test')
        with self.assertRaisesRegex(ValueError, 'authorization'):
            build_records(Path('/unused'), self.voice, [], 'c'*64, [], self.result, '')


if __name__ == '__main__':
    unittest.main()
