# Companion 0.6: first read-only integration with the existing R05 gateway

## Audited upstream contract

The current documented backend is the **in-process R05 workspace gateway**:

- Repository: `Garyu-tt/EmergMesh`, PR #1575.
- Source commit: `5f9598e788a25cc24ee69f9c431159de57c936ad`.
- Contract: `docs/r05-workspace-gateway.md` at that commit.
- Implementation: `api/workspace-gateway.mjs`; it owns authorization and scope filtering.

It accepts the v1 envelope `{"version":1,"kind":"workspace.list"}`. An authorized result is
`{"ok":true,"workspaces":[{"workspaceId":"…","epoch":7,"active":true}]}`.
Only explicitly granted workspaces in the verifier's current tenant are included.
`active` describes **desired state**. It is not a measurement that a VM, agent,
desktop, or network connection is online.

This upstream contract is explicitly an offline slice: no HTTP listener,
production identity provider, revocation authority or effect dispatcher is
implemented there. The voice R02 `EndpointController` at
`d612a726d7ce2777229495a081038202e546baa4` is also in-process and explicitly
requires a future authenticated broker. Neither is represented as an already
deployed registry service.

## Native boundary

`em_live` is portable C++20 with a narrow injected `IGatewayChannel`. It sends
only the exact R05 list envelope. It cannot issue freeze/thaw or any device,
remote-desktop, terminal, file, power, administrative or policy action.

`em_http` implements that channel with Windows WinHTTP. Endpoint configuration
uses the existing per-profile settings and Windows Credential Manager. The
credential provider is called on every request; username and demo role are
never authority. The bearer is kept in move-only wiped buffers, never written to
settings, reports or command arguments. The consumer must stop the transport
before destroying its credential provider/Agent.

The service must validate credentials and current scope for every request. TLS
uses the Windows trust store and certificate checks. URI credentials, queries,
fragments, redirects and ambient Windows authentication are refused. There is
no HTTP downgrade. Plain HTTP is permitted only for literal loopback with an
explicitly selected isolated-lab connection. The current adapter does not use a
system/corporate proxy or certificate pinning; deployments needing either must
add and accept that capability separately.

The UI receives `Snapshot.workspaces`, separate from `Snapshot.devices`.
Unknown device observations, organizations, departments, users, roles and
telemetry remain unavailable. A neutral source label is not an authenticated
person. `sourceObservedAt` is the client's response receipt time, not the
server's observation timestamp.

## Failure, lifetime and bounds

- One asynchronous worker per connection. `snapshot()` performs no network I/O.
- Poll interval 100–60,000 ms; freshness at least the poll interval, at most
  120,000 ms. Defaults are 2 s polling and 10 s freshness.
- Responses at most 64 KiB, at most 256 workspace rows (upstream grant limit),
  ASCII identifiers at most 96 characters, epoch at most JS's safe integer.
- Strict exact schemas; duplicate keys/IDs, unknown fields, invalid types,
  unsorted lists and trailing JSON fail closed. No truncated “successful” list.
- HTTP denial, timeout, malformed result, exception or stale age clears visible
  workspace rows. Previously accepted rows never act as cached authorization.
- The current connection rejects a lower known epoch or a changed desired state
  at the same epoch, including after a row disappears from the authorized list.
  This is observation history only, never cached authorization. The history is
  bounded to 4,096 distinct IDs per connection; a response introducing more
  IDs is rejected atomically, with rows hidden. A new connection is required
  to accept additional IDs. New connection establishment is explicit.
- `stop()` closes the publication gate before cancelling network work. Late
  responses cannot republish. Worker cleanup is joined when the transport dies.
  No detached worker or unbounded retry is used.
- Demo and Live factories remain separate. `Core.installLiveTransport` rejects
  a Demo transport. Live does not fall back to demonstration fixtures.

The WinHTTP request uses 1.2 s resolution/connect/send/receive timeouts and a
four-second body deadline; cancellation closes the owned request handle.
There is no claim of an independently measured ≤100 ms physical session stop:
this connection has no capture/input/media effects. The native integration test
records actual local cancellation/worker cleanup time.

## Isolated actual-gateway bridge

`labs/r05-readonly-bridge.mjs` is a new **lab-only transport adapter**, not a
newly invented production API. It imports the actual pinned upstream gateway;
its four execution files are checked against `r05-upstream.lock.json` before
loading. No copied gateway implementation lives in the application.

Each launch creates a fresh SQLite database in a unique disposable directory,
binds only `127.0.0.1`, exposes POST `/r05` for `workspace.list`, and refuses all
write envelopes before dispatch. It never opens an existing user database.
Its explicitly synthetic lab workspaces and credentials are only in the lab
host, never an import of the production native client.

