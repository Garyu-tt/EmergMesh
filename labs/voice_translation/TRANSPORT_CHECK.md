# Synthetic transport acceptance gate

From the repository root, in an isolated Python 3.14 environment:

```sh
python -m pip install -r labs/voice_translation/requirements-transport-check.txt
python -m pip check
python -m labs.voice_translation.check_transport
```

The gate selects audio, EMV2 protocol, control broker, endpoint control, snapshot ordering, session,
segment control, relay, Original endpoint continuity, expired source history and request tickets,
synthetic voice permission integrity and durable withdrawal,
and dependency-free codec negotiation
regression suites. Native Opus and soxr qualification is separate; the gate
selects only OptionalTransportTests from the codec suite. It uses synthetic samples and local loopback
HTTP/WebSockets only. Import errors, failed assertions, skipped tests,
expected failures and empty discovery fail the gate. GitHub Actions uses the
same entry point. It does not qualify models, real devices or physical audio
latency; those require separate acceptance evidence. It is not independent
review or authorization to merge a stacked PR.
