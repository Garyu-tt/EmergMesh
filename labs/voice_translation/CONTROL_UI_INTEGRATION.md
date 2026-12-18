# Control UI integration with the existing EmergMesh endpoint

Status: a source candidate now includes the VM broker/page, separate browser
authentication, an outbound native client and a lifecycle hook into the existing
Tk endpoint. It is not deployed on VM106 or Windows. Local tests use real
HTTP/WebSockets and the existing Endpoint with fake device inventory, without
opening audio devices or models. See [CONTROL_BROKER.md](CONTROL_BROKER.md) for
the implemented contract, invocation and remaining target acceptance.

## Earlier integration analysis

The following analysis records the design before the broker/client were added.
References below to a future broker, listener or lifecycle hook describe that
earlier source state; current implementation details are in CONTROL_BROKER.md.

## Existing implementation

In this checkout the actual control interface is the Tk window in
[`endpoint.py`](endpoint.py), `run_gui()`. It creates one `Endpoint` instance and
calls its existing methods for the two independent audio directions. The VM-side
[`relay.py`](relay.py) exposes health and the native audio WebSocket; its audio
connection rejects browser `Origin` headers. The current native UI and audio
transport should be reused rather than replaced by another translator project.

| Existing method | Actual responsibility |
| --- | --- |
| `set_mode(direction, mode)` | Original, Translated or Muted; invalidate the route's previous epoch, history and pending playback permissions |
| `grant_voice(direction, speaker_id, single_speaker_confirmed=True)` | Explicitly request a server-preauthorized speaker; reset the route before live enrollment |
| `revoke_voice(direction, speaker_id)` | Mute locally and retain withdrawal until an authenticated worker acknowledgement |
| `permitted_speakers(direction)` | Present the server's permitted participants for this direction |
| `pending_voice_revocations()` | Distinguish a local withdrawal from a server acknowledgement |

Sending `configure` directly to a GPU worker is insufficient for a user-facing
mute: the Windows endpoint owns local Original playback, WASAPI handles and the
last queue before device submission. The UI command must reach that same native
`Endpoint` instance.

## Smallest practical VM-hosted path

The VM can host a small control page and broker, with one outbound authenticated
control connection from the existing Windows endpoint process. Audio continues
through the current native PCM/Opus path. The browser does not receive worker or
relay bearer credentials, reference audio, consent evidence files, or device IDs.

```mermaid
flowchart LR
    Browser[Browser control page] <--> Broker[VM control broker]
    Agent[Native endpoint wrapper] <-->|Control commands and status| Broker
    Agent --> Endpoint[Existing Endpoint instance]
```

The native agent initiates the connection to the VM; no inbound listener or
firewall opening on the laptop is required. The broker serves only one selected
endpoint identity to the authorized operator. It should keep at most a small
bounded set of outstanding commands, match acknowledgements by command ID, and
discard pending commands on disconnect. Reconnection must obtain a fresh native
instance/view before allowing any operation that starts audio or enrollment.

Browser authentication and native-agent authentication are separate. Backend
bearer credentials stay in their existing OS environment/private configuration.
A browser session must not be authenticated by embedding those credentials in
HTML, JavaScript, URLs, localStorage or fetch headers. The current relay has no
operator browser session mechanism; choosing and wiring that mechanism is a
remaining integration step, not something implemented by this module. Retain
TLS identity verification, same-origin request checks and CSRF protection when
adding the broker.

There is one concrete lifecycle constraint: `run_gui()` currently keeps its
`runtime` inside a closure and has no injected runtime/controller factory. A VM
page cannot attach to that object from another process. After the frozen audio
tests, add a small explicit creation/teardown hook to `run_gui()` or compose a
new entry point around the same existing `Endpoint` class. Do not start a second
audio endpoint on the same WASAPI buses to obtain a control channel. Preserve
the native local mute/escape control independently of the VM connection.

## Reusable controller added here

[`endpoint_control.py`](endpoint_control.py) provides
`EndpointController(existing_endpoint)`. It creates no devices, network
connections, threads, models or credentials. It invokes only the existing
methods above and preserves the endpoint's route locks and epoch logic.

`view()` returns an allowlisted snapshot suitable for the control broker:
direction modes and epochs, connection state, source/target language, permitted
speaker IDs, enrollment progress and per-direction withdrawal state. It excludes
device IDs, URLs, environment-variable names, event logs, transcripts, audio,
prompt paths and token values. Actual E2E latency and voice-similarity acceptance
remain unset/false; controller responsiveness is not an audio-quality result.

An opaque `controller_id` identifies this in-process controller instance. A
`view_id` is a short-lived freshness reference generated using the native
process's monotonic clock. Neither identifier grants access; the future transport
must authenticate requests before invoking `apply()`.

Example command generated from an actual view:

```python
view = controller.view()
command = {
    "version": 1,
    "controller_id": view["controller_id"],
    "command_id": "0123456789abcdef0123456789abcdef",  # new per operator intent
    "view_id": view["view_id"],
    "expected_epoch": view["routes"]["incoming"]["epoch"],
    "direction": "incoming",
    "operation": "set_mode",
    "mode": "Original",
}
result = controller.apply(command)
```

The allowed operations are `set_mode`, `grant_voice` and `revoke_voice`. Grant
requires a permitted `speaker_id` and the explicit boolean
`single_speaker_confirmed=True`. A browser cannot supply a permission document,
reference path, URL, token or proof through this adapter. The existing worker
still independently verifies its private permission authority.

Operations that start Original/Translated playback or enrollment require a
recent view and its still-current direction epoch. The default freshness window
is three seconds, evaluated entirely on the native process's clock. An explicit
Muted action or permission withdrawal can act without a fresh view, but still
requires the exact controller instance, direction and permitted participant.
This keeps stop/withdrawal available when a page's status is stale. No other
direction is modified.

The retry-result cache holds at most 64 accepted commands. Within that cache,
repeating the same command ID and payload returns the current view without
executing the command again; rebinding an ID to another payload is rejected.
Enrollment also changes its native epoch, so replay after cache eviction cannot
reuse the old activation view. This is a bounded retry contract, not an unlimited
exactly-once delivery service. At most 32 recent views are retained.

`result="applied_locally"` means only that the native endpoint accepted the
operator intent. It does not claim that enrollment, remote revocation, actual
speaker silence, or voice transfer has completed. Withdrawal status is filtered
per direction; a pending outgoing withdrawal does not hide an incoming server
acknowledgement. A server acknowledgement is not represented as an independently
audited durable ledger receipt.

## Validation and remaining work

Nine local tests exercise the real unmodified `Endpoint` with injected device
inventory and no started device/network threads. They verify route isolation,
native capture reset on grant, retry idempotency, stale-view and reconnect fences,
stop/withdrawal despite stale status, permission-field rejection, per-direction
acknowledgements, redaction and bounded caches.

```bash
python -B -m unittest -v labs.voice_translation.tests.test_endpoint_control
```

The remaining minimum implementation is the VM broker/page, its operator
authentication, an outbound native control adapter, and the explicit lifecycle
hook. It then needs real mode/grant/revoke testing against the same endpoint
process and selected devices. None of those hardware or browser acceptance
results is implied by these in-process tests.
