# Windows audio endpoint R02

This module extends the existing EmergMesh project and the native endpoint
design of EmergMeshAudio-R01. It uses actual Windows WASAPI through SoundCard,
an actual WebSocket connection, and a Tk control window. It does not contain a
production mock inference or audio device. Test doubles live in the test suite.

Status: the endpoint has been exercised on the actual Windows virtual audio
buses. Muted and Original passed their scoped checks; the translated baseline
produced loopback audio only with a separate six-second diagnostic deadline.
The three-second acceptance run, duplex integrity and server-recovery scenario
have not passed. See [WASAPI_ACCEPTANCE_20261218.md](WASAPI_ACCEPTANCE_20261218.md)
for the exact observations. Live identity controls below also have local
transport/lifecycle tests, but their real voice path still needs acceptance.
Keep the R01 client available for comparison and rollback. Staging R02 does
not change Windows defaults or start capture.

## Runtime and discovery

Run from the existing EmergMesh checkout, or from the directory in the existing
client deployment that contains the `labs` package. Use that deployment's
explicit Python environment. The endpoint needs `numpy`, `scipy`, `aiohttp`,
`soundcard` and Python's Tk support. Current code uses `aiohttp.ClientWSTimeout`;
the synthetic test environment used aiohttp 3.14.5. Do not silently upgrade an
existing production environment to satisfy this list; stage a versioned R02
environment beside the current client when dependencies differ.

Examples below use the existing environment's Windows executable. Adjust its
path to the selected environment; no default Python selection is required.

```powershell
.\.venv\Scripts\python.exe -m labs.voice_translation.endpoint --list-devices
.\.venv\Scripts\python.exe -m labs.voice_translation.endpoint --gui
```

`--list-devices` enumerates device IDs, names, channel counts and loopback
status. It does not record or play sound. Copy exact IDs into a private config
or select the full name/ID entry in the GUI. Display names alone, substring
matches and implicit system defaults are refused. Actual device inventory and
private configuration should remain outside the repository.

The current SoundCard adapter selects stereo channels `[0, 1]`, captures
48 kHz in 960-frame blocks (20 ms), and requires stereo input/output endpoints.
A mono-only device is rejected instead of assuming that an untested Windows
capture combination works. Mono synthesized speech is duplicated to stereo
only at the device boundary.

## Private configuration

The following IDs are placeholders, not hardware inventory. Start with one
route; add the second only after verifying the separate virtual buses.

```json
{
  "url": "ws://127.0.0.1:8766/v2/stream",
  "token_env": "EMERGMESH_VOICE_TOKEN",
  "codec": "pcm_s16le",
  "ca_file": null,
  "max_start_age_s": 3.0,
  "reconnect_attempts": 8,
  "routes": [
    {
      "direction": "incoming",
      "source_id": "EXACT_APPLICATION_BUS_LOOPBACK_ID",
      "sink_id": "EXACT_HEADPHONES_PLAYBACK_ID",
      "source_lang": "auto",
      "target_lang": "ru",
      "mode": "Muted",
      "identity_required": true,
      "speaker_id": null
    },
    {
      "direction": "outgoing",
      "source_id": "EXACT_PHYSICAL_MICROPHONE_ID",
      "sink_id": "EXACT_VIRTUAL_MICROPHONE_PLAYBACK_BUS_ID",
      "source_lang": "auto",
      "target_lang": "en",
      "mode": "Muted",
      "identity_required": true,
      "speaker_id": null
    }
  ]
}
```

The process environment variable named by `token_env` must contain the existing
authorized worker/relay bearer token. A token must not be put in JSON, a URL,
command-line arguments, logs or source control. The endpoint never prints it.
It accepts 32–4096 printable non-space ASCII characters, matching the worker's
explicit secret provisioning. Missing/invalid token leaves the network
unavailable; it does not select Original automatically.

