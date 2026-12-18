"""Check an explicitly selected private HF profile; no weights or terms actions.

Run with the already installed CosyVoice3 Python (huggingface_hub 0.36.2).
The token remains in memory. Output deliberately omits exception text, account
data, response bodies, redirect locations, headers and credentials.
"""
from __future__ import annotations

import argparse
from contextlib import contextmanager
import json
import logging
import os
from pathlib import Path
import signal
import stat
import time
import urllib.request


PROFILE = Path('/opt/emergmesh-speech/r02/private/hf-authorized')
FILES = (
    ('neuphonic/neucodec', 'a940021324df13a07f44185f0a17c6dac3698179',
     'pytorch_model.bin', 1160509432,
     '30c3ea13ceeb2de693c56e5e33a1b7e00d44c95dcdd08a4ed0d552d0bf59ebdf'),
    ('neuphonic/neucodec-onnx-decoder', 'ac01424f74ea25b245132252168e2191b3d859fa',
     'model.onnx', 782565930,
     '2a43d034d7537a9251c547eba77204c3c77de7f1fb918ed494b6b71ba400ecd1'),
)


def private_token(profile: Path) -> str:
    """Never search other profiles, environment variables or git credentials."""
    if not profile.is_absolute() or profile.resolve(strict=True) != profile:
        raise ValueError('profile must be an existing absolute non-symlink path')
    directory = profile.stat()
    if (not stat.S_ISDIR(directory.st_mode) or directory.st_mode & 0o077
            or directory.st_uid != os.getuid()):
        raise ValueError('profile directory must be owned by this user with mode 0700')
    path = profile / 'token'
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        info = os.fstat(descriptor)
        if (not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077
                or info.st_uid != os.getuid() or not 1 <= info.st_size <= 4096):
            raise ValueError('token must be a private regular file owned by this user')
        raw = os.read(descriptor, 4097)
    finally:
        os.close(descriptor)
    value = raw.decode('ascii').strip()
    if not value or any(char.isspace() for char in value):
        raise ValueError('invalid token file encoding')
    return value


def safe_error(exc):
    response = getattr(exc, 'response', None)
    status = getattr(response, 'status_code', getattr(exc, 'code', None))
    return {'error_type': type(exc).__name__,
            'http_status': status if type(status) is int else None}


class NoIdentityRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class AccessDeadline(BaseException):
    # urllib wraps OSError/TimeoutError; requests retries RequestException.
    # This one-shot process wall deadline must pass through both unchanged.
    pass


class IdentityClient:
    """Explicit official GET, no Hub whoami diagnostic/default-token fallback."""
    def __init__(self, opener=None):
        self.opener = opener or urllib.request.build_opener(
            urllib.request.ProxyHandler({}), NoIdentityRedirect())

    def whoami(self, *, token):
        request = urllib.request.Request('https://huggingface.co/api/whoami-v2',
                    headers={'Authorization': 'Bearer ' + token, 'Accept': 'application/json'},
                    method='GET')
        deadline = time.monotonic() + 10
        data = bytearray()
        with self.opener.open(request, timeout=10) as response:
            if response.status != 200:
                raise ValueError('identity endpoint returned an unexpected status')
            while True:
                if time.monotonic() >= deadline:
                    raise TimeoutError('identity response deadline reached')
                block = response.read1(min(4096, 65537-len(data)))
                if not block:
                    break
                data.extend(block)
                if len(data) > 65536:
                    raise ValueError('identity response exceeds bounded body budget')
        value = json.loads(data)
        if not isinstance(value, dict) or not isinstance(value.get('name'), str) or not value['name']:
            raise ValueError('identity response lacks a valid account name')
        return True  # Never return the account body to logging code.


@contextmanager
def bounded_private_request(seconds=40):
    """Whole-command wall deadline also covers Hub's bounded retry/backoff loop."""
    old_handler = signal.getsignal(signal.SIGALRM)
    old_disabled = logging.root.manager.disable
    old_timer = signal.getitimer(signal.ITIMER_REAL)
    def expired(signum, frame):
        raise AccessDeadline('private access verification wall deadline reached')
    try:
        # Hub retry code can log raw request exceptions before callers catch
        # them. This one-shot private verifier emits only its sanitized JSON.
        logging.disable(logging.CRITICAL)
        signal.signal(signal.SIGALRM, expired)
        signal.setitimer(signal.ITIMER_REAL, seconds)
        yield
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, old_handler)
        if old_timer[0]:
            signal.setitimer(signal.ITIMER_REAL, *old_timer)
        logging.disable(old_disabled)


def verify(token, api, metadata):
    """Injected client functions also permit a no-network contract test."""
    result = {'schema': 'emergmesh.hf-codec-access.v1',
              'account_authenticated': False, 'model_bytes_downloaded': 0,
              'terms_accepted_by_this_tool': False, 'files': []}
    try:
        # A successful identity check suffices; never retain its account body.
        api.whoami(token=token)
        result['account_authenticated'] = True
    except Exception as exc:
        result['authentication_error'] = safe_error(exc)
        return result
    for repo, revision, filename, size, digest in FILES:
        entry = {'repo_id': repo, 'revision': revision, 'filename': filename,
                 'method': 'HEAD', 'access': False}
        try:
            found = metadata(
                'https://huggingface.co/' + repo + '/resolve/' + revision + '/' + filename,
                token=token, timeout=10, endpoint='https://huggingface.co')
            matches = (found.commit_hash == revision and found.size == size
                       and found.etag == digest)
            entry.update(access=True, pinned_metadata_matches=matches,
                         expected_bytes=size, expected_sha256=digest)
        except Exception as exc:
            entry.update(safe_error(exc))
        result['files'].append(entry)
    return result


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--profile-dir', type=Path, default=PROFILE)
    args = parser.parse_args(argv)
    try:
        token = private_token(args.profile_dir)
        # This version's get_hf_file_metadata performs HEAD and does not follow
        # the external weight redirect. Do not silently use a different API.
        import huggingface_hub
        if huggingface_hub.__version__ != '0.36.2':
            raise ValueError('requires the audited huggingface_hub==0.36.2')
        from huggingface_hub import configure_http_backend, get_hf_file_metadata
        import requests
        def private_session():
            session = requests.Session()
            session.trust_env = False  # No environment proxy or .netrc credential fallback.
            return session
        configure_http_backend(backend_factory=private_session)
        with bounded_private_request():
            output = verify(token, IdentityClient(), get_hf_file_metadata)
        del token
    except (Exception, AccessDeadline) as exc:
        output = {'schema': 'emergmesh.hf-codec-access.v1',
                  'account_authenticated': False, 'model_bytes_downloaded': 0,
                  'terms_accepted_by_this_tool': False, 'local_error': safe_error(exc)}
    print(json.dumps(output, sort_keys=True))
    return 0 if (output.get('account_authenticated') and len(output.get('files', [])) == 2
                 and all(item.get('access') and item.get('pinned_metadata_matches')
                         for item in output['files'])) else 1


if __name__ == '__main__':
    raise SystemExit(main())
