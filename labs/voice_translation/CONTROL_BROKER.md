# VM control broker — source candidate

The VM page, outbound native control client and lifecycle hook are implemented
as a source candidate. **They are not yet deployed on VM106 or Windows.** The
local tests use real loopback HTTP/WebSockets and the real Endpoint with fake
device inventory; no capture/player/model is opened.

## One native audio runtime

The VM serves `/r02/` on the existing relay listener. The existing Windows
endpoint opens a separate outbound authenticated control connection to
`/r02/agent`. It attaches to the same Endpoint that owns both audio directions.
There is no second microphone, player, mixer or neural pipeline. Audio continues
through the current `/v2/stream` protocol.

The page calls the existing EndpointController's mode, grant and withdrawal
operations. It cannot change device IDs, languages, audio credentials, paths or
server permission documents. Device selection and Start remain in the native
Tk window. Both GUI modes begin Muted. Local Original/Translated/Muted, permission
buttons and Esc remain available; Esc requires focus in that local window.

Login, logout and control reconnection do not activate, resume or mute audio.
The page explicitly labels logout as leaving control without changing the sound
modes. Loss of the VM control connection does not disable the native stop button.

## Authentication and bounds

- The relay/GPU audio tokens, native-control token and browser operator code
  must all differ. Enabling control with reused credentials is rejected.
- The operator enters a separate randomly generated 32–256 character access
  code over verified TLS. No credentials are embedded in HTML, JavaScript, URLs
  or browser storage. The native bearer never enters browser responses.
- Browser login creates a random HttpOnly, Secure, SameSite=Strict `__Host-`
  cookie, path `/`, no Domain. At most four sessions last up to eight hours.
  Login permits a burst of ten attempts and replenishes one every twelve seconds.
- Browser mutations require the exact configured Origin and a separate session
  CSRF value. JSON bodies, including chunked input, are bounded to 4096 bytes.
- The native channel rejects Origin/Cookie headers, authenticates separately,
  admits one connected endpoint and limits messages to 16 KiB. Compression is
  disabled. There are at most eight pending commands and a two-second command
  acknowledgement deadline.
- The page uses no external scripts/fonts, sends a restrictive CSP and is not
  cached. Its snapshot is strictly projected from the existing public schema:
  no device IDs, URLs, audio, transcripts, model reference paths or credentials.

This is a single-operator prototype, not a multi-user authorization directory.
Existing server-side participant authorization remains authoritative. Checking
the page's permission checkbox cannot create a permission document or authorize
an otherwise unapproved speaker.

## Freshness and uncertain outcomes

The native client publishes an allowlisted snapshot every 500 ms. A broker
snapshot older than two seconds cannot activate a route or start enrollment.
The native controller independently requires a recent native-clock view
(default three seconds) and unchanged route epoch. It retains at most 32 views
and 64 recent command results. Rebinding a command ID to another payload fails.

Snapshot capture, command application and their socket writes are serialized
together. An independently reproduced race showed that ordering socket writes
alone let a delayed older Muted snapshot replace an acknowledged Original state.
The regression now requires that this cannot occur. A stalled native control
write is bounded to one second and ends that connection rather than collecting
an unbounded queue.

Browser HTTP polls are fenced independently: each command invalidates and aborts
an older poll, marks its displayed state stale, and requests fresh state after
all outstanding commands finish. An older response cannot overwrite a later
acknowledgement as fresh. GET/POST requests are bounded to 1.5/3.5 seconds;
displayed freshness includes request roundtrip and time elapsed in the browser.
The exact delayed-poll regression is reproduced with the real page JavaScript
and a synthetic DOM/fetch, separately from actual browser acceptance.

Explicit Muted and withdrawal can use an older view, but still require the
current controller instance, direction and permitted participant. Each control
reconnect creates a new controller ID. The previous controller is deactivated
under the same lock as apply: queued old operations cannot execute after that
fence. An operation that already entered its native method may have executed.

