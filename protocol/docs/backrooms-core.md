# Backrooms core

The public protocol package includes the current Backroom catalogue, room skill and lifecycle code, Custodian and portfolio logic, capability discovery, consented room inquiries, owner-approved outsourcing, and private-bay allocation rules. The implementations use explicit host interfaces for authority, persistence, and dispatch.

## Run the qualification

Use Node.js 24 or newer from the repository root:

```sh
npm ci --prefix protocol --ignore-scripts
npm --prefix protocol run test:backrooms
npm --prefix protocol run check
node connectors/check-connector.mjs --all
```

The focused Backrooms suite runs with local databases and injected transport. It checks ownership, stale revisions, replay, revocation, disclosure, manifest grounding, dual publication consent, and budget boundaries. The complete protocol check also runs the existing commissioning, research, media, trading, and recovery regressions.

## Public modules

Paths below are relative to `protocol/`.

| Surface | Source | Behavior |
| --- | --- | --- |
| Room catalogue | `catalogue/backroom-manifests.v1.json`, `spawn-backend/src/core/platform-room-seed-manifest.ts` | The 111-room catalogue preserves skills, workflow stages, dependencies, and source digests. Deployment-specific room targets and operator identity are omitted. |
| Clone and skills | `spawn-backend/src/core/room-skills.ts`, `spawn-backend/src/core/room-fork-manifest.ts` | Inherited skills are content-addressed. Edits require valid dependency closure and do not convey live authority. |
| Lifecycle | `spawn-backend/src/core/room-lifecycle.ts`, `spawn-backend/src/core/room-lifecycle-observation.ts` | Owner checks, optimistic revisions, durable command replay, power state, and generation fencing govern stopping and restarting. |
| Custodian | `spawn-backend/src/core/room-custodian.ts` | Public answers are grounded in a current manifest. Describing an offer does not authorize charging or execution. |
| Portfolio | `spawn-backend/src/core/portfolio-ledger.ts` | Verified deliveries become public only with the required publication grants. Withdrawals remove visibility without rewriting delivery history. |
| Capability discovery | `spawn-backend/src/core/capability-directory.ts` | Search and filtering expose public capability descriptions and their manifest digests. |
| Room inquiries | `spawn-backend/src/core/capability-reachability.ts` | Receiver consent is explicit and scoped; authority does not propagate through an inquiry chain. |
| Run receipt recovery | `spawn-backend/src/core/native-agent-runtime-receipt.ts`, `spawn-backend/src/core/workspace-private-run-receipt.ts` | Owner-authenticated, intent-bound reads recover an existing run without creating a session, dispatching work, or spending again. Responses disable caching. |
| Outsourcing | `spawn-backend/src/core/owner-approved-outsource*.ts` | Proposals bind a quoted brief, recipient, terms, and spending cap. Current owner approval and host admission are checked before dispatch. |
| Private bays | `spawn-backend/src/core/private-bay.ts`, `src/features/backrooms/privateBaySlots.ts` | An owner can mount eligible private rooms in allowed slots. Public reads do not reveal private room titles or owner identity. |
| MCP adapters | `spawn-backend/src/external-work/public-custodian-mcp.ts`, `spawn-backend/src/external-work/outsource-mcp.ts` | Public discovery and scoped outsourcing use the same core contracts through MCP. |

## Catalogue digests

The portable catalogue has an explicit public schema profile. Its public manifest digest identifies the sanitized descriptor, including the skills and workflow definition consumed by the public implementation. Each entry retains its original source manifest digest as provenance. These digests have different roles: the public digest is the contract to validate against the public bytes; the source digest identifies the source definition from which those bytes were derived.

A catalogue entry is a definition, not a provisioned production room. Hosts supply their own room identifiers and owner/project scopes when provisioning. Clone implementations must begin with private visibility, no inherited live authority, and the initial stopped lifecycle state. They must not copy credentials, grants, execution leases, delivery publication grants, or another owner's portfolio.

## Host responsibilities

Adapters must check current authority at the point of mutation and dispatch. A prior successful lookup, a catalogue entry, an inquiry receipt, or a quoted price is not sufficient authorization. Use the same transactional database connection for room revisions, lifecycle transitions, fences, and command receipts. Where a host has additional schedulers, its lifecycle adapter must retire their authority atomically with the transition.

The host supplies persistent SQL, authenticated owner/project context, current authorization checks, quote and funding ports, and actual dispatch. Keep outbound requests on manual redirect handling and preserve the selected brief boundary. Durable recovery reads recorded results; it must not silently dispatch again or release a hold whose outcome remains unknown.

MCP hosts must create a server and transport per request or per authenticated session and set explicit request-body and tool-input-element limits. The public registration helpers add tools to a host; they do not configure those transport limits or authenticate its callers.

The reference tests inject synthetic principals and transport. They do not provision hosted rooms, configure OAuth clients, spend funds, invoke a paid model, or publish customer work. The hosted SPAWN application, deployment configuration, world geometry, and real account material are separate from this package.

## Making contributions survive export

Changes to this package are reviewed in this repository, then carried into the corresponding canonical source or public overlay. The export manifest includes the new module and fixture paths, and the exporter checks their complete relative-import closure. A subsequent two-pass export must preserve the reviewed public bytes, executable modes, and unmanaged public packages. See [ownership and porting](../../docs/porting-contributions.md).
