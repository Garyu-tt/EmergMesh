# Live voice profiles: consent, scope and adapter contract

## Requirement and implementation status

For a speaker who explicitly permits identity transfer, the acceptance target
is translated speech perceived as that speaker speaking the target language.
Piper and packaged default voices are **transport/timing controls only**. A
fixed synthetic Piper prompt is a conditional Cosy smoke input, not a human
identity-transfer acceptance result. FLEURS CC-BY licensing does not grant
permission to extract or reproduce its speakers' identities.

Implemented in this revision:

- `voice_profiles.py`: session-local permission/profile lifecycle, consent
  capture boundary, bounded PCM enrollment, scoped revocable synthesis leases,
  private temporary WAV references, expiry/reset/close cleanup.
- CosyVoice3 and Chatterbox adapters accept optional `voice_profile` and
  `voice_binding` keywords. Setting `require_runtime_profile: true` requires a
  valid live profile for every call and disables fixed/default voice fallback.
- `voice_permissions.py`: a private preauthorized speaker/route mapping,
  integrity-checked evidence, bounded grants and a durable shared withdrawal
  ledger. The public client cannot select evidence paths or permission refs.
- `worker.py` and `Pipeline`: raw capture tap after permission, CPU Silero
  classification on bounded windows, per-direction/epoch job bindings,
  readiness gating, periodic expiry/withdrawal checks, and leased synthesis.
  Model generation and every paced output packet are fenced after reset or
  revoke. A shutdown callback invalidates profiles and closes authenticated
  WebSockets with code 1012 before waiting for native jobs to finish.
- `RemoteTTS` and `tts_worker.py`: separately authenticated bounded profile
  snapshots, per-request private reference lifetime, ephemeral cancellation,
  durable withdrawal, disconnect cleanup and native ModelSlot ownership.
- The endpoint exposes separate consent/enrollment/revoke controls, starts
  muted, sends configure before grant before PCM, and accepts translated audio
  only after matching current-epoch readiness. See [ENDPOINT.md](ENDPOINT.md).
- Lifecycle, adapter, private-authority, real localhost HTTP and WebSocket
  tests exercise synthetic PCM, permission fixtures and model doubles. These
  establish state/transport behavior, not voice similarity or neural quality.

**Still not established by this module:** deployment of this live path on the
GPU host, automatic diarization, automatic Cosy process recycle, real live
identity similarity, full expression transfer or the requested latency.
Attribution is an operator-configured single-speaker capture route, explicitly
declared in capabilities; it is not speaker recognition. A running Piper
pipeline remains a transport prototype. No human permission was invented by
the synthetic tests.
The operator subsequently supplied a recording in reply to the request for a
permitted voice-transfer sample. The main task records that existing
authorization as `current_test_only`; it may be used for that bounded test
without asking again. It does not automatically authorize enrollment of every
future conversation participant or widen the permission to indefinite use.

No result here establishes faithful pitch, emotional tone, rhythm, whisper,
laughter or individual timbre. Those require permitted real source material,
backend support, listening comparisons and actual timing/quality measurements.

## Lifecycle and isolation

Create exactly one `VoiceProfileStore` per authenticated WebSocket/audio
session, with a server-generated session identifier. There is no global voice
registry and no persistent speaker embedding store. The immutable `VoiceBinding`
contains **session id, speaker id, direction and epoch**. An incoming/outgoing
channel alone is insufficient to identify a person in a conversation.

The constructor requires a `verify_consent` callback with no permissive
default. That callback must validate a real permission record, its provenance,
speaker identity and session scope. A client boolean, an audio-dataset license,
or the mere existence of a hash is insufficient. The callback sees only consent
metadata. It receives no audio. The store permits only the `speaker_explicit`
basis for live human enrollment; synthetic fixed-voice smoke approvals belong
to the existing separate benchmark path.

