import json
import io
from pathlib import Path
from types import SimpleNamespace
import tempfile
import time
import unittest
import urllib.request

from labs.voice_translation.deploy import verify_hf_codec_access as access


class AccessTests(unittest.TestCase):
    def test_deadline_survives_real_urllib_http_wrapper(self):
        class FakeConnection:
            def __init__(self, *args, **kwargs):
                pass
            def set_debuglevel(self, value):
                pass
            def request(self, *args, **kwargs):
                raise access.AccessDeadline('fixture wall deadline')
            def close(self):
                pass
        request = urllib.request.Request('https://huggingface.co/api/whoami-v2')
        request.timeout = 10
        with self.assertRaises(access.AccessDeadline):
            urllib.request.AbstractHTTPHandler().do_open(FakeConnection, request)

    def test_wall_deadline_is_not_swallowed_and_next_head_never_runs(self):
        calls = []
        def metadata(*args, **kwargs):
            calls.append(1)
            time.sleep(1)
        api = SimpleNamespace(whoami=lambda **kwargs: True)
        started = time.monotonic()
        with self.assertRaises(access.AccessDeadline):
            with access.bounded_private_request(.02):
                access.verify('fixture', api, metadata)
        self.assertLess(time.monotonic()-started, .5)
        self.assertEqual(len(calls), 1)

    def test_identity_has_explicit_timeout_no_redirect_and_bounded_body(self):
        calls = []
        class Response(io.BytesIO):
            status = 200
        class Opener:
            data = b'{"name":"authorized_fixture"}'
            def open(self, request, **kwargs):
                calls.append((request, kwargs))
                return Response(self.data)
        opener = Opener()
        self.assertIs(access.IdentityClient(opener).whoami(token='private'), True)
        self.assertEqual(calls[0][0].full_url, 'https://huggingface.co/api/whoami-v2')
        self.assertEqual(calls[0][1], {'timeout': 10})
        self.assertEqual(calls[0][0].get_method(), 'GET')
        self.assertIsNone(access.NoIdentityRedirect().redirect_request(None, None, 302, None, None, 'https://other.example'))
        opener.data = b'x' * 65537
        with self.assertRaises(ValueError):
            access.IdentityClient(opener).whoami(token='private')

    def test_explicit_private_profile_only(self):
        with tempfile.TemporaryDirectory() as name:
            root = Path(name)
            token = root / 'token'
            token.write_text('hf_private_fixture\n')
            token.chmod(0o600)
            self.assertEqual(access.private_token(root), 'hf_private_fixture')
            token.chmod(0o644)
            with self.assertRaises(ValueError):
                access.private_token(root)
            token.unlink()
            target = root / 'actual'
            target.write_text('hf_private_fixture')
            target.chmod(0o600)
            token.symlink_to(target)
            with self.assertRaises(OSError):
                access.private_token(root)

    def test_head_contract_and_secret_free_error(self):
        secret = 'hf_never_print_this_fixture'
        calls = []
        def metadata(url, **kwargs):
            calls.append((url, kwargs))
            index = len(calls) - 1
            _, rev, _, size, digest = access.FILES[index]
            if index:
                error = RuntimeError(secret + ' https://signed.example/private')
                error.response = SimpleNamespace(status_code=401)
                raise error
            return SimpleNamespace(commit_hash=rev, size=size, etag=digest,
                                   location='https://signed.example/private')
        api = SimpleNamespace(whoami=lambda **kwargs: {'private': secret})
        result = access.verify(secret, api, metadata)
        self.assertTrue(result['account_authenticated'])
        self.assertTrue(result['files'][0]['pinned_metadata_matches'])
        self.assertEqual(result['files'][1]['http_status'], 401)
        self.assertEqual(result['model_bytes_downloaded'], 0)
        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[0][1]['timeout'], 10)
        self.assertNotIn(secret, json.dumps(result))
        self.assertNotIn('signed.example', json.dumps(result))

    def test_failed_identity_never_requests_weights_metadata(self):
        def whoami(**kwargs):
            raise ValueError('credential body must not leak')
        def forbidden(*args, **kwargs):
            self.fail('HEAD must not run after failed identity')
        result = access.verify('fixture', SimpleNamespace(whoami=whoami), forbidden)
        self.assertFalse(result['account_authenticated'])
        self.assertEqual(result['files'], [])
        self.assertNotIn('credential body', json.dumps(result))


if __name__ == '__main__':
    unittest.main()
