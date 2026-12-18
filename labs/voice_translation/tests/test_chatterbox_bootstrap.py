"""Local provisioning guards only: no packages, models or network installed."""
import copy
import hashlib
from pathlib import Path
import tempfile
import unittest
from unittest import mock

from labs.voice_translation.deploy import bootstrap_chatterbox_v2 as bootstrap


class ChatterboxBootstrapTests(unittest.TestCase):
    def test_complete_locked_selection_has_no_source_builds_or_unhashed_requirement(self):
        lock, digest = bootstrap.load_lock(bootstrap.LOCK)
        self.assertEqual(len(digest), 64)
        self.assertEqual(len(lock['packages']), 123)
        lines = bootstrap.requirements(lock).splitlines()
        self.assertEqual(len(lines), len(lock['packages']))
        self.assertTrue(all(' --hash=sha256:' in x and '.whl ' in x for x in lines))
        self.assertEqual(sum(a['size'] for a in lock['assets']), 3208962896)
        self.assertEqual(lock['capabilities']['languages'], ['ru', 'en'])

    def test_lock_rejects_an_extra_model_or_untrusted_package_origin(self):
        import json
        lock, _ = bootstrap.load_lock(bootstrap.LOCK)
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'lock.json'
            for kind in ('package', 'asset'):
                changed = copy.deepcopy(lock)
                if kind == 'package':
                    changed['packages'][0]['url'] = 'https://unrelated.example/package.whl'
                else:
                    changed['assets'].append(changed['assets'][0])
                path.write_text(json.dumps(changed))
                with self.assertRaises(ValueError):
                    bootstrap.load_lock(path)

    def test_patch_refuses_unknown_source_and_accepts_only_reviewed_result(self):
        original = b'first\nold\nlast\n'
        modified = b'first\nnew\nlast\n'
        patch = {'original_sha256': hashlib.sha256(original).hexdigest(),
                 'modified_sha256': hashlib.sha256(modified).hexdigest(),
                 'replacements': [{'old': 'old\n', 'new': 'new\n'}]}
        self.assertEqual(bootstrap.patch_text(original, patch), modified)
        self.assertEqual(bootstrap.patch_text(modified, patch), modified)
        with self.assertRaisesRegex(ValueError, 'differs'):
            bootstrap.patch_text(original + b'unknown change', patch)
        changed = dict(patch, modified_sha256='0'*64)
        with self.assertRaisesRegex(ValueError, 'reviewed patch'):
            bootstrap.patch_text(original, changed)

    def test_plan_and_non_target_guard_never_spawn_install_or_model_process(self):
        with mock.patch.object(bootstrap.subprocess, 'Popen') as process:
            self.assertEqual(bootstrap.main(['plan']), 0)
            with tempfile.TemporaryDirectory() as directory:
                with self.assertRaisesRegex(ValueError, 'fixed VM105 prefix'):
                    with bootstrap.installation(Path(directory)):
                        self.fail('unexpected target admission')
        process.assert_not_called()


if __name__ == '__main__':
    unittest.main()