```powershell
.\.venv\Scripts\python.exe -m labs.voice_translation.endpoint --gui --config C:\Private\emergmesh-r02.json
.\.venv\Scripts\python.exe -m labs.voice_translation.endpoint --config C:\Private\emergmesh-r02.json
```

The GUI initially sets every route to `Muted`, including when JSON specifies
another mode. Opening the GUI does not start audio threads. Select the devices,
press **Запустить**, then choose `Original` or `Translated`. A mode selected
before Start will take effect when Start is pressed. Headless `--config`
respects the configured mode and starts the corresponding route immediately;
keep `mode: "Muted"` when staging a configuration.

The source language may be `auto`, `ru`, `uk` or `en`; the target is `ru`, `uk`
or `en`. These values are routing requests. They do not prove that the loaded
models support each direction, Surzhyk or language switching. The worker must
report actual capability and reject an unsupported route visibly.

## Consenting speaker and live enrollment

The GUI starts new routes with **Сохранять голос участника** enabled.
The private JSON equivalent is `identity_required: true`. This setting blocks
translated audio until the server has a matching permitted profile; it does
not turn a fixed Piper voice into an identity-preserving backend. A server
policy that requires identity transfer cannot be disabled by the endpoint.
Legacy configurations without this field retain their explicit baseline
behavior for repeatable comparison; label those runs as fixed-voice controls.

After the authenticated connection is ready, select a participant from the
server's permitted list for that route. Confirm that the selected input
contains only this speaker and that their permission covers the test, then
press the voice-transfer button. This explicit action starts a new capture
epoch, sends its configuration and grant before its first PCM frame, and
collects the live reference. The configured default requires six seconds of
PCM including at least three seconds of attributed speech. This enrollment
time is part of first-use latency. It is not proof of voice similarity.

The server validates its private permission evidence and returns progress.
The endpoint sends only participant/direction/epoch identifiers and the
capture format; it cannot send evidence paths, file hashes or a claimed
permission lifetime. Single-speaker attribution is an operator assertion,
not automatic diarization or biometric identity verification. Do not select
one person for a mixed-speaker application bus.

**Отозвать разрешение** mutes the route and flushes its local output
immediately, then sends a durable withdrawal before another configuration.
Pending withdrawals survive network loss and are retained until the server
acknowledges the requested epoch. A profile expiry or temporary permission
store failure also stops translated output, but does not claim that a person
withdrew consent. An interrupted backend can report that it needs a process
restart; this revision does not automatically recycle CosyVoice processes.

**Тишина / Esc**, Original, device reset and disconnection invalidate the
current live profile without withdrawing the underlying human permission.
A new explicit enrollment can reuse an existing permission only while its
scope remains valid. An unsupported target language stays unavailable; there
is no automatic switch to a different person's voice. The full server-side
contract is in [VOICE_PROFILES.md](VOICE_PROFILES.md).

Unencrypted `ws://` is allowed only on loopback. Use the already authorized
local tunnel/relay, or a `wss://` service with a certificate trusted by the
environment. TLS verification stays enabled, WebSocket redirects are refused,
and proxy environment settings are not inherited. HTTP Upgrade has a five
second deadline, followed by a five second readiness deadline. The only
optional URL query is `codec=pcm_s16le` or `codec=opus`; if both URL and JSON
select a codec, they must agree.

For a private TLS CA, set `ca_file` to an absolute existing PEM certificate
file, or pass `--ca-file C:\Private\emergmesh-ca.pem`. The endpoint adds this
CA to its default trust context; certificate validation and server-name/IP
verification remain enabled. The server certificate must identify the actual
hostname or IP used in the URL. This supports a private WireGuard route with
its own trust anchor. A missing path is rejected during config validation;
malformed certificate data produces `invalid_tls_configuration` before
connection. Never use a private key as the CA file. The endpoint does not
change Windows' system certificate store.

## Virtual routing

Select device routes explicitly in the calling application as well as in
EmergMesh. A practical two-way arrangement uses two distinct virtual buses:

