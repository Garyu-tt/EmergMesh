# WASAPI discontinuities and Original mismatch — 2026-12-18

**Follow-up:** the guarded patch and queued warning writer were subsequently
applied in the isolated Windows R02 environment and three real repeats were
exported. See [WASAPI_POSTFIX_REVIEW_20261218.md](WASAPI_POSTFIX_REVIEW_20261218.md)
for the reviewed evidence. The single Original still fails complete six-second
fidelity; its seven warnings occurred during useful speech. The duplex repeat
preserved its complete outgoing Original and exercised active mute; its eight
warnings were outside useful fixture submission. Recovery remained unobserved
inside its explicit window. The sections below preserve the pre-deployment
investigation; their "prepared only" status describes that earlier stage.

**One playback defect is reproduced in the exact installed SoundCard 0.4.6
source.** The player can release more frames to WASAPI than it copied from the
supplied block. A one-expression, source-hash-guarded correction is prepared.
Separately, the harness wrote warning events synchronously while SoundCard
still held a capture buffer; those writes now use a bounded queue and a
separate writer. Neither finding by itself establishes how much of the earlier
97 warnings or 0.62445 correlation it caused. The original failed evidence is
unchanged. No real audio was run during this investigation.

## Observed timing, without assigning a cause

The failed run is `wasapi_duplex_isolation_diagnostic6_20261218_01`: incoming
Translated, outgoing Original, four distinct virtual buses, four independent
evidence recorders and two endpoint capture owners. The harness also keeps
four persistent clock/fixture players open; each active endpoint playback adds
its own player. This instrumentation creates additional native streams and
scheduling work, which the single-direction check did not exercise at the
same count.

The table uses primary through primary-end, including post-roll. Durations
include thread scheduling; they are not isolated driver execution times.

| Actual trace owner | Largest return-to-return gap | Longest `record()` call | Largest interval outside `record()` between calls |
| --- | ---: | ---: | ---: |
| Single Original: incoming input | 32 ms | 32 ms | 16 ms |
| Single Original: incoming output | 32 ms | 32 ms | 16 ms |
| Failed duplex: incoming input | 141 ms | 125 ms | 47 ms |
| Failed duplex: incoming output | 141 ms | 141 ms | 47 ms |
| Failed duplex: outgoing input | 125 ms | 125 ms | 16 ms |
| Failed duplex: outgoing output | 93 ms | 93 ms | 78 ms |

Outgoing Original player-call starts also had a maximum gap of 141 ms, versus
32 ms in the earlier single-direction Original run. The old journal records
call starts, not each native render request/release, so it cannot retrospectively
prove which invocation exercised the incorrect frame count.

All saved trace sequence counters are contiguous. These are harness-generated
counters; they do **not** prove driver sample continuity. Across the duplex
primary window, wall elapsed time minus the nominal sample-counter elapsed
time was respectively +222, +37, -63 and +162 ms for the four listed traces.
These differences include pending buffers, silence estimation, observation
timing and possible discontinuities. They are not an estimate of lost frames.

The 97 warnings occurred across 69 distinct owner/read-sequence combinations.
A single `record(960)` can consume several smaller WASAPI packets, so multiple
warnings from the same Python read are possible. Nineteen warnings belonged to
incoming endpoint capture and twelve to outgoing endpoint capture; the other
66 belonged to the four evidence recorders. Eighty-seven warnings occurred in
primary/post-roll.

A useful exclusion follows directly from event order: the last warning was
at primary +4.625 s; the first worker-audio event was +5.031 s, and the incoming
22.05 kHz player opened at +5.125 s. This warning set preceded translated
playback. It cannot be attributed specifically to the incoming native-rate
TTS player. The outgoing 48 kHz Original player was already active.

No CPU-contention explanation is established. A model bootstrap was initially
thought to be running, but subsequent host verification found it had already
failed before installation. Driver behavior, scheduling, synchronous harness
I/O and playback filling remain separate factors to test.

## What the recording API exposes, and what these logs lack

The inspected SoundCard recorder requests packets with both device-position
and QPC-position outputs set to null. It warns on the WASAPI discontinuity
flag and ignores the timestamp-error flag. It clears the discontinuity flag
on the first native packet, so later warnings cannot automatically be called
the unavoidable first-packet condition. Its no-packet path can also return
estimated silence after a wait; that is another reason nominal Python read
counts are not device-clock evidence.

