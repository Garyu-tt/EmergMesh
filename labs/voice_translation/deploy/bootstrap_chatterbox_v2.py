#!/usr/bin/env python3
"""Prepare one pinned Chatterbox V2 environment and local assets on VM105.

No model import/load, GPU operation, audio generation or service action occurs.
Only plan is read-only. Mutating commands require Linux x86_64 Python 3.12 and
the fixed /opt/emergmesh-speech/r02 prefix. Network provisioning is explicit;
the generated benchmark configuration uses packaged default conditioning.
"""
from __future__ import annotations

import argparse
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import signal
import ssl
import subprocess
import sys
import urllib.parse
import urllib.request

if __package__:
    from . import fetch_runtime_models as common
else:
    import fetch_runtime_models as common

ROOT = Path('/opt/emergmesh-speech/r02')
ENVIRONMENT = 'envs/chatterbox-v2'
MODEL_DIR = 'models/chatterbox-v2'
STATE = '.bootstrap/chatterbox-v2'
LOCK = Path(__file__).with_name('chatterbox-v2-lock.json')
SCHEMA = 'emergmesh.voice.chatterbox-bootstrap.v1'
REVISION = '5bb1f6ee58e50c3b8d408bc82a6d3740c2db6e18'
LICENSE_REVISION = 'ab55923c27757c90cfcc407baa57dc25a7d25217'
MODEL_FILES = {'ve.pt', 't3_mtl23ls_v2.safetensors', 's3gen.pt', 'conds.pt',
               'grapheme_mtl_merged_expanded_v1.json', 'Cangjie5_TC.json', 'README.md', 'code-LICENSE'}
PACKAGE_HOSTS = {'files.pythonhosted.org', 'download.pytorch.org', 'download-r2.pytorch.org'}


def load_lock(path):
    raw = Path(path).read_bytes()
    if len(raw) > 512_000:
        raise ValueError('oversized lock')
    lock = json.loads(raw)
    if (lock.get('schema') != SCHEMA or lock.get('target_root') != str(ROOT)
            or lock.get('environment') != ENVIRONMENT or lock.get('model_dir') != MODEL_DIR
            or lock.get('model_repo') != 'ResembleAI/chatterbox'
            or lock.get('model_revision') != REVISION or lock.get('python') != '3.12'):
        raise ValueError('unexpected bootstrap identity or target')
    packages = lock['packages']
    if not 3 <= len(packages) <= 180:
        raise ValueError('invalid package count')
    names = set()
    for package in packages:
        name = package['name'].lower().replace('_', '-')
        parsed = urllib.parse.urlsplit(package['url'])
        if (not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]*', package['name'])
                or name in names or parsed.scheme != 'https' or parsed.hostname not in PACKAGE_HOSTS
                or parsed.username or parsed.password or parsed.query or parsed.fragment
                or not urllib.parse.unquote(parsed.path).endswith('.whl')
                or not re.fullmatch(r'[a-f0-9]{64}', package['sha256'])
                or type(package['size']) is not int or not 0 < package['size'] <= 2_000_000_000):
            raise ValueError('invalid pinned wheel')
        names.add(name)
    versions = {p['name'].lower().replace('_', '-'): p['version'] for p in packages}
    for name, version in {'torch': '2.6.0+cu118', 'torchaudio': '2.6.0+cu118',
                          'chatterbox-tts': '0.1.7', 'setuptools': '75.8.2'}.items():
        if versions.get(name) != version:
            raise ValueError('unexpected core package version: ' + name)
    assets = lock['assets']
    if len(assets) != len(MODEL_FILES) or {a['path'] for a in assets} != MODEL_FILES:
        raise ValueError('unexpected selected model assets')
    for item in assets:
        expected = ('https://raw.githubusercontent.com/resemble-ai/chatterbox/' + LICENSE_REVISION + '/LICENSE'
                    if item['path'] == 'code-LICENSE' else
                    'https://huggingface.co/ResembleAI/chatterbox/resolve/' + REVISION + '/' + item['path'])
        if (item['url'] != expected or item['destination'] != MODEL_DIR + '/' + item['path']
                or not re.fullmatch(r'[a-f0-9]{64}', item['sha256'])
                or type(item['size']) is not int or not 0 < item['size'] <= 2_200_000_000):
            raise ValueError('invalid pinned model asset')
        common.safe_path(ROOT, item['destination'])
    patch = lock['patch']
    if patch['file'] != 'chatterbox/models/tokenizers/tokenizer.py':
        raise ValueError('unexpected patch target')
    for name in ('original_sha256', 'modified_sha256', 'patch_sha256'):
        if not re.fullmatch(r'[a-f0-9]{64}', patch[name]):
            raise ValueError('invalid patch checksum')
    source_patch = Path(path).with_name('chatterbox-v2-lazy-chinese.patch')
    if common.digest(source_patch) != patch['patch_sha256']:
        raise ValueError('reviewable source patch differs from lock')
    return lock, hashlib.sha256(raw).hexdigest()


