"""Pinned Holos Torch overlay; borrows old Torch read-only, never runs old pip.

plan is read-only. env/models/all provision only the owned R02 prefix and do
not load models or expose GPUs. benchmark is an explicit, separate command.
Only selected public weights are fetched; upstream preset voices are excluded.
"""
from __future__ import annotations

import argparse
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import platform
import re
import shutil
import ssl
import stat
import subprocess
import sys
import urllib.parse
import urllib.request
import zipfile

try:
    from . import fetch_runtime_models as common
except ImportError:
    import fetch_runtime_models as common


ROOT = Path('/opt/emergmesh-speech/r02')
ENVIRONMENT = 'envs/holos-torch'
SITE = ENVIRONMENT + '/site'
STATE = '.bootstrap/holos-torch'
MODEL_DIR = 'models/holos-torch'
OLD_PYTHON = '/opt/emergmesh-s2st/venv/bin/python'
LOCK = Path(__file__).with_name('holos-torch-lock.json')
SCHEMA = 'emergmesh.holos-bootstrap.v1'
REVISION = '5d40fbaa99e55ebd3359a161bc86728ffdbd5c5f'
IPA_REVISION = '3faf05ec50fd4880965b6c76f8e479a4f82117f5'
BORROWED = {'torch': '2.7.1+cu118', 'torchaudio': '2.7.1+cu118',
            'transformers': '4.53.3', 'huggingface-hub': '0.36.2'}
SOURCES = {'holos.pt', 'voice_encoder.pt', 'README.md', 'LICENSE'}


def load_lock(path=LOCK):
    raw = Path(path).read_bytes()
    if len(raw) > 256_000:
        raise ValueError('oversized lock')
    value = json.loads(raw)
    if (value.get('schema') != SCHEMA or value.get('target_root') != str(ROOT)
            or value.get('base_python') != OLD_PYTHON or value.get('borrowed_packages') != BORROWED
            or value.get('environment') != ENVIRONMENT or value.get('model_dir') != MODEL_DIR
            or value.get('model_revision') != REVISION or value.get('model_repo') != 'patriotyk/HolosTTS'
            or value.get('python') != '3.12'):
        raise ValueError('unexpected bootstrap identity')
    packages, destinations, names = value['packages'], set(), set()
    if not 3 <= len(packages) <= 40:
        raise ValueError('unexpected overlay package count')
    for item in packages:
        name = item['name'].lower().replace('_', '-')
        parsed = urllib.parse.urlsplit(item['url'])
        if (name in names or name in BORROWED or parsed.hostname != 'files.pythonhosted.org'
                or parsed.scheme != 'https' or parsed.query or parsed.fragment
                or parsed.username or parsed.password or not item['filename'].endswith('.whl')
                or item['destination'] != STATE + '/wheels/' + item['filename']):
            raise ValueError('invalid pinned wheel or attempted base-runtime replacement')
        names.add(name)
    pinned = {item['name'].lower().replace('_', '-'): item['version'] for item in packages}
    for name, version in {'holos-tts': '0.4', 'numpy': '2.2.6', 'scipy': '1.15.3',
                          'librosa': '0.11.0', 'numba': '0.61.2', 'llvmlite': '0.44.0'}.items():
        if pinned.get(name) != version:
            raise ValueError('unexpected compatibility pin: ' + name)
    if {a['path'] for a in value['assets']} != SOURCES:
        raise ValueError('selected weights/cards differ; preset voices are not permitted')
    for item in value['assets']:
        if (item['url'] != 'https://huggingface.co/patriotyk/HolosTTS/resolve/' + REVISION + '/' + item['path']
                or item['destination'] != MODEL_DIR + '/' + item['path']):
            raise ValueError('unapproved model URL or destination')
    expected_frontend = {
        'ipa_uk/__init__.py': 'ipa_uk/__init__.py',
        'ipa_uk/LICENSE': 'LICENSE',
    }
    if {item['path'] for item in value['frontend']} != set(expected_frontend):
        raise ValueError('unexpected frontend source selection')
    for item in value['frontend']:
        expected = 'https://raw.githubusercontent.com/patriotyk/ipa-uk/' + IPA_REVISION + '/' + expected_frontend[item['path']]
        if item['url'] != expected or item['destination'] != SITE + '/' + item['path']:
            raise ValueError('unapproved frontend source')
    for item in packages + value['assets'] + value['frontend']:
        if (not re.fullmatch(r'[a-f0-9]{64}', item['sha256'])
                or type(item['size']) is not int or not 0 < item['size'] < 700_000_000
                or item['destination'] in destinations):
            raise ValueError('invalid checksum, size or duplicate destination')
        common.safe_path(ROOT, item['destination'])
        destinations.add(item['destination'])
    return value, hashlib.sha256(raw).hexdigest()