A lost acknowledgement is therefore **outcome unknown**. Commands are never
automatically replayed. The page refreshes actual state and keeps local stop
guidance. Its global mute button requires acknowledgement from all selected
directions before reporting that all local mode changes were accepted.

`applied_locally` confirms only the native method's acceptance. It does not
confirm DAC silence, completed enrollment, speaker similarity or durable remote
withdrawal. Withdrawal remains pending per direction until the worker reports
it. That acknowledgement is not an independent durable-ledger audit.

## Lifecycle and source entry points

[control_agent.py](control_agent.py) supplies `ControlAgent(existing_endpoint, …)`.
The optional `run_gui(..., control_factory=...)` hook uses
`EndpointControlLifecycle` from [endpoint_control.py](endpoint_control.py).
It starts the existing Endpoint and then its control client. Control startup
failure stops and joins the same endpoint, avoiding orphan capture. Close stops
local audio before waiting for control-network cleanup.

The control connection has a one-second reconnect delay and no retained command
queue. TLS certificate/hostname verification remains enabled. Plain HTTP/WS is
limited to loopback tests or an authorized local tunnel. The ordinary endpoint
entry point does not enable the new connection unless explicitly selected.

## Preparing deployment

These are source instructions, not a target deployment receipt. Pin/review the
sources, preserve existing bytes and service settings, and replace source only
with the owned endpoint stopped. No firewall or trust-store change is performed
by these modules.

The relay adds `--control-origin https://control.example:18765` to its existing
TLS listener invocation. The exact browser Origin must match. Existing protected
environment settings retain `EMERGMESH_VOICE_TOKEN` and `EMERGMESH_GPU_TOKEN`.
Separate protected values provide `EMERGMESH_CONTROL_AGENT_TOKEN` and
`EMERGMESH_CONTROL_OPERATOR_TOKEN`. The latter is the operator's login code;
neither control token belongs in the audio route JSON or command line.

On Windows, with the existing audio token and separate control token loaded into
the owned process environment, start the existing GUI through:

```powershell
python -m labs.voice_translation.control_agent `
  --config C:\private\endpoint.json `
  --control-url wss://control.example:18765/r02/agent `
  --control-ca-file C:\private\control-ca.crt
```

The operator still selects Start locally. The JSON uses the existing
EndpointConfig schema (token environment-variable name, never a token value).
An acceptance-harness config with extra fields such as `token_file` is a
different schema and must not be passed directly to this entry point.

## Local checks and remaining acceptance

Fifteen new tests exercise actual loopback HTTP/WebSockets, the real native
control client, controller and Endpoint methods. They cover authentication role
separation, cookie flags, Origin/CSRF, permission injection, independent mode and
consent operations, stale views, control reconnect, lost acknowledgements,
disconnect during a pending command, logout, strict public projection, URI and
token validation, deactivation and startup cleanup. Existing controller/relay
tests remain applicable.

At this source checkpoint, the complete voice-translation suite ran 431 tests:
429 passed and two skipped. The new/control/relay subset independently passed
29 tests, and the separate JavaScript delayed-poll regression and syntax check
passed. The first complete run in the isolated worktree lacked its ignored
licensed FLEURS WAV fixtures; nine existing files were copied from the original
checkout with their manifest hashes verified, and the full suite was rerun.
No corpus content, scoring threshold or test was changed to suppress that error.

```bash
python -B -m unittest -v \
  labs.voice_translation.tests.test_control_broker \
  labs.voice_translation.tests.test_control_snapshot_order \
  labs.voice_translation.tests.test_endpoint_control \
  labs.voice_translation.tests.test_relay
node --check labs/voice_translation/control_page.js
node labs/voice_translation/tests/test_control_page_snapshot_order.js
```

Outstanding: independent source review, browser interaction/accessibility,
actual deployment with authenticated commands reaching the same Windows process,
measured control responsiveness during real audio, withdrawal during accepted
translated playback, and connection-loss behavior. These source tests establish
no model-quality, latency-target, DAC, physical-microphone, voice-identity or
full-duplex acceptance.
