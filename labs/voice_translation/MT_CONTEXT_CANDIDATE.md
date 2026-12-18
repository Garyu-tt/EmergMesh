# Bounded sentence/context Marian candidate

Status: isolated implementation and structural tests only. **No neural run of
this candidate, worker integration, audio test or semantic acceptance has taken
place.** The current worker/backends, measured `mt_benchmark.py`, live Holos
snapshot and historical results are unchanged.

## The concrete problems this candidate separates

The recorded whole-text Marian trial omitted complete source sentences, for
example a greeting and readiness statement around a meeting-time statement.
The earlier two-step forced-prefix experiment restored a noun in
`All scientific matters, including psychology,` but still lost the source
preposition `Во` / `In`. An already audible target prefix cannot later acquire a
word before its beginning. These are different failure modes.

`streaming_mt.py` changes source submission and the audio commit policy: each
completed source sentence receives a separate request, while incomplete-source
translations remain revisable and inaudible. This does not establish why the
native model omitted meaning or prove that Marian will preserve every clause
within a sentence. Semantic omissions, incorrect word senses, negation,
speaker/listener roles and punctuation can still fail. The next actual
comparison must inspect those outputs.

This is source-context accumulation within an unfinished unit. Previous
sentences are not blindly prepended to the next model input: a non-contextual
Marian model could translate those sentences again, and removing an arbitrary
translated prefix would reopen the same correctness problem. No claim is made
of document-level coreference or cross-sentence context modeling.

## Contract and commit rules

An `MTScope` contains an opaque session ID, direction, epoch and one explicit
source/target language pair. Create a fresh `SentenceMTContext` when any of
those fields changes, and invalidate its predecessor before admitting new
work. Its objects are independent of human voice permission records.

`push(ASRDelta(...), expected_scope=scope)` accepts **committed** ASR text deltas,
not successive cumulative hypotheses. Sequence numbers start at zero and must
be consecutive. An identical recent sequence replay is inert; a changed replay,
gap or overlapping authoritative source span fails before mutation. The last
16 input fingerprints are retained; older replays are rejected rather than
interpreted as new speech. Deliberate repetitions with new source positions and
sequence numbers are preserved.

The optional `SourceSpan` carries the actual ASR delta's source start/end frames
and sample rate. It does not invent per-word timing. When a delta contains two
sentences, both source units conservatively reference that same covering span.
That metadata must **not** be fed directly to sample-accurate playback scheduling
as if the words had been independently aligned.

`ASRDelta.joiner` is explicit: `" "` for separate word-level deltas, `""` for
raw text fragments that already preserve spacing or split a numeric token.
Closing punctuation does not gain an extra inserted space. Existing
`streaming_asr.Result.text` is stripped, so its normal word deltas require the
space form; an eventual integration must derive in-token joins from actual word
boundaries, not guess them from a final punctuation character.

| Operation | Meaning | May be sent to TTS? |
| --- | --- | --- |
| `push(delta)` | Append and queue independently bounded source sentences | No |
| `preview(translate)` | Optional full pending-context MT draft | **No**; `MTPreview` cannot be claimed |
| `finish()` | Explicit VAD/operator utterance completion | Queues a unit, does not emit audio |
| `prepare_next(translate)` | Translate the next queued source unit; cache until claim | Still private to the adapter |
| `claim_for_tts(prepared, expected_scope=scope)` | Consume the exact current prepared object once | Yes, after existing route/consent guards |
| `invalidate()` | Clear pending/ready text and fence any later native result | No further claims |

The callback is `translate(text, source_language, target_language) -> str`.
For this candidate it must be backed by **resident Marian beam 4**, local
tokenizers/weights and the existing model admission lock. There is intentionally
no forced-target-prefix argument. `mt_context_benchmark.py` adapts the already
checked `MarianResident.translate(case, 4)` API from `mt_benchmark.py` without
changing that class or its recorded implementation.