class PublicRedirect(common.PublicModelRedirect):
    def redirect_request(self, request, fp, code, message, headers, new_url):
        parsed = urllib.parse.urlsplit(new_url)
        if (parsed.scheme == 'https' and parsed.hostname in ('files.pythonhosted.org', 'raw.githubusercontent.com')
                and not parsed.username and not parsed.password):
            return urllib.request.HTTPRedirectHandler.redirect_request(self, request, fp, code, message, headers, new_url)
        return super().redirect_request(request, fp, code, message, headers, new_url)


def unpack_wheel(wheel: Path, site: Path, *, verify_only=False):
    """Install importable files only; do not execute setup, .pth or wheel scripts."""
    total = 0
    with zipfile.ZipFile(wheel) as archive:
        if len(archive.infolist()) > 12000:
            raise ValueError('wheel file count exceeds budget')
        for item in archive.infolist():
            name = PurePosixPath(item.filename)
            if (name.is_absolute() or '..' in name.parts or '\\' in item.filename
                    or stat.S_ISLNK(item.external_attr >> 16) or item.filename.endswith('.pth')):
                raise ValueError('unsafe wheel member')
            if item.is_dir():
                continue
            # Only numba's optional CLI script is outside purelib/platlib.
            if any(part.endswith('.data') for part in name.parts):
                if item.filename != 'numba-0.61.2.data/scripts/numba':
                    raise ValueError('unreviewed wheel data scheme')
                continue
            total += item.file_size
            if total > 250_000_000:
                raise ValueError('wheel expansion exceeds budget')
            destination = common.safe_path(site, item.filename)
            data = archive.read(item)
            if not verify_only:
                destination.parent.mkdir(parents=True, exist_ok=True)
            if destination.exists():
                if destination.read_bytes() != data:
                    raise ValueError('existing overlay member differs: ' + item.filename)
            else:
                if verify_only:
                    raise ValueError('missing installed overlay member: ' + item.filename)
                with destination.open('xb') as handle:
                    handle.write(data)
                destination.chmod(0o644)


def child_environment(root, *, gpu=False):
    result = dict(os.environ)
    for key in list(result):
        if key.startswith(('PIP_', 'PYTHON')) or key in ('LD_PRELOAD', 'LD_LIBRARY_PATH', 'HF_TOKEN', 'HUGGING_FACE_HUB_TOKEN'):
            result.pop(key, None)
    cache = common.safe_path(root, STATE + '/cache')
    cache.mkdir(parents=True, exist_ok=True)
    result.update(HF_HUB_OFFLINE='1', TRANSFORMERS_OFFLINE='1', HF_HUB_DISABLE_TELEMETRY='1',
                  HF_HOME=str(cache / 'hf'), TORCH_HOME=str(cache / 'torch'),
                  XDG_CACHE_HOME=str(cache), NUMBA_CACHE_DIR=str(cache / 'numba'),
                  MPLCONFIGDIR=str(cache / 'matplotlib'), PYTHONDONTWRITEBYTECODE='1',
                  OMP_NUM_THREADS='2', MKL_NUM_THREADS='2', OPENBLAS_NUM_THREADS='2')
    if not gpu:
        result['CUDA_VISIBLE_DEVICES'] = ''
    return result


