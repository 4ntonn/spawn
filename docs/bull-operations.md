# Bull operations: observation scheduling and independent pilot gates

Status: first source increment for #409, not a mounted scheduler or live pilot. #410 remains open.

## Domain and ownership

Keep the existing funded-order journal authoritative for monetary obligations, original transaction identities, verified receipts and seller capacity. The scheduler holds only canonical room/order references and observation lease metadata. A provider callback is a hint, not financial evidence. Compare alternatives: direct per-room retries cannot coordinate shared egress; a separate money ledger duplicates authority; a shared SQLite scheduling journal (this increment) preserves the original ledger. S1 owns host composition, S2 financial authority, S3 chain verification, S4 canonical room/service identity and S5 the scheduler and operational evidence.

Host acceptance requirements:
- One durable shared authority per actual provider egress scope; all observations pass through it. The host resolves canonical IDs from authenticated originals and uses synchronous atomic transactions. No callback may choose its room or create an order.
- Supply one operator-controlled policy for all callers, size global backlog for the supported room population, and limit per-room admission. A full result never releases a liability; a fair bounded rescan of the authoritative journal must recover refused hints. Repeated callbacks coalesce while queued; repeat reads after completion are allowed and harmless.
- Claim uses a monotonically increasing global generation. Use a bounded request timeout shorter than the lease; the host must not let expired workers perform further effects. An observation acknowledges a wake, not a terminal outcome. On unknown results use retry. Persist and re-read the canonical verifier result before acknowledging a wake. Unresolved originals need periodic scanning even when no callback arrives.
- Translate valid provider Retry-After to milliseconds from a trusted clock and retain the shared delay. The current increment schedules observation only; unsigned quote requests need their own provider-wide rate bucket using the same shared authority, and no signed operations may bypass their own authorization.
- Never expose private order IDs or room IDs to unprivileged metrics consumers. Queue age is not liability age. Join operator-only observations against the existing order and capacity authority; aggregate by room, currency and state without conflating deferred credit and final transfers.
- Qualify actual mounted worker restart, expired watcher, delayed callback and simulated provider outage with 100 rooms; verify one original disposition and the existing native payout exclusion, held capacity, and oldest unresolved original age. Record exact source and deployed build independently. Exercise rollback/admission pause without stopping recovery of admitted obligations.

## Zero-spend readiness checklist (#410)

| Gate | Required evidence before live admission |
| --- | --- |
| Core | Exact integrated source/build, native payout exclusion, private artifact access and rollback verified; S1 acceptance |
| Wallets | Independent payer, payee and reviewer owner/installation authorization, exact budget and fee ceilings, scoped release/refund approval; S2 acceptance |
| Chains | Pinned contract, asset, chain, original funding and terminal proof, disputed/unknown and deferred-credit recovery; S3 acceptance |
| Services | Revisioned external service description, explicit availability, criteria and verifier; buyer and reverse-hire room stages recover original reviewed artifact; S4 acceptance |
| Ops | Shared egress qualification, operator approved participant identities, privacy/disclosure terms, held-capacity telemetry and pause/rollback evidence; S5 acceptance |

Do not sign, fund, broadcast, activate flags, disclose private inputs or publish claims during readiness. Separate exact approval is necessary for each funded pilot and release/refund. Verify actual marketplace principal custody before selecting Bull; use an explicitly supported substitution or a separate agreed order, never a second charge. For Base x402, bind offer nonce, price, asset, chain, payee and original agreement to exactly one order and return the retained result on replay. Preserve attribution separately from buyer principal, seller proceeds, compute and contributor splits. Verify attribution from authorized referral and provider evidence; listings and quotes are not revenue or endorsement. Measure funded/released/refunded orders, delivery times and repeat completed purchases by verified buyers; do not count unfunded previews. Require specific buyer, provider and reviewer consent before publishing joint evidence. 

## Local evidence

From protocol: node --experimental-strip-types --test spawn-backend/tests/bull-observation-queue.node.test.mjs

Six cases passed in local Node 22.16.0 SQLite on the two source/test blobs below. The initial strip-only invocation rejected parameter properties; the corrected version passed. This is focused qualification of the queue only; Node 24 repository suite, actual provider simulator, mounted Worker, financial journal integration, independent reviewer and human DCO remain separate gates.

- Source Git blob: 8b4145631adfbf4dbdfe4f3e6fcfe43e7d99f57c
- Test Git blob: 29070d6e8c3400defdd886079e9287d2bcf020c0
- Public base: 3fe7d7336376cb9acd1b810ed987c5f1e5e34556
- P-stack pinned reference: michael-denyer/pstack-claude@2f789d9d483d7bd800da4bbf3bc0ea7b27e907d9; Model the Domain, Prove It Works, Test Behavior Not Implementation. No independent P-stack runner or reviewer verdict is claimed.

## S5 increment 2: provider egress limits (candidate)

