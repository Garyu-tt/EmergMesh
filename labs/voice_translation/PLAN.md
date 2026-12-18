# Distributed Voice-to-Voice R02

Status: implementation and measured lab acceptance in progress. This module is
part of EmergMesh, extending the existing EmergMeshAudio-R01 client route. It is
not a completed production deployment.

## Contract and ownership

- The local session owns route selection, capture timestamps, epoch, bounded
  playback and immediate mute/original selection. Each direction is independent.
- Original PCM stays at the source rate (up to 48 kHz). Model-specific resampling
  happens on a separate inference copy. The synthesis rate is preserved until
  the last device conversion. PCM16 is the default transport; optional Opus is
  negotiated explicitly and never chained to another lossy codec.
- The inference worker owns persistent ASR, MT, TTS and DSP adapters. Capabilities
  explicitly report languages, input/output rates, genuine streaming support,
  prosody controls and the exact device. Unsupported routes fail visibly.
- Voice identity transfer requires an explicit consent reference. Default
  prosody carries no speaker embedding or source voice reference.
- Each control change invalidates queued/in-flight output with an epoch. A
  disconnect mutes translation; original requires explicit user selection.
  Reconnection cannot replay a previous epoch or clear a user mute.
- Captured onset and playback evidence use the same local monotonic clock.
  Server timings describe stages, never claimed microphone-to-ear latency.
  No playback acknowledgement means no end-to-end measurement.
- Resource bounds cover sessions, frames, requests, inference concurrency,
  queues, segment duration and response size. Authentication is mandatory for
  non-loopback listeners; inference routes do not execute caller commands.

## Acceptance before promotion

Test protocol validation, direction/epoch isolation, cancellation while a model
is blocked, reconnect without replay, queue saturation, original PCM fidelity,
sample-rate conversion, honest streaming flags and prosody absence for silence.
Then run the identical licensed/consenting audio corpus through old and new
backends, measuring warm/cold stages, RTF, per-GPU VRAM and utilization, client
onset-to-playback p50/p95. Test real virtual endpoints, two-way sessions and a
temporary server disconnect. Synthetic tests cannot satisfy these live gates.

## Deployment and rollback

Use the existing authorized JediControl transport and verified hosts. Inspect
VM/storage/device capacity before staging an isolated VM and services. Do not
replace system CUDA, drivers, current audio routing or the old client silently.
Deploy model families in separate pinned environments. Keep the existing route
available for comparison and rollback; activate only an explicitly selected R02
session. Stop the R02 service/session and restore its previous selection to roll
back. No existing VM or user data is deleted.

## Source recovery

2026-12-18: GitHub main was 5f7cde8cb0502113d790866e8cf30e08a0af3750,
with design README only. Existing R19 architecture and Vox policy were read from
docs/r19-master-architecture at 1379584fa5f781d4432c461e2b5ffd3891d6c0f9.
Native EmergMeshAudio-R01 modules were read from the authorized Windows host;
its phrase pipeline, gateway and explicit WASAPI endpoint design are the
migration baseline. No unrelated draft branches are merged by this change.
