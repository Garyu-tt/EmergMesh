# Hugging Face access for the official Mova codecs

The VM105 audit found no active token in the current root environment, default
cache, old Seamless workers' selected HF_HOME, or R02 worker HF_HOME. Those
locations also lacked `token` and `stored_tokens`. This does not search arbitrary
private directories or prove that the operator has no Hugging Face account.

The existing CosyVoice environment has `huggingface_hub==0.36.2`; its
`hf auth login --help` succeeded. The main R02 environment has Hub0.27.1 and no
`hf` command. No package installation is necessary for the following procedure.

The authorized deployment has created the separate directory below with mode
`0700` and staged this document and `verify_hf_codec_access.py`. The actual CLI
help check succeeded. The verifier returned `account_authenticated: false`
with a missing token file; it downloaded no model bytes. Login has not been
started, and no credentials or model-access forms were submitted.

## Interactive operator step

In the operator's private interactive VM105 terminal, prepare a separate profile:

```bash
umask 077
install -d -m 700 /opt/emergmesh-speech/r02/private/hf-authorized
env -u HF_TOKEN -u HUGGING_FACE_HUB_TOKEN -u HF_TOKEN_PATH -u HF_ENDPOINT -u HF_HUB_OFFLINE HF_HOME=/opt/emergmesh-speech/r02/private/hf-authorized HF_DEBUG=0 HF_HUB_VERBOSITY=error /opt/emergmesh-speech/r02/envs/cosyvoice3/bin/hf auth login
```

Enter the existing authorized account's read token only in the hidden prompt.
Do not pass it as `--token`, place it in shell history, send it in chat, or add it
to git credentials. Select **no** for the git credential prompt. The directory is
separate from all existing service caches. No token is copied into source/config.

Verify that profile in the same private terminal:

```bash
timeout --signal=TERM 20s env -u HF_TOKEN -u HUGGING_FACE_HUB_TOKEN -u HF_TOKEN_PATH -u HF_ENDPOINT -u HF_HUB_OFFLINE HF_HOME=/opt/emergmesh-speech/r02/private/hf-authorized HF_DEBUG=0 HF_HUB_VERBOSITY=error /opt/emergmesh-speech/r02/envs/cosyvoice3/bin/hf auth whoami
```

Login authenticates the account; model approval is separate. If the account has
not already completed access, the operator must review the conditions on both
official pages, including the requested affiliation/role information:

- <https://huggingface.co/neuphonic/neucodec>
- <https://huggingface.co/neuphonic/neucodec-onnx-decoder>

The metadata marks both gates as automatic approval after the account's own
acceptance. This project does not accept terms, submit those forms, change access
restrictions, or retrieve mirrors of restricted files.

The `env -u` settings apply only to these commands. They prevent an inherited
token or token-path setting from overriding the selected profile, without
changing any service environment or existing profile. They do not assert that
such an override was present in the audited VM.

## Non-downloading verification

After the operator completes login/access, run from the deployed source root:

```bash
/opt/emergmesh-speech/r02/envs/cosyvoice3/bin/python -B -m labs.voice_translation.deploy.verify_hf_codec_access
```

The verifier reads only the explicit private profile's regular0600 token file,
checks identity through an explicit official HTTP GET (10-second socket timeout,
64KiB body limit, no redirects/proxy/.netrc/default-profile lookup), and calls the audited Hub0.36.2 HEAD
metadata API for two exact pinned codec revisions. External weight redirects are
not followed. It checks revision, file size and SHA256 metadata without downloading
model bytes. A 40-second whole-command deadline also bounds HTTP retries/backoff.
Raw third-party request logging is disabled inside this one-shot private check.
Output omits token, account body, response headers, exception text and
signed URLs. Success is access evidence, not an installed or validated model.

Primary implementation references:
[Hub CLI](https://huggingface.co/docs/huggingface_hub/v0.36.0/en/guides/cli),
[Hub0.36.2 metadata implementation](https://github.com/huggingface/huggingface_hub/blob/v0.36.2/src/huggingface_hub/file_download.py).
