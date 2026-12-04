# Synthetic control-store reopen timing

Run `node tools/measure-offline-reopen.mjs` with the lab's pinned Node runtime. No arguments or paths are accepted. The probe generates three new disposable SQLite stores with 0, 128 and 1,024 committed operations through the public store interface. Each operation also creates a pending outbox record. There are no real identities, receipt verifiers, external dispatches, or existing databases in this probe.

Each output row reports the file size after closing the fixture, all five measured constructor times in milliseconds, and their median. The measurements start immediately before constructing the store and exclude fixture writes, the snapshot assertion and close. Each reopen verifies the exact revision and domain count before printing evidence. The OS cache is not flushed; these are in-process observations, not cold-disk timings. Record the exact commit, runtime, platform and comparable hardware when comparing runs. Do not treat a single run or median as a release threshold.

This optional diagnostic does not replace the offline acceptance runner, recovery drill, or operational load and latency acceptance on approved infrastructure. It measures neither receipt-heavy stores nor a production workload. It changes no schema or runtime. Rollback: remove this tool and note.