| Signal | Application selection | EmergMesh input | EmergMesh output |
| --- | --- | --- | --- |
| Incoming remote speech | Application speakers → virtual bus A | Loopback of bus A | Physical headphones |
| Outgoing local speech | Application microphone ← recording side of virtual bus B | Physical microphone | Playback side of bus B |

Bus A and bus B must be distinct. The playback/recording endpoints of a virtual
cable can have different names and IDs; verify the installed driver's pairing
instead of inferring it from a shared word in the display name. Do not use the
headphones' loopback as the incoming source while also playing translated
speech into those headphones. Do not feed bus B back into bus A in a system
mixer. Disable application monitoring that returns the outgoing translated
signal to its own capture route.

The endpoint rejects a selected loopback ID that equals any selected output
ID, including the other direction's output. It also rejects two routes sharing
one output endpoint. This protects the directly visible digital routes. It
cannot discover every external virtual-mixer connection or acoustic feedback
path. No acoustic echo canceller is claimed by this endpoint; headphone and
microphone isolation must be checked in the actual setup.

## Modes and cancellation

`DirectionSession` is the sole mode/epoch authority for each direction.

| Mode | Local output | Network audio |
| --- | --- | --- |
| `Original` | Immediate original PCM16 at 48 kHz | No model input |
| `Translated` | Current authorized translated chunks | Raw capture streamed to worker |
| `Muted` | Queued output revoked; device owner closes player | Capture stopped; previous epoch discarded |

There is no `Mixed` mode in this endpoint. Such a mode requires a separately
validated synchronized mixer. Original is byte-exact relative to the captured
PCM16 representation after the initial float-to-PCM16 quantization; neither
segmentation nor model resampling is applied to it. This is a software-format
guarantee, not a claim that the ADC/DAC or Windows mixer is bit-perfect.

Each mode change invalidates pending requests, capture history and playback
permissions immediately. It never waits for GPU inference or a network call.
The output thread checks the permission immediately before each device submit
and closes/reopens its persistent player on a control generation change. A
recorder/player is created, used and closed on its own thread for WASAPI/COM
ownership. PCM/TTS submissions are bounded to 20 ms by the worker; Opus decode
can additionally produce shorter packets at the initial/final trim boundary.

Sound already submitted to a driver cannot be retracted by an application
queue. If `player.play()` itself blocks, the owner can close the device only
after that call returns. The implementation therefore does not promise a
measured zero-millisecond audible mute. Measure the actual residual on the
selected devices. **Тишина / Esc** invalidates both routes; Esc works while the
GUI has keyboard focus. Closing the window also stops the endpoint.

On network failure, Translated stays selected but produces no new output.
There is no hidden Original fallback. Original remains usable without the
server. Reconnection creates fresh codec state and route epochs, clears the
outbound backlog, and keeps the user's current mode, including Muted. Input
queue overflow also forces a fresh generation rather than continuing a stream
with a missing packet. Retries are bounded; after exhaustion use **Повторить
подключение**. Changing codec/device/language selection requires stopping and
starting a new endpoint with its new configuration.

## PCM and optional Opus

PCM16LE is the default LAN transport. Original stays local PCM48 even when the
network transport is Opus. Native TTS sample rate is retained through PCM
transport and the persistent SoundCard player; WASAPI performs the final
device conversion. There is no software resampling restarted per TTS packet.

Set `"codec": "opus"` explicitly for a constrained network. The client sends
the selection as a WebSocket query and requires the worker/relay `ready`
response to echo it. There is no silent codec fallback. Both endpoints need a
compatible installed `libopus`. The current profile is 20 ms, 128 kbit/s mono
or 192 kbit/s stereo, fullband AUDIO, complexity 10 and constrained VBR; these
are codec settings, not measured network bitrates or a listening evaluation.

An explicitly installed Windows library can be selected with
`EMERGMESH_OPUS_LIBRARY` set to its absolute existing DLL path. An invalid
explicit path fails; it does not fall back to another DLL. Without that
variable, the loader uses `ctypes.util.find_library("opus")`. Native Windows
DLL loading and its dependencies still require validation on the actual
client. The PCM path does not load libopus.