[Microsoft's capture API documentation](https://learn.microsoft.com/en-us/windows/win32/api/audioclient/nf-audioclient-iaudiocaptureclient-getbuffer)
defines the device/QPC packet positions and the discontinuity flag. It also
requires prompt release of an acquired buffer. Those positions were not saved
by the installed backend, so this investigation cannot recover them.

The old Windows Python 3.12 monotonic observations are visibly quantized into
mostly 15/16/31/32 ms steps. The
[CPython 3.13 change notes](https://github.com/python/cpython/blob/main/Doc/whatsnew/3.13.rst?plain=1)
document the Windows switch from the coarse clock used previously to QPC.
Future harness reports now record `get_clock_info()` metadata and retain both
existing monotonic observations and additional `perf_counter_ns()` read
timestamps. They are separate local clock domains. No timestamp from one is
subtracted from a timestamp in the other, and none is a DAC timestamp.

## Confirmed playback frame-count defect

The exact installed source was read from the isolated R02 environment. Its
byte hash was checked against that installation's wheel `RECORD` entry:

- Original file, 31,534 bytes:
  `5ab62ea6bd3d3d2ae495241e5e7b9de5cdbd9076d4809ebbadb1ea03f463dde6`
- Corrected file, 31,550 bytes:
  `13c8566dcd76fe8ad09c2ef16992379c7922b7a702d472a1574cf6113065d044`

The installed method requests all currently free render frames, copies the
available input slice, then releases the entire requested frame count. When
the driver has more free frames than the current 20 ms packet contains, the
tail has not been filled by that call. A larger free region can arise at
initialization or after delayed servicing. The bytes in that tail must not
be assumed to be silence.

The source is also visible in the
[upstream Windows backend](https://github.com/bastibe/SoundCard/blob/master/soundcard/mediafoundation.py).
The prepared correction limits the requested count to the smaller of free
space and remaining input frames. Native rate, channel mapping, buffering
configuration, device selection and supplied samples are unchanged.

The negative/positive control executes only that hash-verified Python method
against fake native buffers initialized with a sentinel:

| Controlled condition | Input frames | Free frames | Copied frames | Released frames |
| --- | ---: | ---: | ---: | ---: |
| Original installed method | 960 | 1,440 | 960 | 1,440 |
| Corrected method | 960 | 1,440 | 960 | 960 |

The original left a 480-frame sentinel tail untouched while releasing it.
The corrected method released exactly the supplied bytes. Additional tests
cover partial free buffers, zero availability, native 22.05 kHz blocks, short
final packets, mono expansion and channel remapping. This tests the real
method's buffer contract; it is not a real Windows playback result.

[Microsoft's render GetBuffer contract](https://learn.microsoft.com/en-us/windows/win32/api/audioclient/nf-audioclient-iaudiorenderclient-getbuffer)
and [ReleaseBuffer contract](https://learn.microsoft.com/en-us/windows/win32/api/audioclient/nf-audioclient-iaudiorenderclient-releasebuffer)
describe the requested/written frame counts. The correction fills the entire
requested region before releasing that same count.

### Guarded application, prepared only

`patch_soundcard_wasapi.py` refuses other source hashes and other environments.
It requires the running interpreter and target to be the existing
`%USERPROFILE%\EmergMeshAudio-R01\r02\.venv`, rejects aliases outside it,
keeps a verified original backup under R02, writes atomically, and verifies
the corrected hash and fake-buffer contract. It does not initialize COM or
open a device. R01's original `.venv` and global packages are outside its scope.

After the coordinated terminal lease, from the R02 package directory:

```text
.venv\Scripts\python.exe -m labs.voice_translation.patch_soundcard_wasapi --apply
.venv\Scripts\python.exe -m labs.voice_translation.patch_soundcard_wasapi --verify
.venv\Scripts\python.exe -m unittest labs.voice_translation.tests.test_soundcard_patch labs.voice_translation.tests.test_acceptance_warning_io labs.voice_translation.tests.test_endpoint_acceptance
```

At this document update the patch has **not** been applied or staged on
Windows. Seventeen relevant tests passed locally in 0.234 s. That result does
not replace the required Windows verification and repeat of the audio pass.

## Warning logging was inside the capture-buffer lifetime

The inspected SoundCard method calls the warning hook before releasing the
native capture packet. The old harness hook immediately called `EventLog.add`,
which acquired a shared log lock, wrote JSON and flushed a file on that same
capture thread. That ordering is confirmed by source, not inferred from the
number of warnings. A slow writer could therefore extend the time a native
packet remained held and worsen subsequent scheduling.

A controlled local experiment used the exact installed `_record_chunk`
method, fake native buffers and an explicitly blocked writer for 80 ms. With
the synchronous hook, GetBuffer-to-ReleaseBuffer took 80.425 ms. With the new
queued hook it took 0.180 ms, and the native release happened while the writer
was still blocked. **These are synthetic mechanism measurements, not timings
from the user's Windows audio driver or a measured cause of the earlier run.**

The hook now preserves the occurrence timestamp, recorder identity, operation,
read sequence, all counters and up to 256 detailed warning records, then uses
`put_nowait` on a bounded queue. A separate writer owns warning-event file I/O.
Queue delay is measured with one local performance clock. Writer failure,
queue loss or an unclosed writer makes the evidence result fail. Warnings are
not suppressed or reclassified. Other trace WAV/clock writes remain on their
existing paths; the new high-resolution read measurements will help identify
whether processing between reads is still material.

## One next real diagnostic pass

Repeat the **same failed duplex command** after both prepared corrections,
with the same private four-bus selection, RU1926 and EN1904 fixtures, fixed
fixture gain, 6-second diagnostic admission, recorders and unchanged checks:

```text
--mode Translated --original-direction outgoing --mute-direction incoming --mute-after-output-s 0.2 --post-roll-s 6 --timeout-s 35
```

Use the separately configured fixed-voice control route; FLEURS must not be
enrolled for identity transfer. Confirm the real relay/worker is ready and
the host window is free of unrelated benchmark work. Keep the mandatory
quiet/leak probe, exact IDs, all four trace recordings, both endpoint capture
owners, waveform threshold, active-at-mute condition, unchanged-other-epoch
check and complete cleanup. Do not alter OS routes or defaults or open a
physical microphone. Save a new directory and preserve the original failure.

This repeat can determine whether waveform agreement and read timing improve
under the same exercised workload. If the natural outgoing clip is again
paused at the mute moment, the continuity condition remains unexercised and
the pass must still fail; the condition is not removed to obtain a pass.
An improvement after two changes also would not separately quantify each
change's contribution. No SLO, P95 or voice-identity conclusion follows from
this diagnostic repeat.