Native translation executes outside the context's lock. Invalidation can occur
immediately, while the actual model owner remains responsible for holding its
native ModelSlot until completion. Results from cancelled contexts are rejected
before prepare/claim. A second `prepare_next` returns the same still-unclaimed
object; a second claim cannot replay it.

The contract is **at-most-once handoff**, not a distributed exactly-once playback
claim. Claim only after current epoch, TTS availability and voice-profile guards
pass. If delivery becomes uncertain after handoff, do not automatically replay
the unit. A successful claim does not prove that the loudspeaker played it.

## Boundaries and budgets

Default limits are 512 source characters per translated unit, 1,024 pending
characters, eight ready units and eight seconds of pending **receipt-clock**
age. The latter is not a measurement of retained original audio. No audio is
retained by this module. Inputs and outputs have separate hard bounds; the
native benchmark keeps the existing 512 source-token/384 decoder-token limits.
The candidate refuses to commit an output that reaches the decoder limit.

A source `.`, `?` or `!` plus optional closing quotes/brackets can end a unit.
A trailing terminator waits for right context or explicit utterance completion,
so `3.` followed by raw `14` is not prematurely committed. Question/exclamation
punctuation is retained in source requests and recorded separately; no claim is
made that the MT output retains it.

Decimal components, initial letters, listed RU/UK/EN abbreviations, dotted
abbreviations and common URL/email forms are handled conservatively. Commas,
semicolons, newlines and ellipses do not alone authorize an irreversible commit.
This finite rule set is not a universal sentence tokenizer. An abbreviation at
the end of a real sentence may delay the boundary; a proper noun with an unusual
dot may require explicit completion. Neither is silently deleted.

At three seconds `status()` requests boundary attention. It does not start
speaking an uncertain prefix. At eight seconds additional non-final input is
rejected while the buffered text remains intact. The caller must explicitly
finish, cancel or surface backpressure. An explicit flush without a sentence
terminator is tagged `incomplete_source_risk=true`; it is not promoted to a
semantically complete sentence. Queue/length overflow also fails atomically.

**Latency tradeoff:** waiting for source completion may exceed the requested
1–2 seconds and P95 goal. This implementation makes that tradeoff observable; it
does not claim to have solved simultaneous translation. Useful clause-level
early commits need a separately evaluated semantic boundary policy. Arbitrary
fixed-time text cuts would recreate the observed fragment errors.

Only explicit `ru`, `uk`, `en` direct-pair scopes are accepted. Declared mixed
speech, a language change, Latin text in a RU/UK scope, or Cyrillic text in an EN
scope is rejected before append. Proper names and Latin abbreviations therefore
may also be rejected. This is a conservative boundary, **not** automatic
language identification. RU/UK sharing the Cyrillic alphabet does not make
their switches detectable; the producer must flag such mixing. Surzhyk and
sentence-internal code switching remain unvalidated.

Digits remain in MT inputs/outputs; the candidate does not silently verbalize
or delete them. The benchmark reports the known UK Holos conflict when output
contains digits or Latin letters. This lexical check is not execution or
acceptance of the full UK stress/phoneme frontend.

## Proposed integration with the existing pipeline

The frozen `Pipeline.prepare` currently performs ASR, immediate MT and prosody
extraction together, returning one prepared item. A source delta can create
several new sentence units, so replacing only `MarianCT2.translate` is not a
correct integration.

A later explicitly reviewed snapshot can add a captured MT context alongside
the existing per-direction/epoch ASR context, after `transcribe_incremental` and
before prepared-TTS enqueue. Its serial source input uses `Result.text`,
`Result.language`, `Result.frame` and the real word offsets in `Result.words`.
`two_distinct_audio_updates` confirms ASR text, not an utterance endpoint.
`vad_endpoint` and the fully drained `explicit_final` path can request MT
completion. `source_gap_final` must retain the gap diagnostic and avoid making
a continuity claim.