`ConsentGrant` carries an opaque consent id, evidence digest/reference,
capture sample rate/channels, an explicit `not_before_source_frame`, and a
bounded lifetime. The trusted capture endpoint records the exact source-frame
boundary when the speaker gives permission. Audio wholly before this boundary
is ignored; a straddling packet contributes only its permitted suffix. The
server must preserve that source timeline without replacing it with its own
monotonic clock. No source PCM is inspected or retained by this module until
the matching grant has passed the verifier.

Enrollment accepts raw PCM capture packets of at most 120 ms. Rate/channel
changes or resampled source spans require an epoch reset. Duplicate sequence
numbers and overlapping source spans cannot add samples twice. An unexplained
gap restarts the pending enrollment window. Uncertain/overlapping speaker
attribution clears the buffer and invalidates leases. `speech` and
`isolated_speaker` are explicit decisions supplied by the trusted upstream
route; this module does not implement a VAD or prove that a segment contains
one speaker. Mixed conversation audio must not be labeled isolated just because
it arrived on one direction.

Default live-service limits:

| Resource | Bound |
|---|---|
| Initial reference | At least 6 s PCM and 3 s attributed speech |
| Enrollment window | At most 12 s; restarted if insufficient speech |
| Active scoped profiles | 8 per session |
| Sum of retained PCM buffers | 16 MiB per session |
| Concurrent leases | 2 per profile |
| One synthesis lease | 30 s, also bounded by remaining permission lifetime |
| Permission lifetime | Default 600 s; private service policy permits 1–600 s |
| Permission identifiers | 128 per session; reuse after revoke/expiry rejected |

A ready identity reference is frozen until revoked/reset or replaced by a new
verified grant. Subsequent emotion/whisper/laughter changes must travel as live
expression data, not silently replace the identity reference with arbitrary
audio. Enrollment delay is a real startup cost. It must appear in first-use
latency reporting; it cannot be removed from an end-to-end result by calling it
warmup. Steady-state latency may be reported separately with its scope explicit.

`revoke(binding)` immediately invalidates leases and removes the store's buffer
and owned temporary reference files. `reset(direction, newer_epoch)` also
invalidates all former scoped grants/profiles for that direction. Reconnect uses
a fresh store/session id. Repeated grants with the same active id are idempotent
and do not extend expiry; old revoked ids cannot restore a profile. A revoke
that races an unfinished consent verification wins: the late grant is refused.
`revoke_speaker(speaker_id)` covers both directions, including pending grants.
A revoked evidence record cannot be reused under a different grant nonce.
The trusted permission service must also record the human's revocation so a
new session cannot resurrect that permission.

A session/epoch reset is different from withdrawing the human's permission.
When an existing unrevoked permission explicitly covers the current test or
session, the verifier may issue a new scoped grant with a fresh `consent_id`
nonce against the same evidence. It need not ask the speaker again solely
because a buffer epoch changed. The profile must still be re-enrolled from
permitted current-epoch PCM. `consent_id` identifies that scoped grant; the
private `permission_ref` and evidence digest identify the underlying record.

The worker calls `sweep()` approximately every 100 ms while the session exists,
including idle periods, and `close()` in its finalizer. It rechecks the private
withdrawal ledger on the same watch loop. The TTS service checks its shared
ledger and request connection approximately every 50 ms. Every lease checks
expiry at use even without a recent sweep. These intervals are cleanup bounds,
not guarantees about native kernel cancellation or hardware playout.

## Local API and adapter use

The following illustrates the implemented typed adapter contract:

```python
store = VoiceProfileStore(
    session_id,
    verify_consent=verify_stored_speaker_permission,
    reference_root=private_session_tmpfs_directory,
)
store.reset("outgoing", epoch)
binding = VoiceBinding(session_id, speaker_id, "outgoing", epoch)

# Only after receiving and authenticating the speaker's explicit permission:
store.grant(verified_control_to_grant(control, binding))

# Tap original capture before ASR segmentation, with trusted attribution:
store.append(binding, raw_frame, speech=vad_speech,
             isolated_speaker=attribution_is_single_verified_speaker)

# Capture this exact binding into the translation job. Never obtain a newer
# current speaker binding after waiting for a model slot.
with store.acquire(job.voice_binding) as profile:
    for part in tts.synthesize(job.translation, job.target_language,
                               job.live_prosody,
                               voice_profile=profile,
                               voice_binding=job.voice_binding):
        # Recheck epoch/permission and playout deadline at the network and
        # endpoint boundaries as well; native model execution is not preemptible.
        send_if_job_is_still_current(part, job)
```

