"""POSIX regression for object-format probes using an isolated Git shim."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

SCRIPT = Path(__file__).with_name('check-lab-prerequisites.mjs')
GIT = shutil.which('git')
NODE = shutil.which('node')

@unittest.skipUnless(os.name == 'posix' and GIT and NODE, 'POSIX, Git and Node required')
class ObjectFormats(unittest.TestCase):
    def probe(self, mode):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            shim = root / 'git'
            shim.write_text('''#!/bin/sh
case "$PROBE_MODE:$*" in
  fail-sha1:*--object-format=sha1*) exit 19 ;;
  fail-sha256:*--object-format=sha256*) exit 20 ;;
  wrong-sha1:rev-parse*) case "$PWD" in */sha1) echo sha256; exit 0;; esac ;;
  wrong-sha256:rev-parse*) case "$PWD" in */sha256) echo sha1; exit 0;; esac ;;
esac
exec "$REAL_GIT" "$@"
''')
            shim.chmod(0o755)
            env = dict(os.environ, PATH=str(root) + os.pathsep + os.environ['PATH'],
                       REAL_GIT=GIT, PROBE_MODE=mode, TMPDIR=str(root),
                       GIT_DEFAULT_HASH='invalid-format')
            result = subprocess.run([NODE, str(SCRIPT)], env=env, capture_output=True,
                                    text=True, timeout=30)
            report = json.loads(result.stdout)
            self.assertEqual(list(root.iterdir()), [shim], 'probe must clean up temporary repos')
            return result.returncode, report['checks']['git']

    def test_both_formats(self):
        code, git = self.probe('normal')
        self.assertEqual(code, 0)
        self.assertTrue(git['ok'])

    def test_reject_failures(self):
        for mode, reason in [('fail-sha1', 'sha1-init-exit-19'),
                             ('fail-sha256', 'sha256-init-exit-20'),
                             ('wrong-sha1', 'sha1-format-mismatch'),
                             ('wrong-sha256', 'sha256-format-mismatch')]:
            with self.subTest(mode=mode):
                code, git = self.probe(mode)
                self.assertEqual(code, 1)
                self.assertFalse(git['ok'])
                self.assertEqual(git['reason'], reason)

if __name__ == '__main__':
    unittest.main()
