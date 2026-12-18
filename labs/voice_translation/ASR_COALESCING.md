# Pending ASR batching and complete decode timing

This change is a scheduling candidate. Local synthetic tests exercise the real
worker consumer and source-clock bookkeeping. They do not measure a speech
model, audio device, recognition accuracy or achieved end-to-end latency.
Deployment and another measured audio-path run are still required.

## What the consumer changes

When a direction's ASR consumer takes a queued input, it may combine that input
with the next already-pending input. It never waits for more audio. At the
default 600 ms segmentation hop, the combined source span is at most 1.2 seconds.
At smaller configured hops the limit is twice the hop; it never exceeds 1.2
seconds. An existing single hop longer than 1.2 seconds is processed separately.

Both inputs must have the same captured context, cancellation event, epoch,
source and target language, and voice binding. Their original-rate PCM format,
source sample positions and capture clocks must be contiguous, with an
increasing sequence. Resampled, overlapping, replayed or discontinuous inputs
remain separate. PCM bytes are concatenated without resampling or changing
levels. Source start, capture time and onset remain those of the first input;
the sequence is that of the last combined input.

The earliest input queue timestamp remains the admission timestamp. A job that
already expired is rejected before it can absorb newer input. The existing
model-slot admission callback checks age and cancellation again after obtaining
the model. Neither the 2.5 second ASR queue-age budget, the 8 second prepared-job
budget, the endpoint start-age limit, nor the endpoint history window changes.

The queue still has two pending slots. An incompatible head stays in that queue;
the consumer does not remove and hold it in an extra external slot. Combining
two inputs does increase the maximum active input from 0.6 to 1.2 seconds at the
default hop. Consequently active input plus two refilled pending slots can hold
2.4 seconds of PCM rather than the previous 1.8 seconds. The transient
concatenation copy is also bounded by 1.2 seconds. This is separate from the
unchanged ASR context window, which retains at most eight seconds.

A final flag or empty final marker may finish the combined job; no batch crosses
a preceding final boundary. The existing bounded final drain remains. A merged
input is **one** LocalAgreement update: it cannot confirm its own hypothesis by
pretending to be two independently decoded audio updates. Fewer decoder calls
can therefore change when a prefix is confirmed. Recognition quality and real
latency need to be compared on the same recordings before adopting the change.

## Timing fields and their scope

The server already reports `asr_ms` for the whole ASR part of `Pipeline.prepare`.
That clock starts inside the prepare call, after the shared model slot and
executor dispatch. It includes internal waiting, resampling, VAD, decoding and
ASR postprocessing; it does not measure playback or external queue age.

A single `LocalAgreementContext.process()` can invoke the decoder twice: a source
gap can finalize the previous window without producing text and then decode the
new window. The existing nested `asr_model_ms` and `vad_ms` describe the last
recognition pass. They must not be interpreted as totals for that process call.

| Field under `asr_stream` | Meaning |
| --- | --- |
| `total_asr_decode_count` | Actual decoder callback invocations during this one `process()` call. |
| `total_asr_model_ms` | Sum of monotonic wall intervals around every decoder callback in this call. Includes time the callback waits for the OS or native runtime; it is not GPU kernel time. |
| `total_vad_ms` | Sum of all VAD callback wall intervals in the same call. |
| `asr_model_ms`, `vad_ms` | Existing timings for the last recognition pass. |
| `input_batch_jobs` | Original queued input jobs consumed together by this worker admission, including an attached final marker if present. It is not a decode count. |

Totals reset on each context call, including no-decode, replay and idempotent
final calls. A job with a final drain can make several separate prepare/context
calls; these fields are not cumulative for the entire job or session. Pending
calls retain diagnostics in the context even when no result is ready. A model
exception still propagates as a failure and does not create a successful
measurement event.

The four new fields pass through the existing finite scalar allowlist in
`segment_control.py`. The acceptance harness imports that same allowlist and
retains them through `control_diagnostics()`. No full acoustic arrays or unknown
nested fields are added, and the 8 KiB control-message budget is unchanged.
The worker and Windows endpoint must both receive the updated
`segment_control.py`; an older endpoint allowlist will omit the new diagnostics.

## Local regression checks

Run from the repository root:

```bash
python -m unittest -v \
  labs.voice_translation.tests.test_worker_coalescing \
  labs.voice_translation.tests.test_asr_total_timing
```

The deterministic blocked-consumer schedule places two contiguous 600 ms pieces
behind an active 600 ms piece. The prior queue behavior calls prepare three
times with durations `[0.6, 0.6, 0.6]`; the candidate calls it twice with
`[0.6, 1.2]`, preserving every PCM byte. This establishes reduced repeated work
for that backlog, not a measured model speedup or a sustainable arrival rate.

Other cases cover the earliest deadline after model-slot contention, a fresh job
behind an expired job, incompatible heads, final drains, immutable captured
contexts after an epoch change, repeated cancellation while a real worker thread
is blocked, and queue completion accounting. A deterministic two-decode fixture
separates a 530 ms last decoder interval from a 2,930 ms total, and checks that
the total survives both the wire builder and the acceptance evidence filter.

The candidate does not address capture-driver discontinuities, source-history
expiry caused by sustained overload, translation semantics, TTS naturalness or
the 1–2 second playback target. These remain separate acceptance measurements.
