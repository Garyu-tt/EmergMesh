# Voice R02 deadline demo (2026-12-22)

An opt-in voice module in the existing native ExoUI Companion. It is NOT a second desktop application. The C++ client owns a private Job Object, restricted inherited stdio handles and a per-session mutex. The existing Python R02 endpoint is a headless child started only on explicit enable; no Tk window, no token in argv, no capture when disabled. Closing/stopping the client ends the owned process. Existing deployed endpoint package, profile, private CA and credential ACL checks remain in place.

## Scope and installation
- Development candidate based on app e223f7e81eb2d4cc1768f17fbc2890ce710a4f4b and ExoUI 70b44f5068d43095f5743420aec246d1f3399da5.
- Build with the existing pinned native toolchain. The CMake build copies voice_backend.py beside the executable. This adapter currently requires the previously provisioned per-user R02 runtime and private profile under the user's home; generic installation and common authentication integration are not yet delivered. No distribution of keys, samples, or private routing metadata.
- System -> Voice translation: choose each source/target language before starting, enable independently. Uses previously configured dedicated Voicemeeter virtual routes. Disabled by default; no implicit physical microphone, endpoint changes, or automatic start. Ctrl+Alt+Q stops all. Demo preview is explicit, only while live worker is off; files are optional private local evidence, not committed.
- Process-local 160 ms requested WASAPI capacity with 20 ms packet calls; 6 s bounded start-age for this demo. This does not establish 160 ms end-to-end latency.
- Piper fallback only. Identity and prosody transfer are not accepted. Real native UI and real server protocol are distinct from synthetic UI workspace data.

## Measured evidence
Windows x64 physical laptop, independent native UI regression: 114/114 pass in both candidate builds. Muted headless connection to existing R02 and normal standalone exit observed. Windows WASAPI loopback + VPN + GPU inference + returned playback with synthetic fixtures, no physical mic:
- EN -> RU: 2.66 s fixture, first loopback capture estimate 3.292 s, repeat 3.245 s. Both runs rendered non-silent output, no audio warnings/errors, all test threads closed. Repeat recognized "The meeting starts at 9" / "tomorrow." and translated "Заседание начинается в 9 час." / "завтра." Meaning preserved, awkward segment boundaries.
- RU -> EN: 3.56 s fixture, first loopback estimate 4.339 s, rendered output with no audio errors; **semantic failure**: final "девять" lost, output "Meeting will begin tomorrow at". Not a quality pass.
- Earlier full FLEURS sample had missing source frames and incorrect recognition. Low-latency/quality and acoustic DAC latency are not yet qualified.
- Server administrative SSH is unavailable (public key rejected); active authenticated translation service remains available. No server config or production services changed.
- Next: fix end-of-utterance finalization and phrase-aware MT, verify duplex overlap, mixed language speech, microphone/DAC and authorized voice identity; integrate native device picker and package runtime. Do not market this as a stable release.
