# Node, Stripe and Postgres verification

The test runs an Express refund endpoint, a real Postgres ledger, an isolated Stripe twin, and a local signature-verifying webhook receiver. The runner replaces the first successful refund response with a 502 after observing the twin commit. The retry must recover that refund using the original idempotency key. The forwarder deliberately replays exact signed webhook bytes twice. A read-only SQL check verifies the ledger and provider read-back.

Set `FS_DEMO_BROKEN=1` for the negative control. The application then retries with a fresh key. Use a disposable Postgres database and a synthetic webhook secret. The action, API and npm version must be released before the public PR test.