def requirements(lock):
    return ''.join(f"{p['name']} @ {p['url']} --hash=sha256:{p['sha256']}\n"
                   for p in lock['packages'])


def child_environment(root):
    result = dict(os.environ)
    for key in list(result):
        if key.startswith(('PIP_', 'PYTHON')) or key in ('LD_PRELOAD', 'LD_LIBRARY_PATH', 'HF_TOKEN', 'HUGGING_FACE_HUB_TOKEN'):
            result.pop(key, None)
    work = common.safe_path(root, STATE)
    for name in ('tmp', 'cache', 'hf', 'torch'):
        (work / name).mkdir(parents=True, exist_ok=True)
    result.update(CUDA_VISIBLE_DEVICES='', HF_HUB_OFFLINE='1', TRANSFORMERS_OFFLINE='1',
                  HF_HUB_DISABLE_TELEMETRY='1', HF_HOME=str(work / 'hf'),
                  TORCH_HOME=str(work / 'torch'), XDG_CACHE_HOME=str(work / 'cache'),
                  TMPDIR=str(work / 'tmp'), PYTHONDONTWRITEBYTECODE='1')
    return result


@contextmanager
def installation(root):
    if (sys.platform != 'linux' or platform.machine() != 'x86_64' or sys.version_info[:2] != (3, 12)
            or root != ROOT or root.resolve() != ROOT):
        raise ValueError('writes require fixed VM105 prefix and Linux x86_64 Python 3.12')
    root.mkdir(parents=True, exist_ok=True)
    state = common.safe_path(root, STATE)
    state.mkdir(parents=True, exist_ok=True)
    import fcntl
    with (state / 'bootstrap.lock').open('a') as stream:
        try:
            fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise RuntimeError('another Chatterbox bootstrap is running') from None
        yield


def run_child(command, *, root, environment, log_name, timeout):
    log = common.safe_path(root, STATE + '/' + log_name)
    process = None
    try:
        with log.open('ab') as stream:
            process = subprocess.Popen(command, cwd=root, env=environment,
                                       stdout=stream, stderr=subprocess.STDOUT, start_new_session=True)
            code = process.wait(timeout=timeout)
        if code:
            raise RuntimeError(f'child exited {code}; inspect {log}')
    finally:
        if process is not None and process.poll() is None:
            os.killpg(process.pid, signal.SIGTERM)
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL)
                process.wait()


def patch_text(original, patch):
    digest = hashlib.sha256(original).hexdigest()
    if digest == patch['modified_sha256']:
        return original
    if digest != patch['original_sha256']:
        raise ValueError('tokenizer source differs from the checked 0.1.7 wheel')
    text = original.decode('utf-8')
    for change in patch['replacements']:
        if text.count(change['old']) != 1:
            raise ValueError('patch context is not unique')
        text = text.replace(change['old'], change['new'])
    modified = text.encode('utf-8')
    if hashlib.sha256(modified).hexdigest() != patch['modified_sha256']:
        raise ValueError('modified tokenizer does not match the reviewed patch')
    return modified