Bull's public registry (https://www.bull.family/api/v1, retrieved 2026-12-04) specifies 30 agreement/template attempts per IP per hour and 120 agreement-by-ID reads per IP per hour. The new transport reserves conservative strictly spaced attempts in two persistent shared buckets. It retains Retry-After (including late replies), rejects unrecognized endpoints, omits credentials and prevents redirects. A timeout consumes its attempt. This component does not start a watcher, authorize any transaction, or independently attest funding/finality. The provider port is injectable on the authenticated public conversation router; standalone reference callers keep their existing transport. S1 must bind **all** hosted planner and observation entrypoints to a single actual-egress authority; merely adding this optional port does not enforce native-wide throttling. The existing native planner response helper must use the same authority. Fair scheduling of incoming quote requests, actual watcher authorization, authoritative order scan and liability/capacity reporting remain separate acceptance work.

Local focused Node 22.16.0 qualification: 11/11 SQLite tests, including 199 originals across 100 rooms, 201 simulated read attempts (one outage, one 429, 199 successful reads), duplicate wake coalescing and reopen. No network calls or funded orders. Retained source/test Git blobs: d71c293a51403d6ad4cd570655868f9d98cf61c1 and 4a9b70031066e90717c79a2a0ef7be46e19dc9c7. Conversation-route regression and the complete Node 24 suite require CI. The fixed spacings are derived from the published provider ceilings, not financial caps. No production activation.

## S5 increment 3: retained-original sweep (candidate)

The bounded cursor and first deferred original per room are durable scheduling metadata in the same queue transaction. A globally full queue does not advance past the blocked ID; a room-full original receives priority over repeat callbacks and previously polled originals of that room. Only an actual hint dirties an active lease. A sweep reads the existing funded order journal and a host-resolved immutable room binding. Known corrupt rows and missing bindings are counted and retained; unrelated storage failure rolls back the page. The polling terminal classification is not authorization to release capacity or money. Unsubmitted originals, deferred credits, and unknown effects remain in the authoritative journal; a checked wake is not a terminal disposition. A host must retain original rows, use the existing independent verifier and exact pinned credit-claim route, and ensure its read timeout and side-effect fences respect the lease. No external watcher is activated by this code.

Local Node 22.16.0: 19/19 tests (8 new). Initial bounded sweep reproduced starvation of the second unresolved order of a busy room; persisted deferral fixed it, including a late duplicate hint. The eight-entry queue exercised 104 still-unresolved originals across 100 rooms, reopened mid-scan, without modifying any synthetic journal record. Earlier provider-outage case still recovered all 199 synthetic references. Exact tested blobs: queue `672bd882c291e2e610e1f28e6897d76b561980df`, source `2c982dda08970ca61e7126c06a0a266b7b1e3c75`, tests `a2991e26dba81185a677e8c7211c98e1b17ce8ca`. Added actual public journal integration test with synthetic verifier, not yet executed locally; full Node 24 CI and exact-head independent review pending. S1 native mounting blocked by unaccepted parents and DCO; host-wide fair quote admission, authenticated watcher/alarm integration, authoritative liability/capacity and original-age projection, mounted Worker/rollback and independent pilot remain open. No network or monetary effects.

## S5 increment 3 review remediation: callback-resistant admission (candidate)

Signed parent of this change is `162902af1e9122e29fa7d8eac9481bffa3a6ecdd`, unchanged reviewed tree `74a08f0055f60f6fc7afe49ed536461565bf0255`. Independent findings [global](https://github.com/Spawn-Backrooms/spawn/pull/543#discussion_r4798449033) and [per-room](https://github.com/Spawn-Backrooms/spawn/pull/543#discussion_r4798449043) reproduced in SQLite against that exact queue blob: 8 passed, 2 failed; observed sequences `a,b,a,b,a,b,a,b,a,b,a,b` (c starved), and `a,a,a,a,a,a,a,a,a,a,a,a` (b starved).

A globally blocked original now retains a singleton admission reservation; callbacks and newly inserted earlier IDs cannot consume it. A dirty or retrying active lease yields if another original holds a competing global/room reservation. Its follow-up moves atomically to scheduling-only parked metadata with original identity, first wake age and retry deadline. Only an authoritative sweep may promote it; callback coalescing cannot bypass it. Separate parkedStats telemetry reports parked wakes, not active capacity or liability. Parking is at most one row per previously admitted original, not bounded by the active queue cap. Host must enforce canonical identity, retain originals, schedule recurring sweeps and expose both active/parked observations to operators. It must not treat parking, a dropped obsolete scheduling reservation, or a checked wake as proof of a financial disposition. No signer or wallet authority changes.

Local Node 22.16.0 SQLite: 25/25 focused tests, including six added cases, restart, retry deadline, new earlier ID, stale lease and 104 unresolved originals across 100 rooms under repeat hints with active capacity eight. Both reviewer regressions go green on the repaired source. Tested source blob `39f63f2c82480ea8bb9c7b88db3a81695ed7c6a4`; test blob `893c5c6dd2a3d57df04eab843655c47890714e1c`. New code requires exact-head review, Node 24 CI and genuine DCO. No live effects or deployed qualification.