A server-owned private credential file defines a random bearer, expiry, actor,
tenant and explicit grants. The existing gateway calls a verifier that reads
this current file on every request. Removing a grant, revocation, expiry or an
invalid file takes effect without a cached principal. This is disposable lab
authentication, not a production identity provider.

Every served read/refusal is synchronously appended and flushed to a local
sequence-numbered audit journal. A failed audit write prevents publishing the
response. No credentials or raw response errors enter the journal. This lab
journal is not claimed to be a production tamper-evident audit service.

Run with the project's pinned Node 22.16.0 and an exact upstream checkout:

```text
node companion/native/labs/r05-readonly-bridge.mjs R05_CHECKOUT PRIVATE_LAB_DIRECTORY
```

The launcher outputs only the loopback endpoint and the private credential-file
path. It does not print the token. Import it into an isolated Companion profile
with the normal credential-store flow. Select the isolated R05 lab explicitly.
Stop the host with Ctrl+C; disconnect Companion; remove only this disposable
lab's profile, credential and runtime directory after retaining its evidence.

## Verification

`tests/live_tests.cpp` tests the decoder, bounds, role separation, denial,
freshness, stale epochs, mode replacement and late-response cancellation.
`tests/r05_bridge_integration.mjs` exercises the real upstream gateway, SQLite,
HTTP, per-request scope, denied writes, expiry, revocation, recovery, audit and
zero operation/outbox mutation. With a native decoder executable it checks the
actual C++ projection of the server's real result.

On Windows, pass `EmergMeshLiveHttpTests.exe` as the third argument. This adds
actual WinHTTP requests, revoked-scope clearing, restored-authority recovery and
local cancellation. The harness passes a disposable token through the child
environment and removes it immediately after reading. No credential appears in
arguments or output. The executable's fixed diagnostics cannot echo server data.

```text
cmake -S companion/native/tests/live_standalone -B build/r05
cmake --build build/r05 --config Release
ctest --test-dir build/r05 -C Release --output-on-failure
node companion/native/tests/r05_bridge_integration.mjs R05_CHECKOUT NATIVE_DECODER [NATIVE_HTTP_TEST]
```

The independent `companion-r05.yml` workflow uses the same-repository pinned
checkout and Node 22.16.0 on Windows and Ubuntu. It has no ExoUI dependency and
does not conceal the separate GUI workflow's missing `EXOUI_READ_TOKEN`.

For a real interactive Windows session, `tests/r05_visual_integration.mjs`
starts the same pinned upstream with a fresh database and a 60-second scoped
credential, then runs the ordinary Companion WinHTTP worker through the native
window. It requires the verified Node 22.16.0 executable and new absolute paths:

```text
node tests/r05_visual_integration.mjs R05_CHECKOUT EmergMeshCompanion.exe C:/qa/new-live-captures C:/qa/new-live-report.json
```

The harness passes the disposable bearer only in the child environment. The
application creates a credential in its fresh profile's Windows Credential
Manager namespace and removes it before exit. Nine freshly presented hardware
frames cover both themes, the workspace list, unavailable sources, Zephyr and
the stopped state. The report retains PNG hashes, capture dimensions, frame
numbers, local stop time, the application's binary hash and the secret-free
read audit. Database revision and operation/outbox tables must remain unchanged.
The thirty-second process limit first requests a graceful close of this exact
child; forced termination fails acceptance. A failed profile is retained if
credential removal cannot be established, so its exact namespace can be cleaned
up without touching ordinary user credentials. Synthetic lab workspace labels
remain explicit in this evidence; these images do not establish production
device, identity or telemetry support.

## What remains absent, explicitly

There is no documented production API in the audited sources for registered
device inventory, observed power/reachability, organization/department/user/role
directories, measured network latency/bandwidth, notifications, or server-side
user preferences. Those source capabilities stay unavailable. Local Companion
preferences continue through the existing Agent settings store.

The next integration contract must identify the authoritative registry and
observation services, current identity/grant verifier, source revisions and
freshness, revoke/expiry semantics, durable audit and consent/revocation for
effectful sessions. This first adapter intentionally introduces no administrative
operation or authenticated identity claim that the existing service cannot
establish.

Rollback: disconnect/remove the R05 adapter, stop the isolated host and retain or
delete only its disposable state. The adapter sends no mutation, so it leaves no
desired-state command to undo. Returning explicitly to Demo restores the
existing four-role demonstration only.
