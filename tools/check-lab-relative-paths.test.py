"""Real POSIX Git dual-format preflight with caller-relative paths."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().with_name('check-lab-prerequisites.mjs')
GIT, TAR, NODE = (shutil.which(name) for name in ('git', 'tar', 'node'))


@unittest.skipUnless(os.name == 'posix' and GIT and TAR and NODE, 'POSIX, Git, tar and Node required')
class RelativePaths(unittest.TestCase):
    def test_dual_format_preflight(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            bin_dir = root / 'bin space'
            bin_dir.mkdir()
            scratch = root / 'scratch space'
            scratch.mkdir()
            for executable in (GIT, TAR):
                (bin_dir / Path(executable).name).symlink_to(Path(executable).resolve())
            nested = root / 'nested'
            nested.mkdir()
            (nested / 'child').mkdir()
            (root / 'link').symlink_to(nested / 'child')
            (nested / 'other bin').symlink_to(bin_dir)
            for cwd, path in [(root, 'bin space'), (root, './bin space'),
                              (root, str(bin_dir)), (root, 'link/../other bin'),
                              (bin_dir, '')]:
                for temp in (str(scratch), os.path.relpath(scratch, cwd)):
                    with self.subTest(path=path, temp=temp):
                        env = dict(os.environ, PATH=path, TMPDIR=temp)
                        result = subprocess.run([NODE, str(SCRIPT)], cwd=cwd, env=env,
                                                text=True, capture_output=True, timeout=30)
                        self.assertEqual(list(scratch.iterdir()), [])
                        report = json.loads(result.stdout)
                        self.assertTrue(report['checks']['git']['ok'], report)
                        self.assertTrue(report['checks']['tar']['ok'], report)
                        self.assertEqual(result.returncode, 0, report)


if __name__ == '__main__':
    unittest.main()
