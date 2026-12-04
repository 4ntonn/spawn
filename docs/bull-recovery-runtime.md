# Bull watcher hints and alarm recovery

S5 #409 runtime increment stacked on canonical recovery sweep #543. Bull documents signed agreement watch registration, five agreement event names, 365-day watch validity, and the unshared HMAC key. Events are hints, not authenticated settlement evidence. Sources: https://www.bull.family/openapi.json (/agreements/watch) and https://www.bull.family/llms.txt (Webhooks; observed Dec 4 2026).

The normalized hint port resolves only a known event, explicit chain and agreement reference through the existing indexed order and retained funding lock, then gets the canonical room binding. No callback creates an association, asserts finality, admits work, calls a provider, signs or releases. A missed, early, full-queue or expired-watch hint cannot erase an original: recurring canonical sweep is mandatory.

Mount on the existing shared host alarm authority. Bootstrap arms the first sweep. Each bounded tick arms a recovery wake before work, sweeps only when its persisted deadline is due, claims at most one existing verifier lease, and arms recovery before asynchronous verification. Recheck the lease after arming. The host must merge earlier unrelated deadlines; provider errors propagate with durable leases retained. Recovery continues independently of new-work admission. Watch readiness is evidence-only.

The actual provider event data fields and registration receipt have not been captured on an authorized installation. This does not invent their wire schema or claim to verify Bull's unavailable HMAC secret. S1 must bind a bounded, rate-limited raw ingress to a captured contract, return uniform responses regardless of reference existence, keep internal hint outcomes private, and bind the existing original verifier. Register/renew exact approved wallet watches only under separate scope with retained receipts. No live registration, production mount or financial effects.

Six new Node SQLite cases authored for exact hint lookup, malformed/duplicate/foreign references, missing hints, full queue, restart, failed verifier, alarm failure and expiry. Await hosted execution, exact-head review and genuine DCO.