PREFLIGHT = r'''
import importlib, importlib.metadata as m, json, os, sys
site, lock_path, use_overlay = sys.argv[1:4]
lock = json.load(open(lock_path))
if sys.version_info[:2] != (3, 12): raise ValueError('requires Python3.12')
if use_overlay == 'yes': sys.path.insert(0, site)
for name, wanted in lock['borrowed_packages'].items():
    if m.version(name) != wanted: raise ValueError('borrowed version differs: '+name)
modules = ['torch', 'torchaudio', 'transformers', 'huggingface_hub']
if use_overlay == 'yes': modules += ['numpy','scipy','librosa','numba','llvmlite','soundfile','sklearn','soxr','holos.models','ipa_uk']
loaded = {name:importlib.import_module(name) for name in modules}
if use_overlay == 'yes':
    from packaging.requirements import Requirement
    from packaging.markers import default_environment
    env = default_environment(); env['extra'] = ''
    for item in lock['packages']:
        if m.version(item['name']) != item['version']: raise ValueError('overlay version differs: '+item['name'])
    for name in [i['name'] for i in lock['packages']] + list(lock['borrowed_packages']):
        for declaration in m.requires(name) or []:
            requirement = Requirement(declaration)
            if requirement.marker and not requirement.marker.evaluate(env): continue
            actual = m.version(requirement.name)
            if requirement.specifier and actual not in requirement.specifier:
                raise ValueError('dependency mismatch: '+name+' needs '+str(requirement))
    import numpy as np, librosa
    x = np.zeros(4800,dtype=np.float32)
    if librosa.resample(x,orig_sr=48000,target_sr=24000).shape != (2400,):
        raise ValueError('local resampler import/execution failed')
    if loaded['ipa_uk'].ipa('Віта́ю!') == '': raise ValueError('IPA frontend returned empty')
print(json.dumps({'python':sys.version,'base_prefix':sys.prefix,'overlay':use_overlay=='yes',
 'versions':{n:m.version(n) for n in list(lock['borrowed_packages'])+[i['name'] for i in lock['packages']] if use_overlay=='yes' or n in lock['borrowed_packages']},
 'module_origins':{k:v.__file__ for k,v in loaded.items()},
 'torch_cuda_build':loaded['torch'].version.cuda,'model_load_verified':False,
 'cuda_visible_devices':os.environ.get('CUDA_VISIBLE_DEVICES')}))
'''


def preflight(root, lock_path, *, overlay):
    result = subprocess.run([OLD_PYTHON, '-I', '-B', '-c', PREFLIGHT,
                             str(root / SITE), str(lock_path.resolve()), 'yes' if overlay else 'no'],
                            cwd=root, env=child_environment(root), text=True, capture_output=True, timeout=180)
    name = 'overlay-preflight' if overlay else 'base-preflight'
    log = common.safe_path(root, STATE + '/' + name + '.log')
    log.parent.mkdir(parents=True, exist_ok=True)
    log.write_text(result.stderr[-32_768:] + '\n' + result.stdout[-32_768:])
    if result.returncode:
        raise RuntimeError('CPU-only import/dependency preflight failed; inspect ' + str(log))
    record = json.loads(result.stdout)
    if not record['base_prefix'].startswith('/opt/emergmesh-s2st/venv') or record['torch_cuda_build'] != '11.8':
        raise ValueError('unexpected borrowed Torch origin/build')
    common.atomic_json(common.safe_path(root, STATE + '/' + name + '.json'), record)
    return record


@contextmanager
def installation(root):
    if (sys.platform != 'linux' or platform.machine() != 'x86_64' or sys.version_info[:2] != (3, 12)
            or root != ROOT or root.resolve() != ROOT):
        raise ValueError('writes require the fixed Linux x86_64 Python3.12 R02 prefix')
    root.mkdir(parents=True, exist_ok=True)
    state = common.safe_path(root, STATE)
    state.mkdir(parents=True, exist_ok=True)
    import fcntl
    with (state / 'bootstrap.lock').open('a') as handle:
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield


