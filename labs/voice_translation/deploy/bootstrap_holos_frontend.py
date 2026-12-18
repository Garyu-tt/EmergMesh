"""Pinned offline Ukrainian text frontend provision; no old-env pip or GPU load.

env/models/all prepare only the owned R02 paths. smoke explicitly loads the
CPU text models; benchmark explicitly invokes the separate approved-voice TTS
runner. Neither runtime entry point downloads resources or installs packages.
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
import ssl
import subprocess
import sys
import urllib.parse
import urllib.request

try:
    from . import bootstrap_holos as base
except ImportError:
    import bootstrap_holos as base

common = base.common
ROOT = base.ROOT
ENVIRONMENT = 'envs/holos-text-frontend'
SITE = ENVIRONMENT + '/site'
STATE = '.bootstrap/holos-text-frontend'
RESOURCE_DIR = 'models/holos-frontend/stanza'
LOCK = Path(__file__).with_name('holos-frontend-lock.json')
SCHEMA = 'emergmesh.holos-frontend-bootstrap.v1'
VARIANT = 'offline_stanza_uk_cpu_torch_package_accentor_v1'
BASE_LOCK_SHA256 = '541cffa009dfac0a651959ee7c6d0016db3ced839ea5f8a5326a18d38bc9a72b'
STANZA_REVISION = 'ca515bd4943d75c6c94d2e93e04b142cb092669d'
STRESS_REVISION = 'd5b37ea0abe9711930d9c3b0b13edec5a0675512'
ACCENTOR_REVISION = '3dff5ecd2ac91e879086c0e2a7f1ce079603c9f1'
PACKAGES = {'stanza': '1.10.1', 'emoji': '2.14.1', 'marisa-trie': '1.3.0',
            'protobuf': '5.29.4', 'six': '1.17.0', 'networkx': '3.4.2', 'tqdm': '4.67.1'}
MODEL_PATHS = {'models/tokenize/iu.pt', 'models/mwt/iu.pt', 'models/pos/iu_charlm.pt',
               'models/pos/iu_nocharlm.pt', 'models/pretrain/conll17.pt',
               'models/forward_charlm/conll17.pt', 'models/backward_charlm/conll17.pt'}
DEFAULT_PATHS = MODEL_PATHS - {'models/pos/iu_nocharlm.pt'}
FAST_PATHS = MODEL_PATHS - {'models/pos/iu_charlm.pt', 'models/forward_charlm/conll17.pt',
                          'models/backward_charlm/conll17.pt'}


def load_lock(path=LOCK):
    raw = Path(path).read_bytes()
    if len(raw) > 256_000:
        raise ValueError('frontend lock exceeds metadata budget')
    lock = json.loads(raw)
    if (lock.get('schema') != SCHEMA or lock.get('target_root') != str(ROOT)
            or lock.get('environment') != ENVIRONMENT or lock.get('state_dir') != STATE
            or lock.get('base_python') != base.OLD_PYTHON or lock.get('python') != '3.12'
            or lock.get('variant') != VARIANT or lock.get('base_holos_lock_sha256') != BASE_LOCK_SHA256
            or lock.get('stanza_weights_repo') != 'stanfordnlp/stanza-uk'
            or lock.get('stanza_weights_revision') != STANZA_REVISION
            or lock.get('stanza_resources_version') != '1.10.0'
            or lock.get('stress_code_revision') != STRESS_REVISION
            or lock.get('accentor_revision') != ACCENTOR_REVISION):
        raise ValueError('unexpected frontend identity, source or target')
    versions = {p['name'].lower().replace('_', '-'): p['version'] for p in lock['packages']}
    if versions != PACKAGES or len(lock['packages']) != len(PACKAGES):
        raise ValueError('unexpected frontend package selection')
    for item in lock['packages']:
        parsed = urllib.parse.urlsplit(item['url'])
        if (parsed.scheme != 'https' or parsed.hostname != 'files.pythonhosted.org'
                or parsed.query or parsed.fragment or parsed.username or parsed.password
                or not item['filename'].endswith('.whl')
                or item['destination'] != STATE + '/wheels/' + item['filename']):
            raise ValueError('invalid pinned frontend wheel')
    if {a['path'] for a in lock['model_assets']} != MODEL_PATHS or len(lock['model_assets']) != len(MODEL_PATHS):
        raise ValueError('unexpected Stanza assets')
    for item in lock['model_assets']:
        if (item['url'] != 'https://huggingface.co/stanfordnlp/stanza-uk/resolve/' + STANZA_REVISION + '/' + item['path']
                or item['destination'] != RESOURCE_DIR + '/uk/' + item['path'].removeprefix('models/')):
            raise ValueError('unexpected Stanza source/destination')
    resources = lock['resources']
    if (resources['url'] != 'https://raw.githubusercontent.com/stanfordnlp/stanza-resources/f402f269cbea36b6ab7180939408830259219bda/resources_1.10.0.json'
            or resources['destination'] != RESOURCE_DIR + '/resources.json'):
        raise ValueError('unexpected Stanza resource map')
    expected_source = {
        **{'stress/' + p: ('stress', p) for p in (
            'ukrainian_word_stress/__init__.py', 'ukrainian_word_stress/stressify_.py',
            'ukrainian_word_stress/mutable_text.py', 'ukrainian_word_stress/tags.py',
            'ukrainian_word_stress/version.py', 'LICENSE')},
        'stress/dictionary': ('stress', 'ukrainian_word_stress/data/stress.trie'),
        'accentor/ukrainian_accentor/__init__.py': ('accentor', 'ukrainian_accentor/__init__.py'),
        'accentor/LICENSE': ('accentor', 'LICENSE'),
        'accentor/model': ('accentor', 'ukrainian_accentor/accentor-lite.pt'),
    }
    if {a['path'] for a in lock['source_files']} != set(expected_source) or len(lock['source_files']) != len(expected_source):
        raise ValueError('unexpected stress/accentor source selection')
    for item in lock['source_files']:
        group, remote = expected_source[item['path']]
        repo, revision = (('patriotyk/ukrainian-word-stress', STRESS_REVISION) if group == 'stress'
                          else ('egorsmkv/ukrainian-accentor', ACCENTOR_REVISION))
        destination = ('ukrainian_word_stress' if group == 'stress' else 'ukrainian_accentor') + '/LICENSE' if remote == 'LICENSE' else remote
        if (item['url'] != 'https://raw.githubusercontent.com/' + repo + '/' + revision + '/' + remote
                or item['destination'] != SITE + '/' + destination):
            raise ValueError('unexpected pinned source file')
    docs = lock['documents']
    if (len(docs) != 1 or docs[0]['destination'] != RESOURCE_DIR + '/model-card.md'
            or docs[0]['url'] != 'https://huggingface.co/stanfordnlp/stanza-uk/resolve/' + STANZA_REVISION + '/README.md'):
        raise ValueError('unexpected model license/card document')
    if set(lock['profiles']) != {'official_default', 'cpu_fast_candidate'}:
        raise ValueError('unexpected frontend profile')
    for profile, paths, pos in [('official_default', DEFAULT_PATHS, 'iu_charlm'),
                               ('cpu_fast_candidate', FAST_PATHS, 'iu_nocharlm')]:
        selected = lock['profiles'][profile]
        if (set(selected['assets']) != paths or len(selected['assets']) != len(paths)
                or selected['processors'] != {'tokenize': 'iu', 'mwt': 'iu', 'pos': pos}):
            raise ValueError('frontend profile changes the reviewed dependency graph')
    destinations = set()
    for item in lock['packages'] + lock['source_files'] + lock['model_assets'] + docs + [resources]:
        if (type(item['size']) is not int or not 0 < item['size'] < 200_000_000
                or not re.fullmatch(r'[a-f0-9]{64}', item['sha256'])
                or item['destination'] in destinations):
            raise ValueError('invalid or duplicate pinned file')
        common.safe_path(ROOT, item['destination'])
        destinations.add(item['destination'])
    return lock, hashlib.sha256(raw).hexdigest()


def model_files(lock, profile):
    if profile not in lock['profiles']:
        raise ValueError('unknown frontend profile')
    chosen = set(lock['profiles'][profile]['assets'])
    return [lock['resources'], *lock['documents'],
            *(item for item in lock['model_assets'] if item['path'] in chosen)]


def verify_local_assets(root, lock, profile, *, packages=False):
    """All checks are local and precede imports/model constructors."""
    needed = [*lock['source_files'], *model_files(lock, profile)]
    if packages:
        needed.extend(lock['packages'])
    for item in needed:
        if not common.checked_file(root, item):
            raise ValueError('missing or changed locked frontend resource: ' + item['destination'])
    return len(needed)


def verify_base(root):
    lock, digest = base.load_lock()
    if digest != BASE_LOCK_SHA256:
        raise ValueError('base Holos lock changed; review frontend compatibility first')
    owner = common.safe_path(root, base.ENVIRONMENT + '/emergmesh-bootstrap-owner.json')
    if not owner.is_file() or owner.is_symlink() or json.loads(owner.read_text()).get('lock_sha256') != digest:
        raise ValueError('the checked base Holos overlay must be provisioned first')
    for item in lock['packages']:
        if not common.checked_file(root, item):
            raise ValueError('base wheel integrity incomplete')
        base.unpack_wheel(common.safe_path(root, item['destination']), root / base.SITE, verify_only=True)
    for item in lock['frontend']:
        if not common.checked_file(root, item):
            raise ValueError('base IPA source integrity incomplete')
    return lock


def child_environment(root, *, gpu=False):
    result = dict(os.environ)
    for key in list(result):
        if key.startswith(('PIP_', 'PYTHON', 'STANZA_')) or key in (
                'LD_PRELOAD', 'LD_LIBRARY_PATH', 'HF_TOKEN', 'HUGGING_FACE_HUB_TOKEN', 'HF_ENDPOINT'):
            result.pop(key, None)
    cache = common.safe_path(root, STATE + '/cache')
    cache.mkdir(parents=True, exist_ok=True)
    result.update(HF_HUB_OFFLINE='1', TRANSFORMERS_OFFLINE='1', HF_HUB_DISABLE_TELEMETRY='1',
                  HF_HOME=str(cache / 'hf'), TORCH_HOME=str(cache / 'torch'), XDG_CACHE_HOME=str(cache),
                  STANZA_RESOURCES_DIR=str(root / RESOURCE_DIR), NUMBA_CACHE_DIR=str(cache / 'numba'),
                  PYTHONDONTWRITEBYTECODE='1', OMP_NUM_THREADS='2', MKL_NUM_THREADS='2', OPENBLAS_NUM_THREADS='2')
    if not gpu:
        result['CUDA_VISIBLE_DEVICES'] = ''
    return result


PREFLIGHT = r'''
import sys, json, importlib, importlib.metadata as m
front, base_site, lock_path, base_lock_path = sys.argv[1:5]
sys.path[:0] = [front, base_site]
lock = json.load(open(lock_path)); base_lock = json.load(open(base_lock_path))
if sys.version_info[:2] != (3,12): raise ValueError('requires Python3.12')
versions = dict(base_lock['borrowed_packages'])
versions.update({p['name']:p['version'] for p in base_lock['packages']})
versions.update({p['name']:p['version'] for p in lock['packages']})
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
modules = {n:importlib.import_module(n) for n in ('torch','stanza','marisa_trie','numpy','scipy','six','ipa_uk')}
assert hasattr(modules['stanza'],'DownloadMethod') and modules['stanza'].DownloadMethod.NONE is not None
assert 'ukrainian_word_stress' not in sys.modules and 'ukrainian_accentor' not in sys.modules
print(json.dumps({'python':sys.version,'base_prefix':sys.prefix,'versions':versions,
 'origins':{n:v.__file__ for n,v in modules.items()},'model_load_verified':False,
 'automatic_stressifier_or_accentor_imported':False,'torch_cuda_build':modules['torch'].version.cuda}))
'''


def preflight(root, lock_path):
    result = subprocess.run([base.OLD_PYTHON, '-I', '-B', '-c', PREFLIGHT,
                             str(root / SITE), str(root / base.SITE), str(lock_path.resolve()), str(base.LOCK.resolve())],
                            cwd=root, env=child_environment(root), capture_output=True, text=True, timeout=180)
    log = common.safe_path(root, STATE + '/import-preflight.log')
    log.parent.mkdir(parents=True, exist_ok=True)
    log.write_text(result.stderr[-32768:] + '\n' + result.stdout[-32768:])
    if result.returncode:
        raise RuntimeError('frontend import/dependency preflight failed; inspect ' + str(log))
    record = json.loads(result.stdout)
    if record['base_prefix'] != '/opt/emergmesh-s2st/venv' or record['torch_cuda_build'] != '11.8':
        raise ValueError('unexpected borrowed runtime')
    common.atomic_json(common.safe_path(root, STATE + '/import-preflight.json'), record)


@contextmanager
def installation(root):
    if (root != ROOT or root.resolve() != ROOT or sys.platform != 'linux'
            or platform.machine() != 'x86_64' or sys.version_info[:2] != (3, 12)):
        raise ValueError('writes require the fixed Linux x86_64 Python3.12 R02 prefix')
    root.mkdir(parents=True, exist_ok=True)
    state = common.safe_path(root, STATE)
    state.mkdir(parents=True, exist_ok=True)
    import fcntl
    with (state / 'bootstrap.lock').open('a') as handle:
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield


def provision(root, lock, lock_sha, lock_path, command, profile, seconds):
    verify_base(root)
    destination = common.safe_path(root, ENVIRONMENT)
    owner = destination / 'emergmesh-bootstrap-owner.json'
    if destination.exists():
        if not owner.is_file() or owner.is_symlink() or json.loads(owner.read_text()).get('lock_sha256') != lock_sha:
            raise ValueError('refuse to change an unowned or differently locked frontend overlay')
    else:
        destination.mkdir(parents=True)
        common.atomic_json(owner, {'schema': SCHEMA, 'lock_sha256': lock_sha})
    if shutil.disk_usage(root).free < 512 * 1024**2:
        raise OSError('at least512MiB free disk required for the selected frontend and reserve')
    deadline = common.Deadline(seconds)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), base.PublicRedirect(),
                                        urllib.request.HTTPSHandler(context=ssl.create_default_context()))
    if command in ('env', 'all'):
        site = common.safe_path(root, SITE)
        site.mkdir(parents=True, exist_ok=True)
        for item in lock['packages']:
            common.download(root, item, opener, deadline)
            base.unpack_wheel(common.safe_path(root, item['destination']), site)
            common.emit('frontend_wheel_ready', name=item['name'], version=item['version'])
        for item in lock['source_files']:
            common.download(root, item, opener, deadline)
        preflight(root, lock_path)
    if command in ('models', 'all'):
        for item in model_files(lock, profile):
            status = common.download(root, item, opener, deadline)
            common.emit('frontend_resource_ready', file=item['destination'], status=status, sha256=item['sha256'])
    common.atomic_json(common.safe_path(root, STATE + '/last-operation.json'),
                       {'command': command, 'profile': profile, 'lock_sha256': lock_sha, 'at_utc': common.utc(),
                        'model_load_verified': False, 'old_environment_modified': False, 'pip_executed': False})


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=('plan', 'env', 'models', 'all', 'verify', 'smoke', 'benchmark'))
    parser.add_argument('--profile', choices=('official_default', 'cpu_fast_candidate'), default='official_default')
    parser.add_argument('--lock', type=Path, default=LOCK)
    parser.add_argument('--max-seconds', type=int, default=1200)
    args, remainder = parser.parse_known_args(argv)
    if remainder and args.command not in ('smoke', 'benchmark'):
        parser.error('unexpected arguments')
    if not 60 <= args.max_seconds <= 3600:
        parser.error('max-seconds must be60..3600')
    lock, lock_sha = load_lock(args.lock)
    common.emit('frontend_plan', lock_sha256=lock_sha, variant=VARIANT, profile=args.profile,
                selected_stanza_weight_bytes=lock['profiles'][args.profile]['weight_bytes'],
                pip_executed=False, model_load_verified=False, languages=['uk'], numeric_verbalization=False)
    if args.command == 'plan':
        return 0
    with installation(ROOT):
        if args.command in ('env', 'models', 'all'):
            provision(ROOT, lock, lock_sha, args.lock, args.command, args.profile, args.max_seconds)
        if args.command in ('verify', 'smoke', 'benchmark'):
            verify_base(ROOT)
            verify_local_assets(ROOT, lock, args.profile, packages=True)
            for item in lock['packages']:
                base.unpack_wheel(common.safe_path(ROOT, item['destination']), ROOT / SITE, verify_only=True)
            preflight(ROOT, args.lock)
        if args.command in ('smoke', 'benchmark'):
            module = 'labs.voice_translation.holos_frontend' if args.command == 'smoke' else 'labs.voice_translation.holos_text_benchmark'
            repo = Path(__file__).resolve().parents[3]
            code = ('import runpy,sys; sys.path[:0]=sys.argv[1:4]; name=sys.argv[4]; '
                    'sys.argv=[name]+sys.argv[5:]; runpy.run_module(name,run_name="__main__")')
            tail = remainder[1:] if remainder[:1] == ['--'] else remainder
            if args.command == 'smoke':
                tail = ['--profile', args.profile, *tail]
            environment = child_environment(ROOT, gpu=args.command == 'benchmark')
            environment['EMERGMESH_HOLOS_FRONTEND_PROFILE'] = args.profile
            result = subprocess.run([base.OLD_PYTHON, '-I', '-B', '-c', code,
                        str(ROOT / SITE), str(ROOT / base.SITE), str(repo), module, *tail],
                        cwd=ROOT, env=environment, timeout=args.max_seconds)
            return result.returncode
    return 0


if __name__ == '__main__':
    try:
        raise SystemExit(main())
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as exc:
        common.emit('frontend_failed', error_type=type(exc).__name__, detail=str(exc)[:2048], model_load_verified=False)
        raise SystemExit(1)