def prepare_environment(root, lock, lock_sha, timeout):
    destination = common.safe_path(root, ENVIRONMENT)
    owner = destination / 'emergmesh-bootstrap-owner.json'
    if destination.exists():
        if not owner.is_file() or owner.is_symlink() or json.loads(owner.read_text()).get('lock_sha256') != lock_sha:
            raise ValueError('refuse to change an unowned or differently locked environment')
    else:
        destination.mkdir(parents=True)
        common.atomic_json(owner, {'schema': SCHEMA, 'lock_sha256': lock_sha})
    if shutil.disk_usage(root).free < lock['disk']['environment_free_bytes_policy']:
        raise OSError('less than the recorded 12-GiB environment staging policy; expand/free the isolated target first')
    environment = child_environment(root)
    common.emit('environment_create', path=str(destination), model_load=False, gpu_actions=False)
    run_child([sys.executable, '-I', '-B', '-m', 'venv', str(destination)], root=root,
              environment=environment, log_name='venv.log', timeout=60)
    python = str(destination / 'bin/python')
    req = common.safe_path(root, STATE + '/requirements.lock.txt')
    req.write_text(requirements(lock), encoding='utf-8')
    common.emit('package_install_start', package_count=len(lock['packages']),
                compressed_download_bytes=lock['disk']['package_download_bytes'],
                no_cache=True, hashes_required=True)
    run_child([python, '-I', '-B', '-m', 'pip', '--isolated', '--disable-pip-version-check',
               'install', '--no-cache-dir', '--no-index', '--no-deps', '--no-compile', '--require-hashes',
               '--only-binary=:all:', '--report', str(common.safe_path(root, STATE + '/installed-report.json')),
               '-r', str(req)], root=root, environment=environment, log_name='install.log', timeout=timeout)
    run_child([python, '-I', '-B', '-m', 'pip', '--isolated', '--disable-pip-version-check', 'check'],
              root=root, environment=environment, log_name='pip-check.log', timeout=60)
    target = common.safe_path(destination, 'lib/python3.12/site-packages/' + lock['patch']['file'])
    original = target.read_bytes()
    modified = patch_text(original, lock['patch'])
    if modified != original:
        backup = common.safe_path(root, STATE + '/tokenizer.original.py')
        if backup.exists() and common.digest(backup) != lock['patch']['original_sha256']:
            raise ValueError('existing original-source evidence differs')
        backup.write_bytes(original)
        target.write_bytes(modified)
    common.atomic_json(common.safe_path(root, STATE + '/source-patch.json'), lock['patch'])
    verify_environment(root, lock)
    common.emit('environment_prepared', variant=lock['patch']['variant'], actual_import_verified=False,
                actual_model_load_verified=False, actual_cuda_execution_verified=False)


def verify_environment(root, lock):
    python = common.safe_path(root, ENVIRONMENT) / 'bin/python'
    code = ('import importlib.metadata as m,json,sys; '
            'print(json.dumps({"prefix":sys.prefix,"python":list(sys.version_info[:2]),'
            '"versions":{d.metadata["Name"].lower().replace("_","-"):d.version for d in m.distributions()}}))')
    result = subprocess.run([str(python), '-I', '-B', '-c', code], text=True, capture_output=True,
                            check=True, timeout=30, cwd=root, env=child_environment(root))
    found = json.loads(result.stdout)
    if found['prefix'] != str(root / ENVIRONMENT) or found['python'] != [3, 12]:
        raise ValueError('environment identity mismatch')
    for item in lock['packages']:
        if found['versions'].get(item['name'].lower().replace('_', '-')) != item['version']:
            raise ValueError('installed version differs from lock: ' + item['name'])
    source = common.safe_path(root, ENVIRONMENT + '/lib/python3.12/site-packages/' + lock['patch']['file'])
    if common.digest(source) != lock['patch']['modified_sha256']:
        raise ValueError('reviewed tokenizer patch is absent or changed')
    common.atomic_json(common.safe_path(root, STATE + '/installed-versions.json'), found)
    return found


