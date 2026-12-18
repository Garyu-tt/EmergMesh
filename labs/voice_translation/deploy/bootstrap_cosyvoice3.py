#!/usr/bin/env python3
"""Provision one pinned, isolated CosyVoice3 candidate; never load a model.

``plan`` is read-only. Other commands write only under the fixed VM105 R02
prefix. ``all`` installs packages and pinned source, checks imports with no
visible GPU and blocked Python network connections, then fetches selected
weights. A successful import is not a successful load or a Pascal benchmark.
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
import signal
import ssl
import stat
import subprocess
import sys
import sysconfig
import tempfile
import urllib.parse
import urllib.request
import zipfile

if __package__:
    from . import fetch_runtime_models as common
else:
    import fetch_runtime_models as common


ROOT = Path('/opt/emergmesh-speech/r02')
ENVIRONMENT = 'envs/cosyvoice3'
MODEL_DIR = 'models/cosyvoice3'
STATE = '.bootstrap/cosyvoice3'
LOCK = Path(__file__).with_name('cosyvoice3-lock.json')
SCHEMA = 'emergmesh.voice.cosyvoice3-bootstrap.v1'
REVISION = '29e01c4e8d000f4bcd70751be16fa94bf3d85a18'
REPO = 'FunAudioLLM/Fun-CosyVoice3-0.5B-2512'
SOURCES = {
    'cosyvoice': ('QwenAudio/CosyVoice', '06becc8476ae40d1cb9afe8143e7311e650a301c',
                 'sources/cosyvoice3', 'CosyVoice', 'Apache-2.0'),
    'matcha': ('shivammehta25/Matcha-TTS', 'dd9105b34bf2be2230f4aa1e4769fb586a3c824e',
              'sources/matcha-tts', 'Matcha-TTS', 'MIT'),
}
MODEL_FILES = {
    'CosyVoice-BlankEN/config.json', 'CosyVoice-BlankEN/generation_config.json',
    'CosyVoice-BlankEN/merges.txt', 'CosyVoice-BlankEN/model.safetensors',
    'CosyVoice-BlankEN/tokenizer_config.json', 'CosyVoice-BlankEN/vocab.json',
    'README.md', 'campplus.onnx', 'config.json', 'configuration.json',
    'cosyvoice3.yaml', 'flow.pt', 'hift.pt', 'llm.pt', 'speech_tokenizer_v3.onnx',
}
CORE_FILES = {'llm.pt', 'flow.pt', 'hift.pt'}
SOURCE_BUILDS = {'antlr4-python3-runtime': '4.9.3', 'openai-whisper': '20231117',
                 'wget': '3.2', 'pyworld': '0.3.4'}
PACKAGE_HOSTS = {'files.pythonhosted.org', 'download.pytorch.org',
                 'download-r2.pytorch.org', 'aiinfra.pkgs.visualstudio.com'}
CORE_VERSIONS = {'torch': '2.3.1+cu121', 'torchaudio': '2.3.1+cu121',
                 'onnxruntime-gpu': '1.18.0', 'transformers': '4.51.3',
                 'numpy': '1.26.4', 'setuptools': '75.8.2', 'wheel': '0.45.1',
                 'protobuf': '4.25.0', 'nvidia-nvjitlink-cu12': '12.1.105',
                 'nvidia-cudnn-cu12': '8.9.2.26', 'cython': '3.0.12',
                 'pyarrow': '18.1.0', 'pyworld': '0.3.4'}
ORT_SHA256 = '546fbf2dcb7a2830ca69bde0c38665a88a9454e923ebb76bedf85eaed33a6f4a'
OWNER = 'emergmesh-bootstrap-owner.json'
# The pinned archive includes training-example and TensorRT convenience links.
# Plain CosyVoice3 inference imports none of them. Do not materialize links;
# omit exactly these reviewed path/target pairs and record that selection.
COSY_NON_INFERENCE_LINKS = {
    'examples/libritts/cosyvoice2/local': '../cosyvoice/local',
    'examples/libritts/cosyvoice2/path.sh': '../cosyvoice/path.sh',
    'examples/libritts/cosyvoice2/tts_text.json': '../cosyvoice/tts_text.json',
    'examples/libritts/cosyvoice3/local': '../cosyvoice/local',
    'examples/libritts/cosyvoice3/path.sh': '../cosyvoice/path.sh',
    'examples/magicdata-read/cosyvoice/conf': '../../libritts/cosyvoice/conf',
    'examples/magicdata-read/cosyvoice/path.sh': '../../libritts/cosyvoice/path.sh',
    'runtime/triton_trtllm/token2wav_dit.py': 'model_repo/token2wav_dit/1/token2wav_dit.py',
}


def excluded_source_links(prefix):
    expected = SOURCES['cosyvoice'][3] + '-' + SOURCES['cosyvoice'][1] + '/'
    if prefix == expected:
        return COSY_NON_INFERENCE_LINKS
    matcha = SOURCES['matcha'][3] + '-' + SOURCES['matcha'][1] + '/'
    if prefix == matcha:
        # Upstream author's local training dataset, never an inference asset.
        # Omit it; never resolve or read this absolute target on any machine.
        return {'data': '/home/smehta/Projects/Speech-Backbones/Grad-TTS/data'}
    return {}


def canonical(name):
    return re.sub(r'[-_.]+', '-', name).lower()


def valid_integrity(item, maximum):
    return (re.fullmatch(r'[a-f0-9]{64}', item['sha256']) is not None
            and type(item['size']) is int and 0 < item['size'] <= maximum)


def load_lock(path):
    raw = Path(path).read_bytes()
    if len(raw) > 512_000:
        raise ValueError('oversized lock')
    lock = json.loads(raw)
    if (lock.get('schema') != SCHEMA or lock.get('target_root') != str(ROOT)
            or lock.get('environment') != ENVIRONMENT or lock.get('model_dir') != MODEL_DIR
            or lock.get('model_repo') != REPO or lock.get('model_revision') != REVISION
            or lock.get('python') != '3.12' or lock.get('architecture') != 'x86_64'
            or lock.get('source_builds') != SOURCE_BUILDS):
        raise ValueError('unexpected bootstrap identity or target')
    if not 3 <= len(lock['packages']) <= 180:
        raise ValueError('invalid package count')
    versions, source_builds = {}, {}
    for package in lock['packages']:
        name = canonical(package['name'])
        parsed = urllib.parse.urlsplit(package['url'])
        filename = urllib.parse.unquote(parsed.path).rsplit('/', 1)[-1]
        kind = package['kind']
        if (not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]*', package['name'])
                or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9.+_-]*', package['version'])
                or name in versions or parsed.scheme != 'https' or parsed.hostname not in PACKAGE_HOSTS
                or parsed.username or parsed.password or parsed.query or parsed.fragment
                or not valid_integrity(package, 2_000_000_000)
                or kind not in ('wheel', 'sdist')
                or (kind == 'wheel' and not filename.endswith('.whl'))
                or (kind == 'sdist' and (SOURCE_BUILDS.get(name) != package['version']
                                         or parsed.hostname != 'files.pythonhosted.org'
                                         or not filename.endswith(('.tar.gz', '.zip'))))):
            raise ValueError('invalid pinned package artifact')
        versions[name] = package['version']
        if kind == 'sdist':
            source_builds[name] = package['version']
        if name == 'onnxruntime-gpu' and (parsed.hostname != 'aiinfra.pkgs.visualstudio.com'
                                         or package['sha256'] != ORT_SHA256):
            raise ValueError('ORT must be the pinned Microsoft CUDA12/cuDNN8 build')
    if source_builds != SOURCE_BUILDS or any(versions.get(n) != v for n, v in CORE_VERSIONS.items()):
        raise ValueError('unexpected core versions or source builds')
    archives = lock['source_archives']
    if len(archives) != 2 or {a['name'] for a in archives} != set(SOURCES):
        raise ValueError('unexpected source archive selection')
    for item in archives:
        repository, revision, destination, prefix, license_name = SOURCES[item['name']]
        if (item['revision'] != revision or item['source_dir'] != destination
                or item['archive_prefix'] != prefix + '-' + revision + '/'
                or item['destination'] != STATE + '/' + item['name'] + '-source.zip'
                or item['url'] != 'https://codeload.github.com/' + repository + '/zip/' + revision
                or item['license'] != license_name or not valid_integrity(item, 10_000_000)):
            raise ValueError('invalid pinned source archive')
    if len(lock['assets']) != len(MODEL_FILES) or {a['path'] for a in lock['assets']} != MODEL_FILES:
        raise ValueError('unexpected model asset selection')
    for item in lock['assets']:
        if (item['destination'] != MODEL_DIR + '/' + item['path']
                or item['url'] != 'https://huggingface.co/' + REPO + '/resolve/' + REVISION + '/' + item['path']
                or not valid_integrity(item, 2_200_000_000)):
            raise ValueError('invalid pinned model asset')
        common.safe_path(ROOT, item['destination'])
    for field, actual in (('package_download_bytes', sum(p['size'] for p in lock['packages'])),
                          ('model_asset_bytes', sum(p['size'] for p in lock['assets'])),
                          ('source_archive_bytes', sum(p['size'] for p in archives)),
                          ('core_checkpoint_disk_bytes', sum(p['size'] for p in lock['assets']
                                                             if p['path'] in CORE_FILES))):
        if lock['disk'][field] != actual:
            raise ValueError('incorrect locked byte total: ' + field)
    if (lock['disk']['environment_free_bytes_policy'] != 12 * 1024**3
            or lock['disk']['model_reserve_bytes_policy'] != 1024**3):
        raise ValueError('unexpected staging disk policy')
    return lock, hashlib.sha256(raw).hexdigest()


def requirements(lock, names=None):
    return ''.join(f"{p['name']} @ {p['url']} --hash=sha256:{p['sha256']}\n"
                   for p in lock['packages'] if names is None or canonical(p['name']) in names)


def child_environment(root):
    result = dict(os.environ)
    for key in list(result):
        if (key.startswith(('PIP_', 'PYTHON', 'HF_TOKEN', 'HUGGING_FACE_HUB_TOKEN'))
                or key in ('LD_PRELOAD', 'LD_LIBRARY_PATH', 'onnx_path', 'LOCAL_RANK',
                            'CC', 'CXX', 'CFLAGS', 'CXXFLAGS', 'CPPFLAGS', 'LDFLAGS')):
            result.pop(key, None)
    work = common.safe_path(root, STATE)
    for name in ('tmp', 'cache', 'hf', 'torch', 'modelscope'):
        common.safe_path(work, name).mkdir(parents=True, exist_ok=True)
    result.update(CUDA_VISIBLE_DEVICES='', HF_HUB_OFFLINE='1', TRANSFORMERS_OFFLINE='1',
                  HF_HUB_DISABLE_TELEMETRY='1', HF_HOME=str(work / 'hf'),
                  TORCH_HOME=str(work / 'torch'), XDG_CACHE_HOME=str(work / 'cache'),
                  MODELSCOPE_CACHE=str(work / 'modelscope'), MODELSCOPE_OFFLINE='1',
                  TMPDIR=str(work / 'tmp'), PYTHONDONTWRITEBYTECODE='1',
                  OMP_NUM_THREADS='2', MKL_NUM_THREADS='2', TOKENIZERS_PARALLELISM='false')
    # Use the checked installed compilers, not inherited overrides or a Python
    # distribution's unavailable build-machine compiler name.
    for variable, executable in (('CC', 'gcc'), ('CXX', 'g++')):
        compiler = shutil.which(executable)
        if compiler:
            result[variable] = compiler
    return result


def build_prerequisites():
    """Check existing tools only; never install system compiler/header packages."""
    compilers = {name: shutil.which(name) for name in ('gcc', 'g++')}
    include = Path(sysconfig.get_path('include')) / 'Python.h'
    if not all(compilers.values()) or not include.is_file():
        raise RuntimeError('stock YAML imports pyworld0.3.4: existing gcc, g++ and CPython3.12 Python.h required; '
                           'no system packages were installed')
    return {'compilers': compilers, 'python_header': str(include), 'native_build_tested': False}


@contextmanager
def installation(root):
    if (sys.platform != 'linux' or platform.machine() != 'x86_64' or sys.version_info[:2] != (3, 12)
            or root != ROOT or root.resolve() != ROOT):
        raise ValueError('writes require fixed VM105 prefix and Linux x86_64 Python 3.12')
    root.mkdir(parents=True, exist_ok=True)
    state = common.safe_path(root, STATE)
    state.mkdir(parents=True, exist_ok=True)
    import fcntl
    with common.safe_path(root, STATE + '/bootstrap.lock').open('a') as stream:
        try:
            fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise RuntimeError('another CosyVoice3 bootstrap is running') from None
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


class SourceRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, fp, code, message, headers, new_url):
        parsed = urllib.parse.urlsplit(new_url)
        if (parsed.scheme != 'https' or parsed.hostname != 'codeload.github.com'
                or parsed.username or parsed.password):
            raise ValueError('source archive redirected outside pinned public HTTPS storage')
        return super().redirect_request(request, fp, code, message, headers, new_url)


def opener(redirect):
    return urllib.request.build_opener(urllib.request.ProxyHandler({}), redirect,
                                      urllib.request.HTTPSHandler(context=ssl.create_default_context()))


def extract_source(archive, destination, prefix):
    """Extract an already hash-verified small ZIP into a NEW owned staging dir."""
    files = {}
    with zipfile.ZipFile(archive) as source:
        members = source.infolist()
        if len(members) > 2000 or sum(i.file_size for i in members) > 32 * 1024**2:
            raise ValueError('source ZIP exceeds extraction budget')
        for item in members:
            if not item.filename.startswith(prefix):
                raise ValueError('unexpected source archive prefix')
            relative = item.filename[len(prefix):]
            if not relative:
                continue
            pieces = relative.rstrip('/').split('/')
            kind = stat.S_IFMT(item.external_attr >> 16)
            if (any(p in ('', '.', '..') for p in pieces) or '\\' in relative or '\x00' in relative
                    or item.flag_bits & 1 or item.file_size > 8 * 1024**2
                    or relative == OWNER):
                raise ValueError('unsafe source ZIP member')
            if kind == stat.S_IFLNK:
                allowed = excluded_source_links(prefix).get(relative)
                if allowed is None or item.file_size > 1024 or source.read(item) != allowed.encode('utf-8'):
                    raise ValueError('unsafe source ZIP symlink')
                continue
            if kind not in (0, stat.S_IFREG, stat.S_IFDIR):
                raise ValueError('unsafe source ZIP member type')
            target = common.safe_path(destination, str(PurePosixPath(*pieces)))
            if item.is_dir():
                target.mkdir(parents=True, exist_ok=True)
                continue
            if relative in files:
                raise ValueError('duplicate source ZIP file')
            data = source.read(item)
            if len(data) != item.file_size:
                raise ValueError('short source ZIP member')
            target.parent.mkdir(parents=True, exist_ok=True)
            with target.open('xb') as stream:
                stream.write(data)
            files[relative] = hashlib.sha256(data).hexdigest()
    if 'LICENSE' not in files:
        raise ValueError('source archive lacks its license')
    return files


def verify_source(root, item, lock_sha):
    destination = common.safe_path(root, item['source_dir'])
    owner = common.safe_path(destination, OWNER)
    if not owner.is_file() or owner.stat().st_size > 256_000:
        raise ValueError('source ownership receipt missing')
    receipt = json.loads(owner.read_text())
    if receipt.get('lock_sha256') != lock_sha or receipt.get('archive_sha256') != item['sha256']:
        raise ValueError('source belongs to another lock or archive')
    expected_links = excluded_source_links(item.get('archive_prefix', ''))
    if receipt.get('excluded_non_inference_symlinks', {}) != expected_links:
        raise ValueError('source selection differs from reviewed non-inference exclusions')
    actual = set()
    for path in destination.rglob('*'):
        if path.is_symlink():
            raise ValueError('source contains a symlink')
        relative = str(path.relative_to(destination))
        if not path.is_file() or relative == OWNER or '__pycache__' in path.parts or path.suffix == '.pyc':
            continue
        actual.add(relative)
        if common.digest(path) != receipt['files'].get(relative):
            raise ValueError('pinned source changed: ' + relative)
    if actual != set(receipt['files']):
        raise ValueError('pinned source inventory is incomplete')
    return len(actual)


def prepare_sources(root, lock, lock_sha, seconds):
    deadline = common.Deadline(seconds)
    client = opener(SourceRedirect())
    for item in lock['source_archives']:
        destination = common.safe_path(root, item['source_dir'])
        if destination.exists():
            count = verify_source(root, item, lock_sha)
            common.emit('source_verified', name=item['name'], files=count)
            continue
        common.download(root, item, client, deadline)
        destination.parent.mkdir(parents=True, exist_ok=True)
        staging = Path(tempfile.mkdtemp(prefix=item['name'] + '-', dir=common.safe_path(root, STATE)))
        try:
            files = extract_source(common.safe_path(root, item['destination']), staging, item['archive_prefix'])
            common.atomic_json(staging / OWNER, {'schema': SCHEMA, 'lock_sha256': lock_sha,
                                                'archive_sha256': item['sha256'], 'files': files,
                                                'excluded_non_inference_symlinks': excluded_source_links(item['archive_prefix'])})
            staging.rename(destination)
        finally:
            if staging.exists():
                shutil.rmtree(staging)
        common.emit('source_prepared', name=item['name'], revision=item['revision'], files=len(files),
                    retained_source_modified=False, license=item['license'],
                    excluded_non_inference_symlinks=list(excluded_source_links(item['archive_prefix'])))


def source_paths(root, lock):
    return ''.join(str(common.safe_path(root, i['source_dir'])) + '\n' for i in lock['source_archives'])


def prepare_environment(root, lock, lock_sha, seconds):
    destination = common.safe_path(root, ENVIRONMENT)
    owner = common.safe_path(destination, OWNER)
    if destination.exists():
        if not owner.is_file() or json.loads(owner.read_text()).get('lock_sha256') != lock_sha:
            raise ValueError('refuse to change an unowned or differently locked environment')
    else:
        destination.mkdir(parents=True)
        common.atomic_json(owner, {'schema': SCHEMA, 'lock_sha256': lock_sha})
    if shutil.disk_usage(root).free < lock['disk']['environment_free_bytes_policy']:
        raise OSError('less than the recorded 12-GiB environment staging policy')
    environment = child_environment(root)
    run_child([sys.executable, '-I', '-B', '-m', 'venv', str(destination)], root=root,
              environment=environment, log_name='venv.log', timeout=60)
    python = str(destination / 'bin/python')
    for label, selection in (('build-seed', {'setuptools', 'wheel', 'numpy', 'cython'}), ('requirements', None)):
        req = common.safe_path(root, STATE + '/' + label + '.lock.txt')
        req.write_text(requirements(lock, selection), encoding='utf-8')
        common.emit('package_install_start', selection=label, no_build_isolation=True,
                    hashes_required=True, no_dependency_downloads=True)
        run_child([python, '-I', '-B', '-m', 'pip', '--isolated', '--disable-pip-version-check',
                   'install', '--no-cache-dir', '--no-index', '--no-deps', '--no-compile',
                   '--require-hashes', '--no-build-isolation', '--report',
                   str(common.safe_path(root, STATE + '/' + label + '-installed.json')), '-r', str(req)],
                  root=root, environment=environment, log_name='install.log', timeout=seconds)
    run_child([python, '-I', '-B', '-m', 'pip', '--isolated', '--disable-pip-version-check', 'check'],
              root=root, environment=environment, log_name='pip-check.log', timeout=60)
    for item in lock['source_archives']:
        verify_source(root, item, lock_sha)
    pth = common.safe_path(root, ENVIRONMENT + '/lib/python3.12/site-packages/emergmesh_cosyvoice_sources.pth')
    expected = source_paths(root, lock)
    if pth.exists() and pth.read_text() != expected:
        raise ValueError('source path hook belongs to another configuration')
    pth.write_text(expected, encoding='utf-8')
    verify_environment(root, lock, lock_sha)
    common.emit('environment_prepared', actual_import_verified=False, actual_model_load_verified=False)


def verify_environment(root, lock, lock_sha):
    destination = common.safe_path(root, ENVIRONMENT)
    receipt = json.loads(common.safe_path(destination, OWNER).read_text())
    if receipt.get('lock_sha256') != lock_sha:
        raise ValueError('environment ownership differs')
    code = ('import importlib.metadata as m,json,sys; '
            'print(json.dumps({"prefix":sys.prefix,"python":list(sys.version_info[:2]),'
            '"versions":{d.metadata["Name"].lower().replace("_","-"):d.version for d in m.distributions()}}))')
    found = subprocess.run([str(destination / 'bin/python'), '-I', '-B', '-c', code], text=True,
                           capture_output=True, check=True, timeout=30, cwd=root, env=child_environment(root))
    found = json.loads(found.stdout)
    if found['prefix'] != str(destination) or found['python'] != [3, 12]:
        raise ValueError('environment identity mismatch')
    versions = {canonical(n): v for n, v in found['versions'].items()}
    for item in lock['packages']:
        if versions.get(canonical(item['name'])) != item['version']:
            raise ValueError('installed version differs from lock: ' + item['name'])
    pth = common.safe_path(destination, 'lib/python3.12/site-packages/emergmesh_cosyvoice_sources.pth')
    if pth.read_text() != source_paths(root, lock):
        raise ValueError('source path hook differs')
    for item in lock['source_archives']:
        verify_source(root, item, lock_sha)
    common.atomic_json(common.safe_path(root, STATE + '/installed-versions.json'), found)
    return found


IMPORT_CODE = r'''
import inspect, json, os, socket
if os.environ.get('CUDA_VISIBLE_DEVICES') != '' or 'onnx_path' in os.environ:
    raise RuntimeError('CPU-only import guard violated')
def refuse_network(*args, **kwargs):
    raise RuntimeError('network connection refused during offline import check')
socket.socket.connect = refuse_network
socket.socket.connect_ex = refuse_network
socket.create_connection = refuse_network
import torch, torchaudio, onnxruntime
from cosyvoice.cli.cosyvoice import CosyVoice3
from cosyvoice.llm.llm import CosyVoice3LM, Qwen2Encoder
from cosyvoice.flow.flow import CausalMaskedDiffWithDiT
from cosyvoice.transformer.upsample_encoder import PreLookaheadLayer
from cosyvoice.flow.flow_matching import CausalConditionalCFM
from cosyvoice.flow.DiT.dit import DiT
from cosyvoice.hifigan.generator import CausalHiFTGenerator
from cosyvoice.hifigan.f0_predictor import CausalConvRNNF0Predictor
from matcha.utils.audio import mel_spectrogram
from cosyvoice.hifigan.hifigan import HiFiGan
from cosyvoice.hifigan.discriminator import MultipleDiscriminator, MultiResSpecDiscriminator
from matcha.hifigan.models import MultiPeriodDiscriminator
from cosyvoice.dataset import processor
from cosyvoice.tokenizer.tokenizer import get_qwen_tokenizer
signature = inspect.signature(CosyVoice3)
if 'load_jit' in signature.parameters or 'load_vllm' not in signature.parameters:
    raise RuntimeError('unexpected CosyVoice3 constructor API')
print(json.dumps({'event':'cpu_import_verified', 'torch':torch.__version__,
    'torch_compiled_cuda':torch.version.cuda, 'torchaudio':torchaudio.__version__,
    'onnxruntime':onnxruntime.__version__, 'ort_available_providers':onnxruntime.get_available_providers(),
    'constructor_signature':str(signature), 'python_network_connections_blocked':True,
    'visible_gpus':'', 'model_constructed':False, 'actual_cuda_execution_verified':False}))
'''


def check_imports(root, lock, lock_sha, seconds):
    verify_environment(root, lock, lock_sha)
    run_child([str(common.safe_path(root, ENVIRONMENT) / 'bin/python'), '-I', '-B', '-c', IMPORT_CODE],
              root=root, environment=child_environment(root), log_name='cpu-import.log', timeout=min(seconds, 180))
    common.atomic_json(common.safe_path(root, STATE + '/cpu-import-check.json'),
                       {'completed_at_utc': common.utc(), 'lock_sha256': lock_sha,
                        'actual_import_verified': True, 'actual_model_load_verified': False,
                        'actual_cuda_execution_verified': False, 'log': 'cpu-import.log'})
    common.emit('cpu_import_completed', actual_model_load_verified=False, visible_gpus='')


def checkpoint_inventory(path):
    """ZIP directory/storage sizes only. No pickle deserialization or Torch load."""
    result = {'file': path.name, 'disk_bytes': path.stat().st_size,
              'model_loaded': False, 'vram_estimate': False, 'pickle_deserialized': False}
    if not zipfile.is_zipfile(path):
        return dict(result, format='not_zip', tensor_storage_bytes=None)
    with zipfile.ZipFile(path) as source:
        members = source.infolist()
        if len(members) > 100_000:
            raise ValueError('checkpoint ZIP directory exceeds inspection budget')
        storage = [i for i in members if re.fullmatch(r'[^/]+/data/[0-9]+', i.filename)]
        result.update(format='torch_zip_directory_only', storage_entries=len(storage),
                      tensor_storage_bytes=sum(i.file_size for i in storage),
                      declared_uncompressed_bytes=sum(i.file_size for i in members))
    return result


def prepare_models(root, lock, seconds, core_only=False):
    items = [i for i in lock['assets'] if not core_only or i['path'] in CORE_FILES]
    missing = sum(item['size'] for item in items if not common.checked_file(root, item))
    if shutil.disk_usage(root).free < missing + lock['disk']['model_reserve_bytes_policy']:
        raise OSError('insufficient free disk for selected assets and reserve')
    client = opener(common.PublicModelRedirect())
    deadline = common.Deadline(seconds)
    for item in items:
        common.emit('model_asset_start', file=item['path'], bytes=item['size'])
        status = common.download(root, item, client, deadline)
        common.emit('model_asset_complete', file=item['path'], status=status, sha256=item['sha256'])
    inventory = [checkpoint_inventory(common.safe_path(root, i['destination'])) for i in items
                 if i['path'] in CORE_FILES]
    common.atomic_json(common.safe_path(root, STATE + '/checkpoint-storage-inventory.json'),
                       {'inspected_at_utc': common.utc(), 'files': inventory,
                        'model_loaded': False, 'vram_measured': False,
                        'warning': 'serialized storage bytes are not peak device memory or proof of fit'})
    common.emit('models_prepared', selection='core' if core_only else 'full_plain_inference',
                files=len(items), bytes=sum(i['size'] for i in items), actual_model_load_verified=False,
                selection_includes_all_stock_assets=not core_only)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=('plan', 'sources', 'env', 'import', 'models-core', 'models', 'verify', 'all'))
    parser.add_argument('--lock', type=Path, default=LOCK)
    parser.add_argument('--max-seconds', type=int, default=3600,
                        help='per-stage deadline, not a model inference budget')
    args = parser.parse_args(argv)
    if not 30 <= args.max_seconds <= 7200:
        parser.error('max-seconds must be 30..7200')
    lock, lock_sha = load_lock(args.lock)
    common.emit('plan', lock_sha256=lock_sha, target=str(ROOT), environment=ENVIRONMENT,
                model_revision=REVISION, package_count=len(lock['packages']), disk=lock['disk'],
                model_load=False, service_actions=False, profile=lock['inference_profile'])
    if args.command == 'plan':
        return 0
    with installation(ROOT):
        if args.command in ('env', 'all'):
            prerequisite = build_prerequisites()
            common.atomic_json(common.safe_path(ROOT, STATE + '/build-prerequisites.json'), prerequisite)
        if args.command in ('sources', 'env', 'all'):
            prepare_sources(ROOT, lock, lock_sha, args.max_seconds)
        if args.command in ('env', 'all'):
            prepare_environment(ROOT, lock, lock_sha, args.max_seconds)
        if args.command in ('env', 'import', 'all'):
            check_imports(ROOT, lock, lock_sha, args.max_seconds)
        if args.command in ('models-core', 'models', 'all'):
            prepare_models(ROOT, lock, args.max_seconds, core_only=args.command == 'models-core')
        if args.command in ('verify', 'all'):
            verify_environment(ROOT, lock, lock_sha)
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
    except (OSError, ValueError, RuntimeError, KeyError, subprocess.SubprocessError, zipfile.BadZipFile) as error:
        common.emit('failed', error_type=type(error).__name__, detail=str(error), actual_model_load_verified=False)
        raise SystemExit(1)
