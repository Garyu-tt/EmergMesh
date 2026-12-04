# R06 outbox reservation and receipt

Internal lab-only control-store API. It launches no network request and does
not dispatch external effects. A trusted consumer calls reserveDelivery with
the exact outbox event (id, tenant, kind and revision) and its authenticated
consumer ID. The caller identity and policy must come from the trusted host,
never from an external request body.

- reserved: a new durable claim, committed before the caller is notified;
- reconcile: a claim already exists and its external outcome is unknown,
  including a process dying after recording the claim or a lost response;
- delivered: no new execution should be attempted.

There is no timeout that grants permission to rerun. Reconciliation must use
independent authoritative evidence, not process liveness or a missing log.
finishDelivery binds the claimant and full event identity to a receipt digest.
A configured, synchronous, trusted verifier must confirm it independently;
no verifier is provided here, and errors or rejection leave the event pending.
The receipt and delivered flag commit together. Repeating the same receipt
returns replay; a different receipt after delivery is a conflict. Historical
delivered rows stay closed without claiming that they have a receipt.

Schema v2 adds the receipt table. v0/v1 upgrade only from exact checked
layouts. Follow the WAL-aware backup procedure before upgrade. Do not restore
a pre-effect checkpoint as a dispatch source; reconcile with the external
authority first. Real adapter verification, expiry, takeover policy and
outer dispatch protocol are not implemented. Do not deploy or equate these
tests with exactly-once external execution.
