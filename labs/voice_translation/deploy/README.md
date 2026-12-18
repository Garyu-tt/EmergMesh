# R02 deployment templates

These files belong to the existing EmergMesh project. Installation and native
audio acceptance are separate steps. Several target ASR/MT/TTS stages and
Windows loopback scenarios have now run. The required voice identity,
three-second latency, duplex integrity and recovery acceptance has **not
passed**. See the dated results in [MODEL_RESEARCH.md](../MODEL_RESEARCH.md)
and [WASAPI_ACCEPTANCE_20261218.md](../WASAPI_ACCEPTANCE_20261218.md).
Existing SeamlessM4T services remain the comparison baseline.

Follow [DEPLOYMENT.md](../DEPLOYMENT.md). Replace model paths with verified local
weights, provision private tokens, and validate the selected runtime before
starting a service. None of the example files contains a usable secret.

| Files | Role |
| --- | --- |
| `model-config.example.json` | Faster-Whisper small on GPU 0, six CPU CT2 MT pairs, three CPU Piper voices |
| `model-config.remote-tts.example.json` | Same ASR/MT; RU/EN through isolated TTS, UK through local Piper |
| `tts-config.cosyvoice3.example.json` | Optional RU/EN CosyVoice3 with an approved fixed reference voice |
| `tts-config.chatterbox-live.example.json` | RU/EN experiment requiring a scoped live profile; no fixed/default voice fallback |
| `model-config.live-voice.example.json` | ASR/MT plus identity-required remote RU/EN; no unsupported UK voice substitution |
| `voice-policy.example.json` | Unusable placeholder for a private, current-test speaker permission record |
| `worker-voice.conf.example`, `tts-voice.conf.example` | Shared private withdrawal ledger, separate runtime reference directories |
| `emergmesh-r02-*.service` | Separate accounts, private environment files, loopback listeners and resource bounds |
| `*.env.example` | Empty token fields; provision privately outside Git |
| `*-tls.conf.example` | Explicit opt-in LAN TLS overrides; address/certificate placeholders must be filled |

New ports are **18765** (relay), **18766** (worker), **18767** (optional TTS).
The existing deployment uses ports in the 8765-8768 range. Do not copy the CLI
default ports over the old services.

The CosyVoice example intentionally has a nonexistent reference path and an
all-zero checksum. It cannot satisfy voice approval validation until replaced
with an actual permitted reference and its digest. GPU 1 has its own 4 GiB;
the examples do not combine GPU memory.

JSON parsing and unit syntax checks do not prove model fit, audio quality or
latency. Keep measured results, model/license manifests, dependency snapshots
and recordings with each actual acceptance run.

## Live permission policy

The live examples are deployment inputs, not evidence that the hardware path
has passed. Install the two voice drop-ins only when enabling that path.
Both processes use the existing `emergmesh-worker` account so they can open a
0700 shared ledger directory and 0600 files. Their process groups, GPU device
allow lists, cache directories and memory limits remain separate. Each unit
gets its own systemd `RuntimeDirectory` for temporary reference WAVs; stopping
one process does not remove another process's references. These directories
are removed by systemd when the corresponding service fully stops.

Create two private copies of the policy template. They have the same test id,
speaker evidence and `revocations_path`, but different `reference_root` values:
`/run/emergmesh-r02-worker-voice` and `/run/emergmesh-r02-tts-voice`. Make the
policy and evidence files 0600, owned by the service account. Group-readable
permission evidence is rejected. Replace the deliberately invalid digest and
evidence path only with existing authorization for the bounded test. Never
commit the completed policy or speaker recording.

The Chatterbox example uses GPU 1 and a five-GiB process memory ceiling based
on the successful bounded target stage test. A four-GiB VRAM card is a
different resource; the limit does not give it additional VRAM. Check host
RAM and actual competing processes before starting. On this target the old
GPU-1 translator must be stopped during the candidate run and restored when
the experiment ends. No example automatically changes the old service.

This Chatterbox variant is a diagnostic identity candidate: its measured warm
TTS-only latency exceeds the acceptance goal. Do not raise the endpoint's
three-second acceptance threshold merely to make it produce audible results.
Any longer diagnostic deadline must be a separate labelled configuration.

