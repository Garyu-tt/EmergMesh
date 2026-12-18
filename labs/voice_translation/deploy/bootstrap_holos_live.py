"""Prepare only a small owned HTTP overlay, then exec the isolated Holos worker.

Base Holos and Ukrainian frontend provisioning are separate prerequisites.
No pip, service mutation, model download or GPU model load happens in env/verify.
serve is an explicit foreground process for the operator's service supervisor.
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
import ssl
import subprocess
import sys
import urllib.parse
import urllib.request

try:
    from . import bootstrap_holos_frontend as frontend
except ImportError:
    import bootstrap_holos_frontend as frontend

base, common = frontend.base, frontend.common
ROOT = base.ROOT
ENVIRONMENT = 'envs/holos-live-http'
SITE = ENVIRONMENT + '/site'
STATE = '.bootstrap/holos-live-http'
SCHEMA = 'emergmesh.holos-live-http.v1'
LOCK = Path(__file__).with_name('holos-live-http-lock.json')
FRONTEND_SHA256 = '724821208b1fc7801058b8f6e2dc2b4007213437e65496cd88c0dfa342a8c19d'
VERSIONS = {'aiohappyeyeballs': '2.7.1', 'aiohttp': '3.14.5', 'aiosignal': '1.4.0',
            'attrs': '26.1.0', 'frozenlist': '1.8.0', 'multidict': '7.3.0',
            'propcache': '0.5.4', 'yarl': '1.25.1'}


def load_lock(path=LOCK):
    with Path(path).open('rb') as stream:
        raw = stream.read(64001)
    if len(raw) > 64000:
        raise ValueError('oversized Holos HTTP lock')
    lock = json.loads(raw)
    if (lock.get('schema') != SCHEMA or lock.get('target_root') != str(ROOT)
            or lock.get('environment') != ENVIRONMENT or lock.get('state_dir') != STATE
            or lock.get('python') != '3.12' or lock.get('base_python') != base.OLD_PYTHON
            or lock.get('frontend_lock_sha256') != FRONTEND_SHA256
            or lock.get('base_holos_lock_sha256') != frontend.BASE_LOCK_SHA256):
        raise ValueError('unexpected Holos HTTP overlay identity')
    packages = lock['packages']
    if len(packages) != len(VERSIONS) or {p['name']: p['version'] for p in packages} != VERSIONS:
        raise ValueError('unexpected Holos HTTP dependency selection')
    for item in packages:
        parsed = urllib.parse.urlsplit(item['url'])
        if (parsed.scheme != 'https' or parsed.hostname != 'files.pythonhosted.org'
                or parsed.username or parsed.password or parsed.query or parsed.fragment
                or not item['filename'].endswith('.whl')
                or item['filename'] != parsed.path.rsplit('/', 1)[-1]
                or item['destination'] != STATE + '/wheels/' + item['filename']
                or type(item['size']) is not int or not 1 <= item['size'] <= 10_000_000
                or not re.fullmatch('[a-f0-9]{64}', item['sha256'])):
            raise ValueError('invalid pinned HTTP package')
        common.safe_path(ROOT, item['destination'])
    return lock, hashlib.sha256(raw).hexdigest()


@contextmanager
def installation():
    if (ROOT.resolve() != ROOT or sys.platform != 'linux' or platform.machine() != 'x86_64'
            or sys.version_info[:2] != (3, 12)):
        raise ValueError('writes require the fixed Linux x86_64 Python3.12 R02 prefix')
    state = common.safe_path(ROOT, STATE)
    state.mkdir(parents=True, exist_ok=True)
    import fcntl
    with (state / 'bootstrap.lock').open('a') as handle:
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield


def verify_components(profile):
    base_lock = frontend.verify_base(ROOT)
    front_lock, front_sha = frontend.load_lock()
    if front_sha != FRONTEND_SHA256:
        raise ValueError('reviewed Ukrainian frontend lock changed')
    owner = common.safe_path(ROOT, frontend.ENVIRONMENT + '/emergmesh-bootstrap-owner.json')
    if (not owner.is_file() or owner.is_symlink()
            or json.loads(owner.read_text()).get('lock_sha256') != front_sha):
        raise ValueError('prepare the owned Ukrainian frontend before Holos live')
    frontend.verify_local_assets(ROOT, front_lock, profile, packages=True)
    for item in front_lock['packages']:
        base.unpack_wheel(common.safe_path(ROOT, item['destination']), ROOT / frontend.SITE, verify_only=True)
    for item in base_lock['assets']:
        if not common.checked_file(ROOT, item):
            raise ValueError('missing or changed locked Holos weight/card')
    return front_lock


def verify_http(lock, digest):
    owner = common.safe_path(ROOT, ENVIRONMENT + '/emergmesh-bootstrap-owner.json')
    if (not owner.is_file() or owner.is_symlink()
            or json.loads(owner.read_text()).get('lock_sha256') != digest):
        raise ValueError('the owned HTTP overlay is missing or differently locked')
    for item in lock['packages']:
        if not common.checked_file(ROOT, item):
            raise ValueError('missing or changed pinned HTTP wheel')
        base.unpack_wheel(common.safe_path(ROOT, item['destination']), ROOT / SITE, verify_only=True)


def environment(profile, *, gpu):
    result = frontend.child_environment(ROOT, gpu=gpu)
    result.pop('HF_TOKEN_PATH', None)
    result['EMERGMESH_HOLOS_FRONTEND_PROFILE'] = profile
    # Caches belong to this isolated process, not the old interpreter's prefix.
    cache = common.safe_path(ROOT, STATE + '/cache')
    cache.mkdir(parents=True, exist_ok=True)
    result.update(XDG_CACHE_HOME=str(cache), HF_HOME=str(cache / 'hf'),
                  TORCH_HOME=str(cache / 'torch'), NUMBA_CACHE_DIR=str(cache / 'numba'))
    if not gpu:
        result.pop('EMERGMESH_TTS_TOKEN', None)
    return result


PREFLIGHT = r'''
import importlib, importlib.metadata as m, json, sys
http, front, scientific, repo, lock_path = sys.argv[1:6]
sys.path[:0] = [http, front, scientific, repo]
from labs.voice_translation.deploy import bootstrap_holos_live as deploy
lock, _ = deploy.load_lock(lock_path)
base_lock, _ = deploy.base.load_lock(); front_lock, _ = deploy.frontend.load_lock()
versions = dict(base_lock['borrowed_packages'])
for selection in (base_lock, front_lock, lock):
    versions.update({p['name']:p['version'] for p in selection['packages']})
from packaging.requirements import Requirement
from packaging.markers import default_environment
env = default_environment(); env['extra'] = ''
for name, wanted in versions.items():
    if m.version(name) != wanted: raise ValueError('version mismatch: '+name)
    for declaration in m.requires(name) or []:
        req = Requirement(declaration)
        if req.marker and not req.marker.evaluate(env): continue
        if req.specifier and m.version(req.name) not in req.specifier:
            raise ValueError('dependency mismatch: '+name+' requires '+str(req))
modules = {name:importlib.import_module(name) for name in
           ('torch','torchaudio','aiohttp','stanza','marisa_trie','labs.voice_translation.holos_live','labs.voice_translation.tts_worker')}
from pathlib import Path
if not Path(modules['aiohttp'].__file__).resolve().is_relative_to(Path(http)):
    raise ValueError('HTTP dependency came from outside the owned overlay')
if modules['torch'].cuda.is_initialized(): raise ValueError('CPU preflight unexpectedly initialized CUDA')
print(json.dumps({'python':sys.version,'base_prefix':sys.prefix,'versions':versions,
 'origins':{name:value.__file__ for name,value in modules.items()},
 'model_load_verified':False,'cuda_initialized':False,'profiles_created':0}))
'''


def preflight(lock_path, profile):
    repo = Path(__file__).resolve().parents[3]
    command = [base.OLD_PYTHON, '-I', '-B', '-c', PREFLIGHT,
               str(ROOT / SITE), str(ROOT / frontend.SITE), str(ROOT / base.SITE),
               str(repo), str(lock_path.resolve())]
    result = subprocess.run(command, cwd=ROOT, env=environment(profile, gpu=False),
                            capture_output=True, text=True, timeout=180)
    log = common.safe_path(ROOT, STATE + '/import-preflight.log')
    log.parent.mkdir(parents=True, exist_ok=True)
    log.write_text(result.stderr[-32768:] + '\n' + result.stdout[-32768:])
    if result.returncode:
        raise RuntimeError('Holos HTTP/CPU import preflight failed; inspect ' + str(log))
    record = json.loads(result.stdout)
    if record['base_prefix'] != '/opt/emergmesh-s2st/venv':
        raise ValueError('unexpected borrowed runtime prefix')
    common.atomic_json(common.safe_path(ROOT, STATE + '/import-preflight.json'), record)


def launch_command(repo, remainder):
    code = ('import runpy,sys; sys.path[:0]=sys.argv[1:5]; '
            'sys.argv=["holos_live"]+sys.argv[5:]; '
            'runpy.run_module("labs.voice_translation.holos_live",run_name="__main__")')
    return [base.OLD_PYTHON, '-I', '-B', '-c', code, str(ROOT / SITE),
            str(ROOT / frontend.SITE), str(ROOT / base.SITE), str(repo), *remainder]


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=('plan', 'env', 'verify', 'serve'))
    parser.add_argument('--profile', choices=('official_default', 'cpu_fast_candidate'), default='official_default')
    parser.add_argument('--lock', type=Path, default=LOCK)
    parser.add_argument('--max-seconds', type=int, default=300)
    args, remainder = parser.parse_known_args(argv)
    if remainder and args.command != 'serve':
        parser.error('unexpected arguments')
    if not 60 <= args.max_seconds <= 1800:
        parser.error('max-seconds must be 60..1800')
    lock, digest = load_lock(args.lock)
    common.emit('holos_live_plan', lock_sha256=digest, profile=args.profile,
                package_bytes=sum(item['size'] for item in lock['packages']),
                model_downloads=False, pip_executed=False, model_load_verified=False,
                mandatory_runtime_voice_profile=True, languages=['uk'])
    if args.command == 'plan':
        return 0
    with installation():
        verify_components(args.profile)
        if args.command == 'env':
            folder = common.safe_path(ROOT, ENVIRONMENT)
            owner = folder / 'emergmesh-bootstrap-owner.json'
            if folder.exists():
                if (not owner.is_file() or owner.is_symlink()
                        or json.loads(owner.read_text()).get('lock_sha256') != digest):
                    raise ValueError('refuse to change an unowned or differently locked HTTP overlay')
            else:
                folder.mkdir(parents=True)
                common.atomic_json(owner, {'schema': SCHEMA, 'lock_sha256': digest})
            site = common.safe_path(ROOT, SITE)
            site.mkdir(parents=True, exist_ok=True)
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), base.PublicRedirect(),
                urllib.request.HTTPSHandler(context=ssl.create_default_context()))
            deadline = common.Deadline(args.max_seconds)
            for item in lock['packages']:
                common.download(ROOT, item, opener, deadline)
                base.unpack_wheel(common.safe_path(ROOT, item['destination']), site)
        verify_http(lock, digest)
        preflight(args.lock, args.profile)
    if args.command == 'serve':
        tail = remainder[1:] if remainder[:1] == ['--'] else remainder
        repo = Path(__file__).resolve().parents[3]
        command = launch_command(repo, tail)
        # Exec replaces the wrapper, preserving the service supervisor's signal,
        # resource and native-call ownership. No parent watchdog kills a worker.
        os.execve(base.OLD_PYTHON, command, environment(args.profile, gpu=True))
    return 0


if __name__ == '__main__':
    try:
        raise SystemExit(main())
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        common.emit('holos_live_bootstrap_failed', error_type=type(error).__name__, detail=str(error)[:2048])
        raise SystemExit(1)
