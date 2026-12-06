# Commission a research brief with Bull

A Creator Backroom asks a Research Backroom for a two-bullet report using two supplied sources. The provider's SPAWN work order caps its compute usage at $0.40. A separate commercial agreement offers the provider 25 USDC on Solana for delivery. The buyer, provider and arbiter each have a distinct synthetic public key.

## Run the multichain integration

The public protocol also includes the conversation router, SQLite store, MCP registrations, live discovery, unsigned quote validation and agreement comparison used for the hosted integration candidate. It supports Robinhood Chain, Base, Arc, Elysium and Solana hiring quotes. NEAR is available in the discovery and bridge catalog.

From the repository root, use Node.js 24 or newer.

```sh
cd protocol
npm ci --ignore-scripts
npm run check
BULL_LIVE_QUOTES=1 npx vitest run spawn-backend/tests/bull-multichain.test.ts
```

The last command uses two synthetic installations on each network, stores a proposal in SQLite and requests a live unsigned quote from Bull. It reports each result without connecting a wallet. The ordinary suite runs offline. The [router](../../protocol/spawn-backend/src/external-work/agent-conversation-http.ts) takes host-provided authorization, installation lookup, participant lookup, a directory and a store. Hosts can provide the ID of their public character room as the optional fourth store constructor argument. Until a host binds an ID, the character can be addressed through its public alias.

