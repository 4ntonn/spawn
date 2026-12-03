# Offline collaboration workbench

This is a runnable local developer host, based on the published SQLite collaboration candidate in [PR #137](https://github.com/Spawn-Backrooms/spawn/pull/137). It is not a production host, a live reconciliation endpoint, a model runner or a billing implementation. The existing research exchange contract and transport are unchanged.

## Start here

Use Node.js 24 or newer (built-in `node:sqlite`). No npm install, credentials, external services or model calls are needed. From the repository root:

```sh
node protocol/workbench/check.mjs --direct --verify-upstream
node --experimental-sqlite protocol/workbench/demo.mjs
```

`check.mjs --verify-upstream` checks seven exact upstream blobs (five runtime/declaration files and two test suites); omit that flag when intentionally editing those modules. `--direct` runs the workbench plus the existing transport and capacity suites. The downloadable direct-profile archive includes the complete dependency closure for those checks and the demo. In the full collaboration checkout, `--all --verify-upstream` adds the other five upstream suites and verifies all 19 baseline blobs (including transitive Git handoff and participation modules).

To export a standalone source directory from the checkout, use the allowlisted dependency assembler. It checks the selected pins and the original repository license before writing any output. The destination must be new and outside the source checkout:

```sh
node protocol/workbench/bundle.mjs --all /tmp/spawn-workbench-full
cd /tmp/spawn-workbench-full
node protocol/workbench/check.mjs --all --verify-upstream
```

Use `bundle.mjs --direct` for the smaller direct profile; the assembler never fetches missing files or silently downgrades an all-suite export. The exported `SHA256SUMS.json` covers the included source files. The type-only smoke test uses an installed TypeScript compiler (no runtime dependency):

```sh
tsc --noEmit --strict --module nodenext --moduleResolution nodenext --target es2022 protocol/workbench/typecheck.mts
```

To measure capacity, latency, storage growth and queue fairness on this workbench, see the [capacity harness](capacity-harness.md). Its functional invariants run in `npm run check`; the timed run is opt-in.

`demo.mjs --keep` retains the scratch database directory for inspection; the default run removes it. Never use a live workspace database or credentials. The fixture host explicitly enrolls three synthetic owners, rooms and opaque user/service/seal subjects. Fixture consent and clock are test-controlled and durable: source revocation, recipient withdrawal and availability flags are stored in their respective workspace SQLite files; the monotonic fixture clock is stored in the control file. Process restart reissues opaque local subjects without resetting those flags or time. A durable control manifest binds each independently initialized store generation to its owner and endpoint. A missing or substituted workspace file, interrupted topology bootstrap, missing identity, consent, clock or drain marker fails closed; none is recreated as fresh authority. This does not detect an arbitrary rollback to an earlier valid snapshot of the same generation or guarantee distributed backup consistency. Older scratch stores that lack the manifest are not migrated automatically. Preserve them for inspection and start with a new scratch directory. This fixture is not a distributed authorization system: independent-store observations are not atomic cross-store grants. Actual host authentication, grants and clocks remain external ports.

## Change real behavior

- `offline-conversation.mjs`: ordinary UTF-8 conversation, direct messages and exact reply references; immutable originals, separate recipient inbox/receipts, cancellation and recovery. This is a distinct local domain, not a research assignment encoded as chat.
- `offline-workbench.mjs`: SQLite storage, persisted per-thread and per-worker scheduling cursors, existing `ResearchThreadTransport` adapter and bounded delivery/observation workers. The existing transport owns research state; the workbench does not replace it.
- `offline-conversation.d.mts` and `offline-workbench.d.mts`: typed storage, authority, subjects, packets, leases, queue counts and observations. Authority callbacks must be trusted synchronous host implementations. They are not supplied by messages or untrusted callers. A digest alone is not authority or a signature.
- `fixture-host.mjs`: edit local identity/consent/fault scenarios or build a different host implementing the same ports. Run the real journal and worker code, not a second mocked implementation.

## State, fairness and recovery

Ordinary conversation originals bind source, actor and original key to an exact request digest. Replays never create a second row; changed bytes or recipient conflict. A reply must reference an exact currently readable prior recipient packet and its valid retained receipt, with opposite endpoints. A durable negative fence cannot serve as a parent. A legitimate reply arriving before its parent acknowledgement does not settle the parent or release its capacity. Independent messages in a thread do not promise FIFO ordering; reply causality is explicit. Research v1 keeps its own sequencer and predecessor rules.

Each worker tick visits at most 64 lanes, one bounded delivery or observation per visit, with at most 16 endpoints per worker. A durable cursor rotates endpoint and operation lanes, and another rotates eligible threads and originals within each local store. Host code controls the number of worker processes. SQLite busy timeout bounds individual lock waits, not total wall-clock latency. Claim, dispatch preflight and final receipt/negative-seal checks are distinct. Expired generations cannot issue fresh work. Cancellation before a claim can produce a source-local durable no-effect fence. After an attempt, cancellation stops retries but cannot establish that the recipient did nothing. Retry exhaustion stops fresh dispatch; it is not an owner cancellation. No unknown result is retired merely because time elapsed.

Recovery continues the four-disposition model, with an offline conversation binding (not a claim of wire compatibility with native external-work operations):

| Disposition | Meaning | Capacity consequence |
|---|---|---|
| `APPLIED` | Exact retained recipient receipt, including request binding | Resolves that original |
| `ORIGINAL_NO_EFFECT` | Durable source-local unissued fence, or separately authorized atomic recipient negative seal | Resolves that original; delayed recipient write cannot win against seal |
| `UNKNOWN` | No final evidence, pending effect or unavailable journal | Remains charged |
| `INACCESSIBLE` | Current observation authority missing | Remains charged |

Observation never creates a negative seal. An issued conversation needs explicit source cancellation, a separately authorized exact source seal request retained in its own journal, and separately authorized recipient sealing; a committed receipt wins if already present. The sender refuses a negative result without that exact retained request. The local fixture verifies the source request against the actual independent source store; a remote host must authenticate its own evidence. Research v1 has no qualified negative seal, so absent recipient evidence remains UNKNOWN. `worker.reconcileResearch(source, deliveryId, subject)` performs an exact, authorized historical observation without leasing again; an already acknowledged original yields APPLIED even if its auxiliary observation row is absent. Current disclosure checks remain distinct from factual receipt recovery. Historical replay does not renew rights to read content or dispatch. The local receipt hashes identify retained facts inside the trusted host; they are not cryptographic remote attestation.

Drain closes intake and fresh leases and continues bounded factual recovery. Queued or unresolved obligations remain reported. The control and endpoint flags persist; reopening a draining worker reapplies them. This is not an atomic distributed shutdown or a guarantee that every outstanding effect has resolved. Resume is explicit. Conversation counts show unresolved charges and total retained-history limits; cross-store research uses the existing conservative retained capacity profile, including its existing stop reserve. No capacity is reclaimed by deleting originals, resetting attempts or assuming negative outcomes.

## Evidence and limits

The focused workbench suite exercises ordinary conversations and published research transport through three file-backed stores and a separate scheduler control file. It includes changed originals, distinct subjects, recipient withdrawal, lost acknowledgement, actual process termination after recipient commit, competing process leases, simultaneous receipt/negative-seal writes, bounded fairness, expiry, cancellation, drain and restart. The demo deliberately ends with one unresolved original to illustrate honest capacity accounting. The upstream pin manifest names the exact baseline runtime and declarations. Node 22.16.0 and TypeScript 5.8.3 were used for the focused checks in the preparation environment; run the whole checkout on the supported Node 24+ toolchain before accepting the public candidate. The updated direct qualification passed 45/45 cases: 27 workbench tests plus the exact 12 transport and six capacity tests from the published base. The new cases include missing and substituted store files, partial bootstrap and drain metadata, separate source seal approval, and explicit research recovery without retry. The complete all-suite source inventory is pinned and the full-checkout export command is provided; the other five upstream suites and supported Node 24+ execution remain unqualified in this runner. The direct export was exercised; the all-suite export fails before creating its destination if any pinned input is missing. No actual native authentication, production scheduler, signed grants, funded execution, deployed host, private reconciliation endpoint, or independent review is established by this workbench.

## Full dependency qualification continuation

The all-suite manifest initially contained a malformed 39-character cross-workspace blob pin. The actual module remains byte-identical to the published collaboration baseline: `cebe6654eb742348436bd2ed2be8df5702b0e25f`. Correcting the pin allows all 19 upstream runtime, declaration and test inputs to be verified. The complete allowlisted export was exercised in an isolated, credential-free public-source runner on Node 26.12.1 (SQLite 3.54.0). All 94 cases passed (27 workbench and 67 upstream), zero failures or skips; all 33 exported source-file SHA-256 entries were verified and the demo ran successfully. The direct 45-case check and strict TypeScript 5.8.3 declaration smoke check also passed in the Node 22.16.0 preparation environment. This satisfies the supported Node >=24 execution gate for the full export; Node 24 itself was not separately run. The external runner was used only for public source retrieval and qualification, not deployment. Independent review, contributor sign-off, canonical export retention and native reconciliation acceptance remain separate gates.