The required reference root is an existing private absolute directory. Use a
service-owned directory on tmpfs with mode 0700. Each leased WAV receives a
fresh private subdirectory and mode 0600. It contains the original enrolled
PCM at its capture rate; no normalization or lossless-to-lossy conversion is
applied here. The selected model frontend makes its own rate-specific copies.
Temporary files are removed on context exit or earlier revocation. Closed
leases cannot be reused. No waveform, speaker embedding, evidence reference,
evidence hash or filesystem path is included in `ProfileStatus` or logged by
the module. Public statuses contain only collection/ready state and durations.

Buffer overwrite is best effort, not secure OS erasure. Frames/copies owned by
capture code, filesystem caches and tensors already handed to a native library
cannot be retroactively erased by the store. On platforms that prohibit
unlinking an open reader, cleanup is retried during `sweep`/`close`; logical
permission is already invalid. The initial deployment target is the Linux GPU
worker. The endpoint must suppress pending audio immediately on revoke rather
than wait for native cleanup.

### Chatterbox cache behavior

The inspected 0.1.7 upstream implementation writes a new shared `model.conds`
inside `prepare_conditionals(audio_prompt_path)`. The R02 adapter serializes
calls, passes the current leased path explicitly every time, clears old
conditioning before the call, and releases the current speaker's conditioning
in `finally` **before yielding any audio**. Live mode restores `None`, so a
missing prompt cannot select a packaged voice. Separate fixed-voice benchmark
mode preserves its prior approved/default conditions. A revoked profile causes
the completed native result to be discarded.

This still uses Chatterbox's full-utterance generation. Cutting its waveform
into transport packets does not create native streaming. The earlier real
4 GiB GTX1050Ti timings were for packaged conditioning, not these live profiles;
profile extraction can add cost and must be measured independently.

### CosyVoice cache and interruption behavior

The adapter passes `zero_shot_spk_id=""` explicitly to `inference_instruct2`,
forcing extraction from this call's leased reference instead of a stored
`frontend.spk2info` speaker entry. It checks permission before each native
advance and before each emitted chunk.

The pinned stock CosyVoice3 inherits a streaming implementation that does not
put per-UUID token/mel dictionaries and its producer-thread cleanup in a
`finally` block. Closing a stream early therefore cannot establish that all
derived state was released. The adapter marks an interrupted instance
**unusable** and refuses further calls until its worker process is recycled.
It does not silently reuse that instance for another speaker. Native kernels
or producer threads already running may finish after revoke; emitted audio is
suppressed. The backend reports `recycle_required`, stops advertising profile
support for that instance, and the worker health response exposes
`voice_backend_recycle_required`. Automatic process replacement is not
implemented; an operator must recycle the isolated TTS service after native
work has drained. No arbitrary model dictionaries or GPU tensors are deleted
while a producer might still own them.

Primary inspected source:

