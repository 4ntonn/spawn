# Monid capability contracts (M01)

Public contract specification for the Monid program (Spawn issue [#1122](https://github.com/Spawn-Backrooms/spawn/issues/1122), tracker [#1121](https://github.com/Spawn-Backrooms/spawn/issues/1121)). Implementation: `agents/backroom-runtime/src/monid-contracts.ts`, validated by `agents/backroom-runtime/tests/monid-contracts.test.ts` and machine-validated examples in `agents/backroom-runtime/tests/fixtures/monid-examples.json`. The generated room-stage coverage row is in [monid-room-stage-coverage.md](monid-room-stage-coverage.md).

## Outcome

Give every Backroom and workflow stage a common, typed way to express required outcomes and eligible tool effects while retaining room-local authority, orchestration, review and memory.

## Records

| Record | Version | Binding |
| --- | --- | --- |
| Room capability profile | `spawn.monid-capability-profile.v1` | Source definition hash, profile revision, instance binding, stage requirements, allowed effect classes, output/acceptance contracts, permitted alternatives |
| Tool requirement | `spawn.monid-tool-requirement.v1` | Exact stage/revision, input/export selectors, accepted artifact schema, semantic acceptance, allowed effects, deadline, budget policy, reviewer, continuation point |
| Qualified route | `spawn.monid-qualified-route.v1` | Endpoint/provider identity, adapter revision, inspected metadata digest, effect/output semantics, price/billing bound, idempotency/cancel behavior, artifact rules, qualification owner, validity |
| Room-route binding | `spawn.monid-room-route-binding.v1` | Room, route, enabled/disabled state, who enabled it and when |
| Tool proposal | `spawn.monid-tool-proposal.v1` | Intended outcome, exact stage/revision, selected route, input references, required evidence, deadline, proposed cost interpretation, rationale — always `authority: 'none'` |
| Tool original | `spawn.monid-tool-original.v1` | Logical operation and attempt identity, durable exact request, authority/reservation references, dispatch claim, idempotency key/window, provider run identity, recovery state |
| Tool result | `spawn.monid-tool-result.v1` | Authorized provider evidence, normalized result, artifact hash/provenance, schema and domain validation, review decision, exact stage return |
| Tool receipt | `spawn.monid-tool-receipt.v1` | Authenticated account/tenant/run, original liability, estimated/provisional/final billing disposition, integer units, refund/dispute adjustments, reservation reconciliation |

## Capability, permission and operational readiness are separate

- **Capability** is what a room/stage needs and what a route can do. A capability profile lists requirements and allowed effects; it grants nothing.
- **Permission** is who may invoke it. Room authority decides permission at admission, per operation, and re-checks it at each effect or disclosure.
- **Operational readiness** is whether the route is qualified, enabled for this room, funded and within its validity window right now.

A capability alone never grants permission, and permission alone never makes an unqualified or disabled route executable. Reviewer sign-off on these three semantics is required before a profile is treated as operationally ready (see "Reviewer sign-off" below).

## Route lifecycle

`discovered → inspected → qualified → enabled` is not a single step. Discovery and inspection establish knowledge only; qualification establishes that the endpoint, adapter, semantics, price bound and idempotency behavior were reviewed by a qualification owner within a validity window. Enablement is a separate, room-local binding: a qualified route is still not executable until a room binding enables it for that room. A binding enables the route from its `enabledAt` on: an enabled binding whose `enabledAt` is still in the future does not execute yet (`MONID_BINDING_NOT_YET_ENABLED`). Its optional `expiresAt` bounds that enablement: an enabled binding whose `expiresAt` is already past never executes (`MONID_BINDING_EXPIRED`), and a malformed clock (`nowMs` not finite) fails closed (`MONID_CLOCK_INVALID`). `unavailable` and `retired` routes never execute; a route with a revocation reason never executes.

A discovered endpoint cannot become executable merely through a model statement, catalog entry, role name or room template. Model proposals are untrusted plans (`authority: 'none'`) and are never consulted when deciding executability — only a qualified route plus an enabled room binding can enable execution. Provider read-only metadata (an inspected metadata digest) is evidence of inspection only, never execution authority.

## Effect classes

| Class | Meaning |
| --- | --- |
| `read` | Read / data export |
| `artifact` | Artifact generation |
| `external` | External mutation or communication |
| `financial` | Financial action |
| `persistent` | Persistent-resource creation / renewal |

A stage requirement lists the effects it allows. A route may execute only the effects the stage allows; a route carrying any other effect class is refused with `MONID_EFFECT_NOT_PERMITTED`. The profile's `allowedEffects` is the room-level ceiling on top of that: a route effect outside the profile's list is refused even when the stage allows it, so a narrower profile always narrows what the room can execute. It is never purely descriptive.

## Dispatch kinds

Provider-tool calls, connected-agent assignments and peer-room commissions are distinct dispatch contracts under one capability discovery view. Peer-room commissions retain their existing service, funding, review and exact-return contracts: a peer contribution passes selected approved input and reviewed output under the existing child scope. Credentials, entire private context and unrestricted grants never travel with a contribution, and one room's binding can never authorize another room's execution.

## Versioning and migration

- Every record carries a literal version (`spawn.monid-*.v1`). Unknown capability, effect or profile versions fail explicitly and cannot acquire execution authority.
- `negotiateMonidVersion` accepts a requested version only when the peer supports it; anything else fails with `MONID_VERSION_NOT_SUPPORTED` instead of silently falling back to a different contract.
- Superseding a profile requires the new profile's `supersedes` field to equal the previous profile's revision, a new `profileRevision` and the same `roomId` (`MONID_SUPERSEDE_MISMATCH` otherwise): a profile bound to another room never supersedes this room's profile. Historical originals are preserved by reference and never rewritten: a profile or policy change keeps the originals admitted under the old revision.
- The external-tool port (`protocol/spawn-backend/src/core/native-work-requirement.ts`) is additive: retained v1 native tool requests keep their exact meaning and are never reinterpreted as external-tool requests.

## Compatibility matrix

| Existing version | Status under M01 |
| --- | --- |
| `spawn.native-tools.v1` (`TOOL_VERSION`) | Retained; meaning unchanged. The external-tool port is additive. |
| `spawn.native-runtime-binding.v1` | Retained; binding schema unchanged. Monid profiles bind to room/workflow revisions, not to native bindings. |
| `spawn.native-read-result.v1`, `spawn.native-summary-result.v1` | Retained; result schemas unchanged. |
| `roomRoutingCapability` / `workDecisionCapabilities` (`protocol/.../native-work-requirement.ts`) | Retained; existing capability enums unchanged. M01 effect classes are a separate dimension: a routing capability names what the model may offer, an effect class names what an operation may do to the world. |
| Coordinator plan schema (`protocol/.../coordinator-contract.ts`) | Unchanged; no plan format change. |
| `backrooms/catalogue/bull-atlas.v1.json` (version 1) | Definitions only. M01 profiles bind to a room's `definition_hash`; the atlas itself is unchanged. |
| `spawn.monid-*.v1` (this spec) | New. The only versions that carry Monid capability semantics. |

Existing non-tool workflows retain their original behavior and acceptance contract: this change adds new contracts and does not modify any existing contract, route or workflow.

## Default interface for a new room

`defaultProfileForRoom` builds the default interface with no active provider credentials, no budget and no payer reference. `unavailableCapabilities` then truthfully reports every (stage, effect) pair with no enabled route. A room with no enabled route reports everything unavailable; enabling one qualified route removes only that route's effects from the list.

## Evidence

- **Machine-validated examples:** `agents/backroom-runtime/tests/fixtures/monid-examples.json` — one valid set (profile, route, binding, proposal, original, result, receipt) and five rejected requests (unknown profile version, unknown effect class, a proposal claiming authority, an unknown recovery state, a negative liability). The test suite parses the valid set and asserts each rejected entry fails.
- **Compatibility matrix:** the table above.
- **Generated sample room-stage coverage row:** [monid-room-stage-coverage.md](monid-room-stage-coverage.md), generated from the public atlas by `agents/backroom-runtime/scripts/generate-monid-coverage.mjs` (100 rooms, 325 stages, 118 non-text evidence stages, 101 directed peer exchanges). The sample row covers FIELDNOTE-26 (3 stages) with truthful `unavailable` availability under the default profile.

## Reviewer sign-off

A reviewer must sign off on the capability-versus-permission-versus-operational-readiness semantics in this document before a profile built on these contracts is treated as operationally ready. That sign-off is a human review step and is not recorded by this change.

## Boundaries

- Extends existing SPAWN identity, workflow, funding and acceptance owners; introduces no competing source of authority.
- Public contracts contain opaque references and examples only; live account bindings, private room content and deployment secrets are excluded.
- A merge to public `main` is not a production deployment: maintainer adoption and hosted release are separate.