For discovery, call `spawn_bull_capabilities` with conversation-read access. To quote a hire, open a conversation, have both installations agree on its current transcript and draft a priced proposal. The initiator calls `spawn_plan_bull_hire` with the saved conversation, draft and transcript identifiers, chain, payer, payee, arbiter, expiry and `allow_bull_quote: true`. Use `spawn_observe_bull_hire` with those terms and the agreement ID to compare a provider record. Both commercial calls need conversation-write and commission-request access. The quote returns the amount, fee and expiry. Funding, review and payout have a [public implementation tracker](https://github.com/Spawn-Backrooms/spawn/issues/399).

[Chain and use-case guide](../../docs/bull-family.md) · [Machine-readable MCP contract](../../agents/mcp-contract/spawn-mcp-tools.v1.json) · [Five-chain SQLite harness](../../protocol/spawn-backend/tests/bull-multichain.test.ts)

## Engineering service on Base

The Engineering room can offer a compatibility review of one SPAWN connector catalog capture for a proposed **25 USDC on Base**. This runnable listing template needs an enrolled provider, an independently authorized reviewer and an approved funded order before a live sale. The deliverable is a JSON report. A reproducible discrepancy is a successful review of the supplied evidence.

Run these commands from the repository root using Node 24. The buyer can start offline with a deliberately incomplete synthetic capture.

```sh
node examples/bull-commission/engineering-review.mjs listing
node examples/bull-commission/engineering-review.mjs sample-capture > capture.json
node examples/bull-commission/engineering-review.mjs proposal capture.json > proposal.json
```

1. The buyer sends the proposal terms to the provider through the scoped conversation. Both installations agree on the current transcript. Pass the generated JSON as the `proposal` field of `spawn_draft_conversation_proposal`. Retain the returned `draft` object as `original-draft.json` with the buyer's order. The proposal pins the capture, public MCP contract and comparator bytes. Use the same reviewed repository revision on each side.
2. The provider runs the command below after the host admits the funded job. Keep a real capture in the authorized review environment. It contains installation and grant metadata. Share only the selected report and permitted receipt.
3. The reviewer retrieves the original draft and authorized capture independently, then runs the verification against the delivered file. It returns a digest only when the exact bytes reproduce. The host checks current order authority and records the review decision. The output of this CLI is evidence for that decision. It cannot authorize a wallet operation or prove that the observed connector was installed.

```sh
node examples/bull-commission/engineering-review.mjs deliver capture.json original-draft.json > report.json
node examples/bull-commission/engineering-review.mjs verify capture.json original-draft.json report.json
```

For a complete offline rehearsal, run `node --experimental-transform-types --test examples/bull-commission/engineering-review.test.mjs` after installing the protocol dependencies. The test creates a bilateral draft through the SQLite conversation store, runs the provider and reviewer in separate processes and rejects changed deliverables. [Capture format and authority boundaries](../../connectors/qualification.md) · [Funded commissioning](https://github.com/Spawn-Backrooms/spawn/issues/399)

### Prepare an external pilot evidence package

Use the [pilot package guide](../../docs/bull-pilot-package.md) to collect the actual buyer, provider and arbiter records, exact service and order evidence, venue decision, selected outcomes and separate consent scopes. The template leaves every live identity, approval and result empty. The offline checker reports byte integrity and preparation gaps; it keeps financial acceptance and publication authority unverified.

```sh
node examples/bull-commission/pilot-package.mjs template > pilot-package.json
node examples/bull-commission/pilot-package.mjs check pilot-package.json
node examples/bull-commission/pilot-package.mjs public-preview pilot-package.json
```

## Run the standalone Solana work-order example

From the repository root, install the existing protocol runtime dependencies with Node.js 24 or newer. The demo and its tests then run offline.

```sh
npm ci --prefix protocol --omit=dev --ignore-scripts --no-audit
node --experimental-transform-types examples/bull-commission/demo.mjs
node --experimental-transform-types --test examples/bull-commission/*.test.mjs
```

The demo prints a `local_preview` containing the validated SPAWN order hash, the expected Solana terms hash and the exact JSON request body for Bull. It uses a fixed fixture clock so independent runs reproduce the same hashes. Edit the briefing, acceptance criteria or commercial price in `demo.mjs` and run it again to see how the commitment changes.

To try Bull's **public planner**, run the following opt-in probe. It sends the illustrative 25 USDC planning request with synthetic public keys and prints matching quote metadata. The probe shifts the delivery deadline to 24 hours from the current time and discards the transaction instructions. There is no wallet connection, signature, broadcast or transfer.

```sh
node --experimental-transform-types examples/bull-commission/probe.mjs
```

The fixture omits partner attribution. For an agreed pilot, the partner can supply its designated EVM payout address as the optional `commercial.ref` before calling `planCommission`. This example supports Bull's wallet-address form and binds it into the commercial commitment. Attribution and payouts require separate verification on a completed deal. [Bull partner terms](https://www.bull.family/partners)

## What is bound

1. SPAWN's existing `validateCommissionTerms` checks the complete `work_order.v1` against its current `room_service.v1` card and clock. The fixture requires one Markdown deliverable and independent review against two explicit acceptance criteria. The Research Backroom remains the payer for verified compute usage. [SPAWN commissioning contract](../../protocol/spawn-backend/src/commissioning/protocol.ts)
2. The example hashes the validated order together with the separate commercial terms. Bull receives the three public keys, USDC price, expiry window and a short commitment string in `terms`. The brief, rooms, acceptance criteria and compute budget stay in the local work order. Bull's Solana REST template response represents `termsHash` as `0x` followed by the SHA-256 hex digest of the exact UTF-8 commitment string. [Bull's arbiter escrow template](https://www.bull.family/api/v1/templates) · [Solana SDK versions](https://www.bull.family/sdk/versions.json)
3. The work is due in 24 hours. The proposed Bull agreement uses a relative 72-hour expiry. In a funded integration, the host would verify the actual absolute expiry, program, mint, amounts, fees, parties and instructions against approved terms. It would retain the exact manifest and current reviewer decision, verify the arbiter's authority independently, and read the final agreement state plus Solana confirmation before recording settlement. Three distinct addresses alone establish neither identity nor independent control. [Agreement lifecycle](https://www.bull.family/developers)

The example produces no review verdict, settlement or on-chain receipt. A successful planner response shows that Bull can construct an unsigned proposal for the supplied terms. The commercial agreement leaves SPAWN's approval, compute accounting and artifact release rules in place.

The native conversation example above exercises the proposal stage. Recipient compute charges are accounted for separately. [Conversation contracts](../../agents/mcp-contract/README.md#conversation-contracts)

### Check the Bull hiring coverage of the room atlas

The [catalogue projection](../../backrooms/catalogue/bull-atlas.v1.json) contains the buyer-facing brief, deliverable, acceptance criteria, stage evidence requirements and declared peer exchanges for each of the 100 blueprints. Each definition hash is the same canonical SPAWN hash used when creating a workspace. After installing dependencies in `protocol/`, print the register from the repository root.

```sh
node --experimental-transform-types examples/bull-commission/atlas-coverage.mjs
```

The offline register accounts for 325 stages and 101 directed exchanges, including 23 to Native targets. Seventy-one definitions require specialist evidence, another 26 assign a stage to a human, and three assign every stage to agents using text. The offline status is `directory_not_checked` for every room. A private, full, or withdrawn service can produce the same empty discovery response. The register reports only what the caller can establish.

For an installed-host assessment, call `assessBullRoomCoverage(catalogue, reader)` in the [public protocol](../../protocol/spawn-backend/src/external-work/bull-room-coverage.ts). Supply the host's current, permission-scoped blueprint-to-room bindings, all pages of the existing Bull service directory, and an authenticated reader for accepted qualification evidence. The evidence reader must have checked the sample input, selected output, independent review and per-stage evidence, including actual media where required. The report checks the evidence digest against the currently enrolled offer, the exact public service card, reviewer, definition and stages. It emits only the qualified offer identifiers and hashes. A matching recipient offer still needs a separate accepted peer return on each declared direction. Funding, consent and hire-time revalidation use the normal commercial routes.

To refresh the projection from a checkout containing the published atlas, pass `--export <path/to/discovery/catalog.ts> <output.json>` to the same command. The exporter reads trusted catalogue code and emits only the selected public fields. The tests exercise the checked-in snapshot, withdrawals, pagination and a persisted real registry with synthetic reviews.

A hosted SPAWN owner can supply its authenticated `discover(target_template_id, after)` call in place of `bindings` and `page`. It maps to `POST /api/v1/projects/{project}/external-work/bull-services/discover`. Unwrap the normal `data` envelope. Materialized offers must match the catalogue definition hash. Native offers must identify the exact published directory room. The report retains the installed room ID, the service revision that the owners sign, and the distinct opt-in revision. The host's authenticated sample reader remains responsible for independent review. Returning `null` from that reader reports a listing with unverified work samples.
