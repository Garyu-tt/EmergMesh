#!/usr/bin/env python3
"""Pinned optional ASR/MT candidates, reusing the R02 verified downloader.

No service/model configuration changes. The default action is a read-only plan.
M2M100 conversion borrows the old Torch environment read-only, with GPUs hidden
and trust_remote_code=False. This script never installs into the old runtime.
"""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import re
import ssl
import urllib.request

from . import fetch_runtime_models as common

REPOS = {'faster-whisper-base': 'Systran/faster-whisper-base',
         'm2m100-418m': 'facebook/m2m100_418M'}
PREFIXES = {'faster-whisper-base': 'asr/faster-whisper-base',
            'm2m100-418m': 'mt/m2m100-418m/source'}


def load_lock(path):
    raw = Path(path).read_bytes()
    if len(raw) > 32000:
        raise ValueError('oversized optional model lock')
    lock = json.loads(raw)
    if (lock.get('schema') != 'emergmesh.voice.optional-model-lock.v1'
            or lock.get('target_root') != str(common.ROOT)
            or set(lock.get('models', {})) != set(REPOS)):
        raise ValueError('unsupported optional model lock')
    for name, asset in lock['models'].items():
        if (asset.get('repo') != REPOS[name] or asset.get('license') != 'mit'
                or not re.fullmatch('[a-f0-9]{40}', asset.get('revision', ''))):
            raise ValueError('unapproved repository, license or revision')
        if not 3 <= len(asset['files']) <= 10:
            raise ValueError('unexpected source file count')
        seen = set()
        for item in asset['files']:
            relative = item['path']
            if '/' in relative or relative in seen or relative.startswith('.'):
                raise ValueError('unsafe or duplicate source filename')
            seen.add(relative)
            expected = 'https://huggingface.co/' + asset['repo'] + '/resolve/' + asset['revision'] + '/' + relative
            if (item['url'] != expected or not re.fullmatch('[a-f0-9]{64}', item['sha256'])
                    or type(item['size']) is not int or not 0 < item['size'] <= 2_000_000_000):
                raise ValueError('invalid locked source')
            item['destination'] = PREFIXES[name] + '/' + relative
            common.safe_path(common.ROOT, item['destination'])
    return lock, hashlib.sha256(raw).hexdigest()


def run(args):
    lock, fingerprint = load_lock(args.lock)
    selected = args.only or list(REPOS)
    common.emit('optional_plan', lock_sha256=fingerprint, selected=selected,
                bytes=sum(f['size'] for n in selected for f in lock['models'][n]['files']),
                runtime_changed=False)
    if args.action == 'plan':
        return
    with common.installation(common.ROOT):
        if args.action == 'fetch':
            opener = urllib.request.build_opener(common.PublicModelRedirect(),
                         urllib.request.HTTPSHandler(context=ssl.create_default_context()))
            deadline = common.Deadline(args.timeout)
            for name in selected:
                asset = lock['models'][name]
                for item in asset['files']:
                    status = common.download(common.ROOT, item, opener, deadline)
                    common.emit('optional_file', model=name, file=item['path'], status=status)
                common.atomic_json(common.safe_path(common.ROOT, PREFIXES[name] + '/emergmesh-source.json'),
                                   {'lock_sha256': fingerprint, 'source': asset,
                                    'verified_at_utc': common.utc(), 'quality_tested': False})
        elif args.action == 'convert':
            if 'm2m100-418m' not in selected:
                raise ValueError('only M2M100 requires conversion')
            available = re.search(r'^MemAvailable:\s+(\d+)\s+kB', Path('/proc/meminfo').read_text(), re.M)
            if available is None or int(available[1]) * 1024 < 6 * 1024**3:
                raise MemoryError('M2M100 conversion requires 6 GiB MemAvailable and an external 5 GiB process limit')
            asset = dict(lock['models']['m2m100-418m'])
            asset.update(source_dir=PREFIXES['m2m100-418m'], converted_dir='mt/m2m100-418m/ct2',
                         converter_compatibility=common.M2M100_COMPAT_ID)
            conversion = {'mt': {'m2m100-418m': asset},
                          'stages': {'optional': {'mt': ['m2m100-418m']}},
                          'converter': {'ctranslate2_version': '4.4.0', 'torch_version': '2.7.1+cu118',
                                        'transformers_version': '4.53.3'}}
            common.convert(common.ROOT, conversion, 'optional', common.OLD_PYTHON,
                           common.CT2_PYTHON, args.timeout)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=('plan', 'fetch', 'convert'), nargs='?', default='plan')
    parser.add_argument('--lock', default=str(Path(__file__).with_name('optional-model-lock.json')))
    parser.add_argument('--only', nargs='+', choices=tuple(REPOS))
    parser.add_argument('--timeout', type=int, default=600)
    args = parser.parse_args()
    if not 10 <= args.timeout <= 1800:
        parser.error('timeout must be 10..1800 seconds')
    run(args)


if __name__ == '__main__':
    main()
