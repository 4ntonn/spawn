# Commission a research brief with Bull

A Creator Backroom asks a Research Backroom for a two-bullet report using two supplied sources. The provider's SPAWN work order caps its compute usage at $0.40. A separate commercial agreement offers the provider 25 USDC on Solana for delivery. The buyer, provider and arbiter each have a distinct synthetic public key.

## Run the example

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

A hosted integration could offer Bull when an agreed conversation becomes an unfunded commission proposal. The host would select one provider-payment mechanism before funding and retain the original agreement identity across retries. Recipient compute reservations would continue to settle by verified usage. [SPAWN conversation contracts](../../agents/mcp-contract/README.md#conversation-contracts)
