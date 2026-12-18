# Personal entry over the current R05 source

This is the first integrated slice of [Personal Device First #1580](https://github.com/Garyu-tt/EmergMesh/issues/1580), built on Companion `097875c2edcb35780bac149f30cbde65bb0cce01`. It retains the existing native application, ExoUI and the exact R05 `workspace.list` boundary.

## Current supported behavior

- An explicitly saved Live profile with its configured endpoint and existing Windows Credential Manager token resumes that source once at normal startup. Demo profiles and automated QA/visual runs do not resume network I/O. There is no token read from an arbitrary endpoint or plaintext settings file.
- Enter uses an existing token. If absent, the native dialog asks for one token and stores it in the current endpoint/profile namespace. Accepted token replacement immediately disconnects the previous scope before optionally entering again. Cancelling the dialog leaves the existing token untouched.
- Repeated Enter calls while the worker is present do not create another connection. Cancel/Disconnect closes the existing publication gate and cancels its HTTP request. A late reply cannot restore the stopped rows.
- A confirmed empty assignment, one workspace, several workspaces, denied authorization, a missing/unusable credential, an unavailable source and pending verification have distinct presentations. Only the exact fresh supported source supplies the workspace records.
- One workspace is shown directly as a card. Multiple workspaces use the existing ExoUI table. IDs, epoch and desired state come from the server. They are not machine names, measured power or guest readiness.

No desktop start/connect control is presented. R05 supplies no usable power/readiness/desktop capability. The full #1580 one-click workflow remains open until the existing server and transport adapters provide those facts and actions. #1581 owns SharedSession authority separately; this slice changes no server lifecycle or media authority.

## Implementation boundary

`personal_workspace.hpp/.cpp` is a portable presentation function, not an authorization service. `ITransport`, the WinHTTP TLS/credential policy and the R05 decoder remain authoritative at their existing boundaries. The application adds a normal startup hook and narrow changes to `connectLive`, `liveOverview` and the credential dialog. Timers, motion, graph input and the ExoUI dependency are unchanged by this slice.

No network operation runs from the view renderer. Existing polling and freshness limits remain in the R05 adapter; a local stop is immediate at the publication boundary, while a server-side revocation is observed on the next bounded request. A disconnected worker is not evidence that a guest, power operation or remote desktop was stopped.

## Tests and limits

`EmergMeshPersonalWorkspaceTests` exercises the portable view through the actual R05 transport with a controlled channel: authenticated 0/1/N lists, scope reduction, denial, missing credential, network failure, unsupported actions for every UI role, saved-profile resume prerequisites and a valid reply released after stop. It does not open a real network or Windows device.

The existing `r05_bridge_integration.mjs` + `EmergMeshLiveHttpTests.exe` runner now checks the actual loopback HTTP/WinHTTP path through 2 → 0 → 1 → 2 authorized assignments, then denial, recovery and local stop. Source-owned grants change in the disposable verifier; request fields cannot select a tenant. The same test still proves that reads/refused writes leave control state, journal, outbox and delivery receipts unchanged.

```bash
cmake -S companion/native -B build/portable -DCMAKE_BUILD_TYPE=Release -DBUILD_TESTING=ON
cmake --build build/portable --parallel 2
ctest --test-dir build/portable --output-on-failure
```

The complete pinned ExoUI source must be initialized or supplied via `EXOUI_SOURCE_DIR`. For the real R05 integration use pinned Node 22.16.0 and the exact `labs/r05-upstream.lock.json` sources, as described in [live-r05.md](live-r05.md). On Windows pass the native decoder and WinHTTP test EXEs to the existing runner.

The extended `r05_visual_integration.mjs` runner prepares 55 actual application captures. A private phase-file handshake changes only server-owned lab grants: initial two rows, authenticated zero, one long workspace ID, two, reduced scope, denial and recovery. Each phase waits for a new actual R05 revision. Zero/one/several states are captured wide and narrow at five explicit renderer DPI values from 100% to 200%; long cards also have a scrolled view. Metadata binds each PNG to a fresh hardware Present, exact source IDs, current personal status and real window dimensions. It does not claim that Windows OS scaling was changed.

The same harness then stops the first worker, retains only its disposable saved Live profile and WinCred entry, and starts a second **ordinary** instance with `--profile` and `--benchmark`. No token or endpoint is passed to the second process. Two authenticated reads after the first worker stopped, plus the second PID's first hardware frame, establish the normal startup authorization path. The second instance must close gracefully before the first erases the exact disposable credential. This is authorization and lifecycle evidence; the second instance's post-authorization UI is not separately captured. The entire handshake exists only inside the explicit fresh-profile loopback visual test; there is no new ordinary-startup test hook.

`r05_visual_phases_tests.mjs PINNED_R05_SOURCE` qualifies the server side without Windows, including actual zero/one/several/denied responses, rejection of reordered or injected phase files, and unchanged SQLite state/journal/outbox. Its report explicitly records the running Node version and `windowsUiTested: false`.

Physical Windows acceptance remains a separate required run: the harness code is not itself a recorded Windows pass. Token-dialog cancel/replacement, repeated Enter, expiry, cancellation while a request is pending, physical keyboard/pointer focus and visual review remain additional gates. Known UX/performance defects continue to block stable status under #1584.