def prepare_models(root, lock, seconds):
    missing = sum(item['size'] for item in lock['assets'] if not common.checked_file(root, item))
    if shutil.disk_usage(root).free < missing + lock['disk']['model_reserve_bytes_policy']:
        raise OSError('insufficient free disk for selected assets and reserve')
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), common.PublicModelRedirect(),
                                        urllib.request.HTTPSHandler(context=ssl.create_default_context()))
    deadline = common.Deadline(seconds)
    for item in lock['assets']:
        common.emit('model_asset_start', file=item['path'], bytes=item['size'])
        status = common.download(root, item, opener, deadline)
        common.emit('model_asset_complete', file=item['path'], status=status, sha256=item['sha256'])
    # Upstream passes model_dir as cache_dir for its auxiliary Cangjie lookup.
    # Populate only this checked local cache entry; no hub API is invoked here.
    item = next(a for a in lock['assets'] if a['path'] == 'Cangjie5_TC.json')
    prefix = MODEL_DIR + '/models--ResembleAI--chatterbox'
    cached = common.safe_path(root, prefix + '/snapshots/' + REVISION + '/Cangjie5_TC.json')
    cached.parent.mkdir(parents=True, exist_ok=True)
    if cached.exists() and common.digest(cached) != item['sha256']:
        raise ValueError('existing auxiliary cache entry differs')
    if not cached.exists():
        shutil.copyfile(common.safe_path(root, item['destination']), cached)
    ref = common.safe_path(root, prefix + '/refs/main')
    ref.parent.mkdir(parents=True, exist_ok=True)
    if ref.exists() and ref.read_text().strip() != REVISION:
        raise ValueError('auxiliary cache points to another revision')
    ref.write_text(REVISION, encoding='ascii')
    config = {'backend': 'chatterbox', 'model_path': str(root / MODEL_DIR), 'device': 'cuda:0',
              't3_model': 'v2', 'provisioning_variant': lock['patch']['variant']}
    common.atomic_json(common.safe_path(root, STATE + '/tts-config.json'), config)
    common.emit('models_prepared', default_conditioning_only=True, voice_clone_input=False,
                actual_model_load_verified=False, config=str(root / STATE / 'tts-config.json'))


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=('plan', 'env', 'models', 'verify', 'all'))
    parser.add_argument('--lock', type=Path, default=LOCK)
    parser.add_argument('--max-seconds', type=int, default=3600)
    args = parser.parse_args(argv)
    if not 30 <= args.max_seconds <= 7200:
        parser.error('max-seconds must be 30..7200')
    lock, lock_sha = load_lock(args.lock)
    common.emit('plan', lock_sha256=lock_sha, target=str(ROOT), environment=ENVIRONMENT,
                model_revision=REVISION, package_count=len(lock['packages']), disk=lock['disk'],
                variant=lock['patch']['variant'], commands_do_not_load_models=True,
                capabilities=lock['capabilities'])
    if args.command == 'plan':
        return 0
    with installation(ROOT):
        if args.command in ('env', 'all'):
            prepare_environment(ROOT, lock, lock_sha, args.max_seconds)
        if args.command in ('models', 'all'):
            prepare_models(ROOT, lock, args.max_seconds)
        if args.command in ('verify', 'all'):
            verify_environment(ROOT, lock)
            if not all(common.checked_file(ROOT, item) for item in lock['assets']):
                raise ValueError('selected model asset integrity is incomplete')
        common.atomic_json(common.safe_path(ROOT, STATE + '/last-operation.json'),
                           {'command': args.command, 'completed_at_utc': common.utc(),
                            'lock_sha256': lock_sha, 'actual_model_load_verified': False})
    common.emit('completed', command=args.command, actual_model_load_verified=False)
    return 0


if __name__ == '__main__':
    try:
        raise SystemExit(main())
    except (OSError, ValueError, RuntimeError, KeyError, subprocess.SubprocessError) as error:
        common.emit('failed', error_type=type(error).__name__, detail=str(error), actual_model_load_verified=False)
        raise SystemExit(1)
