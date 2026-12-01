# Offline collaboration workbench

This is a runnable local developer host, based on the published SQLite collaboration candidate in [PR #137](https://github.com/Spawn-Backrooms/spawn/pull/137). It is not a production host, a live reconciliation endpoint, a model runner or a billing implementation. The existing research exchange contract and transport are unchanged.

## Start here

Use Node.js 24 or newer (built-in `node:sqlite`). No npm install, credentials, external services or model calls are needed. From the repository root:

```sh
node protocol/workbench/check.mjs
node --experimental-sqlite protocol/workbench/demo.mjs
```

`check.mjs --verify-upstream` checks five exact upstream runtime/declaration blobs; omit that flag when intentionally editing those modules. In the full collaboration checkout, `check.mjs --all` also runs the seven upstream suites. The standalone workbench archive contains the complete dependency closure for the workbench tests/demo, not the entire protocol checkout or upstream test corpus. The type-only smoke test uses an installed TypeScript compiler (no runtime dependency):

```sh
tsc --noEmit --strict --module nodenext --moduleResolution nodenext --target es2022 protocol/workbench/typecheck.mts
```

`demo.mjs --keep` retains the scratch database directory for inspection; the default run removes it. Never use a live workspace database or credentials. The fixture host explicitly enrolls three synthetic owners, rooms and opaque user/service/seal subjects. Fixture consent and clock are test-controlled (the fixture reissues its local subjects on process restart); actual host authentication, grants and clocks are deliberately external ports.

## Change real behavior

- `offline-conversation.mjs`: ordinary UTF-8 conversation, direct messages and exact reply references; immutable originals, separate recipient inbox/receipts, cancellation and recovery. This is a distinct local domain, not a research assignment encoded as chat.
- `offline-workbench.mjs`: SQLite storage, persisted per-thread and per-worker scheduling cursors, existing `ResearchThreadTransport` adapter and bounded delivery/observation workers. The existing transport owns research state; the workbench does not replace it.
- `offline-conversation.d.mts` and `offline-workbench.d.mts`: typed storage, authority, subjects, packets, leases, queue counts and observations. Authority callbacks must be trusted synchronous host implementations. They are not supplied by messages or untrusted callers. A digest alone is not authority or a signature.
- `fixture-host.mjs`: edit local identity/consent/fault scenarios or build a different host implementing the same ports. Run the real journal and worker code, not a second mocked implementation.

## State, fairness and recovery

Ordinary conversation originals bind source, actor and original key to an exact request digest. Replays never create a second row; changed bytes or recipient conflict. A reply must reference the exact prior received original and opposite endpoints. Independent messages in a thread do not promise FIFO ordering; reply causality is explicit. Research v1 keeps its own sequencer and predecessor rules.

Each worker tick visits at most 64 lanes, one bounded delivery or observation per visit, with at most 16 endpoints per worker. A durable cursor rotates endpoint and operation lanes, and another rotates eligible threads and originals within each local store. Host code controls the number of worker processes. SQLite busy timeout bounds individual lock waits, not total wall-clock latency. Claim, dispatch preflight and final receipt/negative-seal checks are distinct. Expired generations cannot issue fresh work. Cancellation before a claim can produce a source-local durable no-effect fence. After an attempt, cancellation stops retries but cannot establish that the recipient did nothing. Retry exhaustion stops fresh dispatch; it is not an owner cancellation. No unknown result is retired merely because time elapsed.

Recovery continues the four-disposition model, with an offline conversation binding (not a claim of wire compatibility with native external-work operations):

| Disposition | Meaning | Capacity consequence |
|---|---|---|
| `APPLIED` | Exact retained recipient receipt, including request binding | Resolves that original |
| `ORIGINAL_NO_EFFECT` | Durable source-local unissued fence, or separately authorized atomic recipient negative seal | Resolves that original; delayed recipient write cannot win against seal |
| `UNKNOWN` | No final evidence, pending effect or unavailable journal | Remains charged |
| `INACCESSIBLE` | Current observation authority missing | Remains charged |

Observation never creates a negative seal. An issued conversation needs explicit source cancellation, source seal-request approval and separately authorized recipient sealing; a committed receipt wins if already present. Research v1 has no qualified negative seal, so absent recipient evidence remains UNKNOWN. Current disclosure checks remain distinct from factual receipt recovery. Historical replay does not renew rights to read content or dispatch. The local receipt hashes identify retained facts inside the trusted host; they are not cryptographic remote attestation.

Drain closes intake and fresh leases and continues bounded factual recovery. Queued or unresolved obligations remain reported. The control and endpoint flags persist; reopening a draining worker reapplies them. This is not an atomic distributed shutdown or a guarantee that every outstanding effect has resolved. Resume is explicit. Conversation counts show unresolved charges and total retained-history limits; cross-store research uses the existing conservative retained capacity profile, including its existing stop reserve. No capacity is reclaimed by deleting originals, resetting attempts or assuming negative outcomes.

## Evidence and limits

The focused workbench suite exercises ordinary conversations and published research transport through three file-backed stores and a separate scheduler control file. It includes changed originals, distinct subjects, recipient withdrawal, lost acknowledgement, actual process termination after recipient commit, competing process leases, simultaneous receipt/negative-seal writes, bounded fairness, expiry, cancellation, drain and restart. The demo deliberately ends with one unresolved original to illustrate honest capacity accounting. The upstream pin manifest names the exact baseline runtime and declarations. Node 22.16.0 and TypeScript 5.8.3 were used for the focused checks in the preparation environment; run the whole checkout on the supported Node 24+ toolchain before accepting the public candidate. The seven upstream suites were not rerun in that environment. No actual native authentication, production scheduler, signed grants, funded execution, deployed host, private reconciliation endpoint, or independent review is established by this workbench.
