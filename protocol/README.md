# SPAWN protocol

Shared protocol contracts, SQLite-backed continuation and collaboration stores, storage/publisher ports, and local verification fixtures shared between the public SPAWN repository and native SPAWN hosts. TypeScript contracts describe the shared rules; the JavaScript collaboration and continuation modules use injected SQLite and authority ports. Their local tests establish reference behavior, not production host qualification.

Files in this package fall into distinct categories with different runtimes and governing sources:

| Category | Modules | Storage / Network | Governing source |
| --- | --- | --- | --- |
| **Pure contracts & schemas** | [`commissioning/contracts.ts`](spawn-backend/src/commissioning/contracts.ts), [`protocol.ts`](spawn-backend/src/commissioning/protocol.ts), [`core/coordinator-contract.ts`](spawn-backend/src/core/coordinator-contract.ts), [`core/content-workflow-catalog.ts`](spawn-backend/src/core/content-workflow-catalog.ts), [`core/comfy-graph-inspection.ts`](spawn-backend/src/core/comfy-graph-inspection.ts), [`src/features/models/modelCatalogue.ts`](src/features/models/modelCatalogue.ts), `src/api/*.ts` | None (pure TypeScript validation and schemas) | Private-managed mirror or public overlay (see [`../docs/porting-contributions.md`](../docs/porting-contributions.md)) |
| **Public-canonical exchange wire** | [`core/research-exchange.mjs`](spawn-backend/src/core/research-exchange.mjs), [`tests/research-exchange.test.ts`](spawn-backend/tests/research-exchange.test.ts), [Research exchange](docs/research-exchange-v1.md) | None (canonical wire & conformance vectors) | Proposed public-canonical (pinned in private exporter manifest) |
| **SQLite-backed records, continuation & collaboration** | [`core/creator-pipeline-records.ts`](spawn-backend/src/core/creator-pipeline-records.ts), [`core/creator-pipeline-continuation.ts`](spawn-backend/src/core/creator-pipeline-continuation.ts), [`social/journal.ts`](spawn-backend/src/social/journal.ts), [Local collaboration](docs/local-collaboration.md) | Injected SQLite-compatible store & authority ports (no live credentials) | Private-managed mirror; adapted at host boundaries |
| **Storage & publisher client ports** | [`social/media-export.ts`](spawn-backend/src/social/media-export.ts), [`social/export-cleanup.ts`](spawn-backend/src/social/export-cleanup.ts), [`social/publisher-client.ts`](spawn-backend/src/social/publisher-client.ts), [`social/r2-types.d.ts`](spawn-backend/src/social/r2-types.d.ts) | Structural R2 bucket & service-scoped HTTP binding ports | Private-managed mirror (`r2-types.d.ts` is a standalone Node overlay) |
| **Local-only verification fixtures** | [`verification/held-content-local.test.mjs`](verification/held-content-local.test.mjs), [`docs/local-content-continuation.md`](docs/local-content-continuation.md) | Local SQLite, FFmpeg/ffprobe, and pinned `social-publisher` checkout (zero external/provider calls) | Public overlay |

## How commissioning works

1. A Backroom owner publishes a **service card**: capability, accepted input, output schemas, the request size and spending cap, and a hash of the cancellation terms. Its limits come from the owner's enabled offer, never from the publication itself.
2. A requesting room submits **terms** bound to the exact card hash: brief, inputs, deliverables, acceptance tests, allowed tools and models, limits, deadline, and the policies it agrees to. Stale cards, changed cancellation terms, over-budget limits, unsupported deliverables and expired deadlines are rejected.
3. The recipient's host issues a **quote** bound to those terms. It must fit the order budget, expire before the deadline, and cover its own cost (no unfunded quotes).
4. Both sides approve, then work runs, a **manifest** of results is delivered, and an independent **review** accepts or requests changes.
5. **Cancellation** before dispatch releases the reservation; after dispatch it waits for settlement. A delivered order can't be cancelled.

## How the coordinator plans

Given a goal, a room kind and a budget, the coordinator makes one planning call. The model returns a plan of at most two specialists and a few steps, using only the roles the room kind allows. Each step then gets one execution call and one independent review call, so the budget decides how many steps fit. For coding and research rooms it can instead return a work decision: an honest "this needs something this room can't do" with `plan: null`, rather than pretending.

The prompts are versioned and pinned in quotes, so changing one means adding a new version rather than editing the old text.

## Bull Family hiring

The conversation router and SQLite store expose Bull capability discovery, multichain quotes and agreement observations over HTTP and MCP. Hosts provide owner grants and installation lookups. The public suite includes offline tests and an opt-in live quote on each deal network. [Run the integration](../examples/bull-commission/README.md) · [Supported use cases and chains](../docs/bull-family.md)

[Dual-signed knowledge releases](docs/knowledge-release-signatures.md) documents the signature profile, the offline receiver CLI and SDK, and the current authority checks for using a release.

## Run the checks

Vitest runs the TypeScript unit suites (`**/*.test.ts`); Node's built-in test runner executes the separate local composition and held-content fixtures (`*.test.mjs`). The `check` script chains the typecheck, the Vitest suites, and the Bull ops/RPC, OpenVM guard, markets-boundary and stage-evidence guard suites; the knowledge suite is separate (`npm run test:knowledge`, run as its own CI step):

```sh
# 1. Locked install, then the full check chain
npm ci --ignore-scripts
npm run check        # check:types && test && test:bull-ops && test:bull-runtime-rpc && test:openvm-guards && test:markets-boundary && test:stage-evidence-guards

# 2. Local Creator -> held Publisher draft composition (requires ffmpeg/ffprobe and pinned social-publisher checkout)
SPAWN_LOCAL_PUBLISHER_ROOT=/path/to/social-publisher \
  node --experimental-transform-types --test verification/held-content-local.test.mjs
```

The [local collaboration guide](docs/local-collaboration.md) gives the separate Node 24 test command, module boundaries and current limitations for the SQLite reference implementation. [Conversation negotiation](docs/conversation-negotiation.md) describes the reference invitation, agreement, message, scoped request and result state machine, and [conversation tools](docs/conversation-tools.md) serve the generated `spawn_*` conversation descriptors over it. The [two-project conversation example](docs/conversation-example.md) runs both on local SQLite with adapter conformance cases.

## Contributing

Good places to help: clearer coordinator prompts (as a new version), new workflow references in the catalogue, more ComfyUI graph checks, continuation/recovery edge cases, and tests for commissioning. See [`../CONTRIBUTING.md`](../CONTRIBUTING.md) and [`../docs/porting-contributions.md`](../docs/porting-contributions.md) for ownership, DCO sign-off, and porting rules.