def provision(root, lock, lock_sha, lock_path, command, seconds):
    environment = common.safe_path(root, ENVIRONMENT)
    owner = environment / 'emergmesh-bootstrap-owner.json'
    if environment.exists():
        if not owner.is_file() or owner.is_symlink() or json.loads(owner.read_text()).get('lock_sha256') != lock_sha:
            raise ValueError('refuse to change an unowned or differently locked overlay')
    else:
        environment.mkdir(parents=True)
        common.atomic_json(owner, {'schema': SCHEMA, 'lock_sha256': lock_sha})
    if shutil.disk_usage(root).free < 2 * 1024**3:
        raise OSError('at least 2GiB free disk required for the pinned overlay/model and reserve')
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), PublicRedirect(),
                                        urllib.request.HTTPSHandler(context=ssl.create_default_context()))
    deadline = common.Deadline(seconds)
    if command in ('env', 'all'):
        preflight(root, lock_path, overlay=False)
        site = common.safe_path(root, SITE)
        site.mkdir(parents=True, exist_ok=True)
        for item in lock['packages']:
            status = common.download(root, item, opener, deadline)
            unpack_wheel(common.safe_path(root, item['destination']), site)
            common.emit('wheel_ready', name=item['name'], version=item['version'], status=status)
        for item in lock['frontend']:
            common.download(root, item, opener, deadline)
        preflight(root, lock_path, overlay=True)
    if command in ('models', 'all'):
        for item in lock['assets']:
            status = common.download(root, item, opener, deadline)
            common.emit('model_ready', file=item['path'], sha256=item['sha256'], status=status)
    common.atomic_json(common.safe_path(root, STATE + '/last-operation.json'),
                       {'command': command, 'lock_sha256': lock_sha, 'at_utc': common.utc(),
                        'model_load_verified': False, 'old_environment_modified': False})


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=('plan', 'env', 'models', 'all', 'verify', 'benchmark'))
    parser.add_argument('--lock', type=Path, default=LOCK)
    parser.add_argument('--max-seconds', type=int, default=1800)
    args, remainder = parser.parse_known_args(argv)
    if remainder and args.command != 'benchmark':
        parser.error('unexpected arguments')
    if not 60 <= args.max_seconds <= 3600:
        parser.error('max-seconds must be 60..3600')
    lock, lock_sha = load_lock(args.lock)
    common.emit('plan', lock_sha256=lock_sha, environment_mode='read_only_base_with_owned_overlay',
                model_revision=REVISION, disk=lock['disk'], presets_used=False,
                source_revision=lock['source_revision'], model_load_verified=False)
    if args.command == 'plan':
        return 0
    with installation(ROOT):
        if args.command in ('env', 'models', 'all'):
            provision(ROOT, lock, lock_sha, args.lock, args.command, args.max_seconds)
        if args.command in ('verify', 'benchmark'):
            if not all(common.checked_file(ROOT, item) for item in lock['assets'] + lock['frontend'] + lock['packages']):
                raise ValueError('selected source/package/model hash verification incomplete')
            for item in lock['packages']:
                unpack_wheel(common.safe_path(ROOT, item['destination']), ROOT / SITE, verify_only=True)
            preflight(ROOT, args.lock, overlay=True)
        if args.command == 'benchmark':
            repo = Path(__file__).resolve().parents[3]
            code = ('import runpy,sys; sys.path[:0]=[sys.argv[1],sys.argv[2]]; '
                    'sys.argv=["holos_benchmark"]+sys.argv[3:]; '
                    'runpy.run_module("labs.voice_translation.holos_benchmark",run_name="__main__")')
            result = subprocess.run([OLD_PYTHON, '-I', '-B', '-c', code, str(ROOT / SITE), str(repo),
                                     *(remainder[1:] if remainder[:1] == ['--'] else remainder)],
                                    cwd=ROOT, env=child_environment(ROOT, gpu=True), timeout=args.max_seconds)
            return result.returncode
    return 0


if __name__ == '__main__':
    try:
        raise SystemExit(main())
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as exc:
        common.emit('failed', error_type=type(exc).__name__, detail=str(exc)[:2048], model_load_verified=False)
        raise SystemExit(1)