- [Cosy frontend, pinned revision](https://github.com/QwenAudio/CosyVoice/blob/06becc8476ae40d1cb9afe8143e7311e650a301c/cosyvoice/cli/frontend.py)
- [Cosy streaming model, pinned revision](https://github.com/QwenAudio/CosyVoice/blob/06becc8476ae40d1cb9afe8143e7311e650a301c/cosyvoice/cli/model.py)
- [Chatterbox 0.1.7 artifact metadata](https://pypi.org/pypi/chatterbox-tts/0.1.7/json); inspected wheel SHA256
  `83782500e3ad4e7c919132e9d7eb8755f29f57c5bde5ec48c655ca23a4eb113c`.

## Public wire contract, version 1

The existing strict `configure` schema and EMV2/EMO3 audio envelopes remain
unchanged. A fresh epoch binds one operator-configured single speaker to one
direction. Multiple simultaneous speakers require separated attributed
streams or future diarization; direction and language are not identity proof.

`ready.capabilities.voice_identity` has this shape:

```json
{
  "version": 1,
  "enabled": true,
  "languages": ["ru", "en"],
  "identity_required": true,
  "attribution": "operator_configured_single_speaker",
  "speakers": [{"id": "operator", "directions": ["outgoing"]}],
  "enrollment_target_seconds": 6.0,
  "min_voiced_seconds": 3.0,
  "identity_quality_validated": false
}
```

`enabled` and `languages` are derived from the configured private authority and
the actual profile-capable backend. A Piper-only route advertises no profile
language. An absent policy gives baseline mode with `identity_required:false`;
an endpoint that itself requires identity must still refuse that baseline.
The listed RU/EN values illustrate current adapters, not validated Ukrainian
voice cloning or code-switch quality.

On an explicit UI grant, the endpoint flushes old playback and capture, creates
a fresh epoch, then sends `configure`, this control, and only then current-epoch
PCM. The session id comes from the authenticated WS; it is never supplied by
the client control. Current Windows capture is stereo 48 kHz.

```json
{
  "type": "voice_grant", "version": 1,
  "direction": "outgoing", "epoch": 7,
  "speaker_id": "operator", "grant_id": "fresh-scoped-nonce",
  "source_start_frame": 0, "sample_rate": 48000, "channels": 2
}
```

Unknown fields are rejected, including client-selected permission references,
proof hashes, paths or lifetimes. Before a grant the server drops incoming PCM
without enrollment or ASR. After a grant it excludes source samples before the
declared capture boundary, classifies 400 ms windows with CPU Silero, and
appends their original capture PCM to the bounded profile. Only one explicitly
configured speaker is attributed to that route. ASR may progress during
enrollment, but TTS is suppressed until the profile is ready. This suppression
can discard early prepared text; it is not delayed playback of an earlier
unapproved voice.

Public `voice_status` events contain only `direction`, `epoch`, `state`, opaque
`speaker_id`, `buffered_seconds`, `voiced_seconds`, and an optional bounded
reason. States include `awaiting_consent`, `enrolling`, `ready`, `expired`,
`revoked`, `backend_unavailable` and `recycle_required`. The endpoint accepts
segments/audio only for the current identity binding in `ready` state. It
produces silence while collecting; the user can select Original.

An explicit withdrawal is distinct from mute, reset or disconnect:

```json
{
  "type": "voice_revoke", "version": 1,
  "direction": "outgoing", "epoch": 7, "speaker_id": "operator"
}
```

The endpoint mutes and clears queues immediately, retains this withdrawal
across connection loss, and retries once on each new WS until a matching
`voice_status` with `state:"revoked"` acknowledges the requested epoch and
speaker. The worker accepts an old-epoch withdrawal, fences matching active
profiles, persists a speaker/direction/evidence-key withdrawal, and then sends
the ACK. Duplicate withdrawals are idempotent. A new session, epoch or nonce
cannot revive the same withdrawn permission. Mute/reset/disconnect alone do
not withdraw permission, but they discard the profile; reconnect never grants
enrollment automatically.

## Private authority configuration

Both primary worker and isolated TTS configuration include this optional
field, pointing to the same operator-provisioned private record and ledger:

```json
"voice_identity": {"permission_store": "/opt/emergmesh-speech/r02/private/voice-permissions.json"}
```

The JSON policy must contain exactly the following fields. This is a template,
not a fabricated permission record; replace the evidence path, digest and
reference with the actual current-test authorization outside public Git.

```json
{
  "schema": "emergmesh.voice_permissions.v1", "test_id": "voice-r02-current-test",
  "identity_required": true,
  "reference_root": "/run/emergmesh-r02/private-voices",
  "revocations_path": "/opt/emergmesh-speech/r02/private/voice-revocations.json",
  "grant_seconds": 600, "target_seconds": 6.0, "min_voiced_seconds": 3.0,
  "speakers": {
    "operator": {
      "directions": ["outgoing"], "single_speaker_route": true,
      "scope": "current_test_only",
      "evidence_path": "/opt/emergmesh-speech/r02/private/actual-permission.json",
      "evidence_sha256": "REPLACE_WITH_ACTUAL_SHA256",
      "permission_ref": "REPLACE_WITH_ACTUAL_CURRENT_TASK_REFERENCE"
    }
  }
}
```

Create private directories with mode 0700 and policy/evidence files with mode
0600, owned by the service account. Absolute resolved paths without symlinks
are required. The module does not create parent directories or infer human
authorization. It verifies the evidence digest and the explicit identity flag;
accepted evidence bases include `speaker_permission`, `speaker_explicit`, and
`operator_submitted_in_reply_to_voice_transfer_request`. It does not claim
independent biometric verification or permission for unrelated people/tasks.
The already submitted operator reference can be recorded under that exact
basis without asking for the same authorization again.

The Linux withdrawal ledger uses an interprocess lock, bounded hashed keys,
an atomic private replacement and file/directory fsync. Both processes reread
it so a missed cancellation RPC cannot revive a permission. A failed durable
write does not produce a successful requested-epoch ACK; the current process
also retains an immediate denial. Repairing a failed storage device and
restarting processes is an operator task; it is not claimed to recover a
withdrawal that was never durably stored.

## Internal TTS bridge

The private bearer-authenticated HTTP route `/v2/voice/synthesize` receives one
bounded request with `request_id`, text/language/prosody and `voice_profile`.
The snapshot contains the exact binding, grant nonce, capture boundary, actual
buffer start, capture rate/channels, voiced-frame count, remaining TTL and
base64 PCM. It never contains an arbitrary evidence path or permission ref.
The TTS authority validates its own preauthorized mapping before base64
decoding. A fresh per-request store imports the already-ready worker snapshot;
the voiced count is trusted worker VAD evidence, not a second neural VAD claim.

`/v2/voice/cancel` with `request_id` invalidates that ephemeral request. Bounded
short-lived tombstones cover cancel arriving before request registration.
`/v2/voice/revoke` with the binding withdraws the underlying speaker/direction
permission durably. A local lease watcher sends cancellation on reset/revoke,
and the service also monitors disconnect, TTL and the shared ledger. Reference
files and output are invalidated immediately; ModelSlot ownership remains
until a blocked native call really finishes. The adapter closes its generator
on early exit. A synthesis lease is retained while its already-generated
audio is paced onto the wire, so expiry or revoke still fences buffered output.

## Reproducible local checks

From the repository root, without model installs or GPU execution:

```bash
python -m unittest labs.voice_translation.tests.test_voice_profiles \
  labs.voice_translation.tests.test_voice_profile_adapters \
  labs.voice_translation.tests.test_voice_permissions \
  labs.voice_translation.tests.test_worker_voice \
  labs.voice_translation.tests.test_remote_voice_bridge \
  labs.voice_translation.tests.test_endpoint_voice
```

The shutdown test opens a real localhost WS, blocks a synthetic native TTS
call, invokes the actual application shutdown signal, observes code 1012 in
under one second, and verifies that the native slot remains held until its
thread finishes. This is server lifecycle evidence; the real equipment restart
and actual WASAPI recovery must still be exercised separately.

## Expression acceptance still required

Identity references and live expression have different lifetimes. The frozen
reference establishes a permitted speaker target; each source fragment needs
an independently timestamped expression record for pitch contour/confidence,
energy envelope, tempo, pauses, emphasis, question/exclamation, phonation
(including whisper), and nonlexical events such as laughter. Keep events aligned
to source sample positions across language changes. Do not treat punctuation
alone or a constant `exaggeration` value as equivalent to this signal.

Current Cosy controls are text style/tempo hints and punctuation; Chatterbox
uses punctuation and an exaggeration value. The current pipeline has not
demonstrated that either reproduces all required expression channels. An
adapter must declare unsupported channels and the acceptance report must retain
that gap, rather than relabel a fixed stock voice or generic emotional style
as successful same-speaker translation.