If the worker encodes a native TTS rate other than 48 kHz into Opus, that worker
also needs the optional `soxr` package. The codec keeps one high-quality
`soxr.ResampleStream` per rendered segment and drains it once at segment end.
The endpoint's Opus result is consequently 48 kHz. A 48 kHz capture endpoint
does not itself need soxr solely to send capture or decode received Opus.
The codec emits lookahead/trim metadata and drains the tail before
`segment_end`; cancellation/reset discards tails instead of sending them.
Opus is lossy, and a decoded Opus stream must not be cascaded through another
lossy transport inside EmergMesh.

## Bounds and measurement semantics

Each direction retains at most six seconds of source PCM48. A raw 20 ms capture
packet does not reserve an inference ticket. When the worker identifies a
segment, the endpoint reconstructs that original source span from its bounded
history and submits one `Request`. Future/forged spans are rejected. A valid
but slow result that has already fallen out of the history is logged as
`segment_rejected: source_history_expired` without reconnecting either route.
The configured first-output age deadline may reject a result earlier than the
history bound. This is stale-speech protection, not evidence that the worker
achieved the deadline.

Capture time is an estimate: first `record()` return minus 20 ms, then the local
48 kHz sample counter for that epoch. It does not include a measured ADC or
driver buffering correction. The segmenter derives timestamps from the same
origin plus integer sample positions, including when Opus re-packetization
does not align with the raw 20 ms boundaries. The GPU treats those clocks only
as source metadata; it never compares them with its own monotonic clock.

The endpoint reports `capture_estimate_to_device_submit_ms` and
`device_submit_call_ms`. The former ends at the call to `player.play()`, before
actual DAC evidence. It leaves `onset_to_playback_ms: null`,
`actual_dac_observed: false`, and session playback acknowledgements at zero.
P50/P95 from those estimates must not be labelled mouth-to-ear latency.
Use measured loopback or a validated device clock for acceptance and preserve
the method alongside the result. Snapshot/event buffers are bounded; they are
diagnostic state, not a persistent acceptance report.

## Reproducible tests

Run from the repository root in an environment containing the endpoint test
dependencies. Tests inject audio devices and use synthetic samples; they never
open a real microphone/player. Opus tests use actual libopus and localhost
WebSockets. The optional native-rate test requires soxr and otherwise reports
a skip, which must not be counted as verified Opus support.

```text
python -m unittest labs.voice_translation.tests.test_endpoint -v
python -m unittest labs.voice_translation.tests.test_audio labs.voice_translation.tests.test_session labs.voice_translation.tests.test_prosody -v
```

On 2026-12-18, the endpoint plus kernel tests passed **53 tests** in the isolated Linux
test environment: Python 3.12.16, NumPy 2.3.5, SciPy 1.17.0, aiohttp 3.14.5,
soxr 1.2.0 and native libopus 1.5.2. Of these, 24 endpoint tests cover exact
device selection, raw history/ticket separation, late source expiration,
same-thread device lifecycle, blocked device mute, bounded network faults,
PCM local WebSocket transport, native-rate Opus tails over two segments, and
old Opus packets arriving after a mute/new epoch, and a real localhost WSS
handshake that requires both the selected private CA and a matching server
identity. The rest cover the shared
audio/session/prosody kernel. Test names and assertions are in
[tests/test_endpoint.py](tests/test_endpoint.py),
[tests/test_audio.py](tests/test_audio.py),
[tests/test_session.py](tests/test_session.py) and
[tests/test_prosody.py](tests/test_prosody.py).

These are not real-audio acceptance results. Before promotion, validate both
actual virtual buses and selected devices, server disconnect/recovery, mute
residual, underruns/clipping/echo, and original/new recordings on the same
licensed or consenting speech corpus. Measure first audible translated output,
RTF and per-GPU memory/utilization with the actual persistent models. Record
unsupported language/prosody features rather than labelling them achieved.
