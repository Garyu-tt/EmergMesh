"""Offline safety/format checks, not CosyVoice model or performance tests."""
import copy
import hashlib
import json
import os
from pathlib import Path
import stat
import tempfile
import unittest
from unittest import mock
import zipfile

from labs.voice_translation.deploy import bootstrap_cosyvoice3 as bootstrap


class CosyVoiceBootstrapTests(unittest.TestCase):
    def test_locked_cuda_build_and_only_reviewed_source_builds(self):
        lock, digest = bootstrap.load_lock(bootstrap.LOCK)
        self.assertEqual(len(lock['packages']), 120)
        self.assertEqual(len(digest), 64)
        self.assertEqual(len(bootstrap.requirements(lock).splitlines()), 120)
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'lock.json'
            altered = copy.deepcopy(lock)
            ort = next(p for p in altered['packages'] if p['name'] == 'onnxruntime-gpu')
            ort['url'] = 'https://files.pythonhosted.org/onnxruntime_gpu-1.18.0-cp312-cp312-linux_x86_64.whl'
            path.write_text(json.dumps(altered))
            with self.assertRaisesRegex(ValueError, 'Microsoft CUDA12'):
                bootstrap.load_lock(path)
            altered = copy.deepcopy(lock)
            package = next(p for p in altered['packages'] if p['name'] == 'numpy')
            package.update(kind='sdist', url='https://files.pythonhosted.org/numpy-1.26.4.tar.gz')
            path.write_text(json.dumps(altered))
            with self.assertRaisesRegex(ValueError, 'pinned package'):
                bootstrap.load_lock(path)

    def test_source_extract_preserves_files_and_rejects_changes(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            archive, out = root/'source.zip', root/'sources/reviewed'
            out.mkdir(parents=True)
            with zipfile.ZipFile(archive, 'w') as stream:
                stream.writestr('revision/LICENSE', 'MIT license fixture')
                stream.writestr('revision/pkg/__init__.py', 'VALUE = 1\n')
            files = bootstrap.extract_source(archive, out, 'revision/')
            digest = bootstrap.common.digest(archive)
            bootstrap.common.atomic_json(out/bootstrap.OWNER, {
                'lock_sha256': 'a'*64, 'archive_sha256': digest, 'files': files})
            item = {'source_dir': 'sources/reviewed', 'sha256': digest}
            self.assertEqual(bootstrap.verify_source(root, item, 'a'*64), 2)
            (out/'pkg/__init__.py').write_text('VALUE = 2\n')
            with self.assertRaisesRegex(ValueError, 'source changed'):
                bootstrap.verify_source(root, item, 'a'*64)

    def test_zip_traversal_and_symlink_are_rejected(self):
        for unsafe in ('revision/../escape.py', 'revision/pkg\\escape.py', 'other/LICENSE'):
            with self.subTest(member=unsafe), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                with zipfile.ZipFile(root/'bad.zip', 'w') as stream:
                    stream.writestr(unsafe, 'payload')
                with self.assertRaises(ValueError):
                    bootstrap.extract_source(root/'bad.zip', root/'out', 'revision/')
                self.assertFalse((root/'escape.py').exists())
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            with zipfile.ZipFile(root/'bad.zip', 'w') as stream:
                item = zipfile.ZipInfo('revision/link')
                item.create_system = 3
                item.external_attr = (stat.S_IFLNK | 0o777) << 16
                stream.writestr(item, '/tmp/another-file')
            with self.assertRaisesRegex(ValueError, 'unsafe source ZIP'):
                bootstrap.extract_source(root/'bad.zip', root/'out', 'revision/')

    def test_import_environment_prevents_inherited_gpu_or_onnx_model(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch.dict(os.environ, {
                'CUDA_VISIBLE_DEVICES': '1', 'onnx_path': '/external/model.onnx',
                'LOCAL_RANK': '9', 'PYTHONPATH': '/old/environment', 'HF_TOKEN': 'not-a-token',
                'LD_LIBRARY_PATH': '/old/cuda'}):
            environment = bootstrap.child_environment(Path(tmp))
            self.assertEqual(environment['CUDA_VISIBLE_DEVICES'], '')
            self.assertEqual(environment['HF_HUB_OFFLINE'], '1')
            self.assertEqual(environment['MODELSCOPE_OFFLINE'], '1')
            for name in ('onnx_path', 'LOCAL_RANK', 'PYTHONPATH', 'HF_TOKEN', 'LD_LIBRARY_PATH'):
                self.assertNotIn(name, environment)
            self.assertTrue(Path(environment['TMPDIR']).is_relative_to(Path(tmp)))
            self.assertIn('socket.socket.connect = refuse_network', bootstrap.IMPORT_CODE)
            self.assertNotIn('CosyVoice3(', bootstrap.IMPORT_CODE)

    def test_only_exact_pinned_non_inference_links_are_omitted(self):
        prefix = 'CosyVoice-' + bootstrap.SOURCES['cosyvoice'][1] + '/'
        relative, target = next(iter(bootstrap.COSY_NON_INFERENCE_LINKS.items()))
        for actual_target, allowed in ((target, True), ('/tmp/escape', False)):
            with self.subTest(target=actual_target), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                (root/'out').mkdir()
                with zipfile.ZipFile(root/'source.zip', 'w') as stream:
                    stream.writestr(prefix+'LICENSE', 'Apache fixture')
                    item = zipfile.ZipInfo(prefix+relative)
                    item.create_system = 3
                    item.external_attr = (stat.S_IFLNK | 0o777) << 16
                    stream.writestr(item, actual_target)
                if allowed:
                    files = bootstrap.extract_source(root/'source.zip', root/'out', prefix)
                    self.assertEqual(set(files), {'LICENSE'})
                    self.assertFalse((root/'out'/relative).exists())
                else:
                    with self.assertRaisesRegex(ValueError, 'unsafe source ZIP symlink'):
                        bootstrap.extract_source(root/'source.zip', root/'out', prefix)

    def test_checkpoint_inventory_never_deserializes_pickle(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)/'llm.pt'
            with zipfile.ZipFile(path, 'w') as stream:
                # Deliberately invalid pickle: inventory must only inspect ZIP entries.
                stream.writestr('archive/data.pkl', b'NOT A PICKLE')
                stream.writestr('archive/data/0', bytes(64))
                stream.writestr('archive/data/1', bytes(12))
                stream.writestr('archive/version', '3')
            result = bootstrap.checkpoint_inventory(path)
            self.assertEqual(result['tensor_storage_bytes'], 76)
            self.assertEqual(result['storage_entries'], 2)
            self.assertFalse(result['pickle_deserialized'])
            self.assertFalse(result['vram_estimate'])
            self.assertFalse(result['model_loaded'])

    def test_missing_compiler_stops_before_provisioning(self):
        with mock.patch.object(bootstrap.shutil, 'which', return_value=None):
            with self.assertRaisesRegex(RuntimeError, 'no system packages were installed'):
                bootstrap.build_prerequisites()


if __name__ == '__main__':
    unittest.main()
