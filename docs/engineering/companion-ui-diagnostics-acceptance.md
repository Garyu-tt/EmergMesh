# Companion UI diagnostics — acceptance record

Status: portable instrumentation candidate; Windows qualification remains open.

## Scope

The diagnostics collector is opt-in and application-local. It records fixed numeric message categories and elapsed phase timings. It must not collect key values, pointer coordinates, identifiers, document contents, clipboard data, endpoints, tokens, or foreign-window state.

The collector is evidence gathering, not a diagnosis. A large phase duration is not proof of process CPU consumption: timers use a monotonic wall clock, may include blocking/driver time, and some phases nest.

## Portable gate

The focused candidate is tracked in [PR #1730](https://github.com/Garyu-tt/EmergMesh/pull/1730), stacked on the diagnostics work in #1587.

The candidate reports 35/35 portable diagnostics checks passing. The portable gate compiles the standalone C++20 test with warnings treated as errors and runs it without requiring the private ExoUI checkout.

Required portable invariants:

- Disabled collection performs no event collection or clock reads from count/timing entry points.
- Storage remains fixed and bounded: at most 300 one-second buckets, each at most 512 bytes; recorder object at most 256 KiB.
- Overflow increments an explicit counter; it never wraps or erases earlier buckets.
- Totals retain events beyond the timeline boundary.
- Export includes trailing idle seconds without installing a timer.
- JSON numbers are decimal and locale-independent, regardless of destination stream flags or locale.
- A failed or incomplete report is not accepted as a successful measurement.

## Windows acceptance still required

The portable gate does not replace the native Windows build and runtime check. The existing native workflow has a private EXOUI_READ_TOKEN preflight. If that credential is unavailable, the workflow must report the dependency gate as blocked; it must not skip the dependency and claim Windows qualification.

For a Windows run, retain:

1. Exact source commit and executable SHA-256.
2. ExoUI source revision and dependency lock.
3. Owned process ID and external CPU sample receipt.
4. Command line and fresh output path.
5. Complete report with completed=true, process exit code and elapsed interval.
6. Separate real-activity and idle measurements; do not discard unfavourable runs.

An existing report destination must remain untouched. A missing, empty, truncated, incomplete, or hash-mismatched report is not evidence of a successful run.

## Release boundary

This work does not establish a stable UX release, identify the R5 idle-CPU root cause, or qualify physical hardware. Any later optimization requires a separately reviewed hypothesis, a reproducible before/after trace, and unchanged functional UI tests.