That integration also needs a bounded PCM/prosody retention owner until each MT
unit is committed, using the existing word timing to obtain correct source
subspans. The text-only covering spans here do not replace that owner. Every
prepared unit needs the existing queue age, cancellation, deadline and consent
checks. Keep any later TTS playback receipt separate from this module's claim.
No current worker, endpoint, wire format, permission store or Holos adapter has
been changed to pretend those requirements are already integrated.

## Reproducible real comparison

Plan-only is local and does not construct models, sample hardware or read the
live configuration:

```bash
python -B -m labs.voice_translation.mt_context_benchmark --plan --include-observed --include-boundaries
```

The full plan has 23 cases and 50 comparison summaries per repetition:
18 direct translations of the existing nine CC0 project texts, two recorded
FLEURS-derived ASR chunk sequences with checked license provenance, and three
new original CC0 boundary/number/negation fixtures. Every case compares whole
source beam 4 with the new sentence/context strategy. The two observed sequences
also rerun the previous stateless-delta and forced-prefix strategies at beam 4.
All translated references and numerical semantic scores remain unset.

**First minimal target run, only after the hardware owner authorizes a slot:**

```bash
cd /opt/emergmesh-speech/r02/src
/opt/emergmesh-speech/r02/venv/bin/python -B -m labs.voice_translation.mt_context_benchmark \
  --config /etc/emergmesh-r02/model-config.json \
  --pairs ru:en en:uk \
  --include-observed --include-boundaries --preview-diagnostics \
  --cpu-threads 2 --warmup 1 --repetitions 1 --max-seconds 300 \
  --out /opt/emergmesh-speech/r02/results/mt-context-first-NEW
```

Use the reviewed operator comparison supervisor with a 3 GiB child ceiling,
two CPU cores, zero swap and a 300-second external limit. Check available RAM
before starting; do not overlap an active voice acceptance window merely
because this model uses CPU. This CLI does not start/stop services, install
packages, download models or alter the existing environment. The first run
loads only the two selected resident Marian pairs. Native compute type and
local asset hashes are recorded; the previous CPU runtime reported
`int8_float32` for requested `int8`, and this candidate must record its own
actual value.

After the narrow result is inspected, repeat with all six pairs by omitting
`--pairs`. Use a new output directory. The old measured JSONL must remain
unchanged. An offline control can omit `--preview-diagnostics` to quantify the
extra diagnostic draft work; previews are not required for the commit policy.

`measurements.jsonl` separates model load, cold inference, warmup, real native
calls, uncommitted previews and comparison summaries. `summary.json` records
completion and failures. GPU samples are whole-device observations including
other processes, not MT tensor allocation or pooled VRAM. A between-call
deadline cannot preempt native code; the external supervisor remains required.

The text-arrival hop (default 0.6 seconds) is **simulated**. Its buffer waiting
times are never added to measured MT durations or presented as microphone-to-
speaker delay. No audio is generated. Source-dispatch equality proves only
that lexical characters were submitted to separate MT requests; it does not
prove preservation of translated meaning.

Inspect complete statement retention, missing `In`, greetings, readiness,
question polarity, speaker/listener roles, negation, numbers, questions and
exclamations in each output. Preserve counterexamples and compare clause-level
errors explicitly. A correct-looking phrase on these fixtures does not establish
general language quality. Only after that review should an integration snapshot
and real ASR→MT→consented TTS/playback test be considered.

## Local validation

Nineteen tests currently pass: 14 context/boundary/claim/cancellation regressions
and five benchmark plan/artifact/failure checks. A fake MT intentionally changes
an incomplete draft into a fuller result to prove that an inaudible draft is
revisable. This is **not a measured Marian correction**. The complete fake-CLI
test uses only temporary files and explicit synthetic metadata; semantic scores
and E2E remain null. No native model or hardware tests were run for this snapshot.
