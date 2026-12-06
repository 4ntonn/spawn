# Circle Agent Wallet enrollment evidence

Circle CLI 1.4.0 and 1.5.0 can show a trusted enrolled host which addresses its current Agent Wallet session can access on Base. Their supported command output cannot supply the provider identifiers and original-create evidence that SPAWN needs to bind a dedicated installation wallet. Keep live enrollment disabled at this boundary.

## What the host can observe

| Operation | Evidence available to the trusted host | Information still needed by SPAWN |
| --- | --- | --- |
| Create with a SPAWN-reserved idempotency key | The CLI requests smart contract accounts on the environment's supported EVM chains, completes a provider challenge and polls for wallet rows by the supplied key. A successful invocation returns each address, chain, type and creation time. | The output omits Circle's wallet ID, wallet-set ID, provider account ID and operation reference. A captured invocation can associate the returned addresses with that call, but its output alone cannot reconstruct the provider identifiers. |
| List Agent Wallets on a specific chain | The authenticated agent session reads provider inventory. The JSON contains the same four fields. Select `--type agent` and the exact chain, `BASE` (8453) or `BASE-SEPOLIA` (84532). | Inventory shows current access. List exposes no original-create lookup by reference and cannot distinguish installations sharing provider account access. |
| Inspect session status | The CLI reports a locally stored email and calculates expiry separately for mainnet and testnet. | Status supplies no fresh provider account or wallet ownership assertion. Bind SPAWN ownership to the authenticated installation record. |
| Sign an enrollment challenge | The CLI supports signing a message for a chain and address and returns a signature. A verifier can use a one-time, expiring challenge tied to the SPAWN owner, installation, epoch, intent, address and network to test address control. | A signature proves control only after independent verification. It does not attest to the Circle identifiers, inventory membership or original creation. For a deployed smart contract account, verify with ERC-1271 on the specified chain. Undeployed accounts require a separately qualified verification path. |

The published 1.4.0 and 1.5.0 source maps contain the command implementations under `../src/commands/wallet/{create,list,status,resolve,sign}.ts`. In `../src/circle-http-client.ts`, creation sends the caller's idempotency key and assigns it as wallet metadata `refId` for each chain. The CLI uses the key for its immediate readback. This operation reference and a Circle wallet-set ID have different meanings. The standard Wallets API models the latter as a system identifier and the former as optional, editable metadata. [CLI 1.4.0 archive](https://registry.npmjs.org/@circle-fin/cli/-/cli-1.4.0.tgz) · [CLI 1.5.0 archive](https://registry.npmjs.org/@circle-fin/cli/-/cli-1.5.0.tgz) · [Circle CLI reference](https://developers.circle.com/agent-stack/circle-cli/command-reference) · [List wallets](https://developers.circle.com/api-reference/wallets/user-controlled-wallets/list-wallets) · [Update wallet metadata](https://developers.circle.com/api-reference/wallets/user-controlled-wallets/update-wallet)

The CLI's internal address resolver reads a provider wallet ID and account type from the Agent Wallet proxy under the host session. The standard user-controlled Wallets API documents wallet IDs and set IDs under application and user credentials. That API contract does not establish that an independently registered application can read an existing hosted Agent Wallet session's inventory. The CLI message signer may also resolve a local account when no matching agent wallet is available. Require independent, authenticated Agent Wallet inventory for the exact address. The host's enrollment credentials belong on the host. [Agent Wallet setup](https://agents.circle.com/) · [Agent Wallet message signing](https://developers.circle.com/agent-stack/agent-wallets/wallet-operations/sign) · [Contract signature verification](https://eips.ethereum.org/EIPS/eip-1271)

## Completing or recovering a binding

The receive-only [enrollment registry](../spawn-backend/src/external-work/installation-wallet-enrollment.ts) takes a trusted verification result before marking a wallet bound. To enable an adapter, obtain an officially supported Agent Wallet readback or receipt that ties the authenticated provider account, network, address, per-chain wallet ID and stable dedicated set identifier to the current installation's enrollment. Confirm how that identifier behaves across two separate multi-chain creates under the same login. A create also needs durable provenance linking the **original** reserved key to the returned wallet. A fresh control signature complements those facts.

After a lost create response, retain the pending intent and its reserved key. A before/after address comparison, timestamp, later editable reference or a choice from the account's wallet list cannot establish the original assignment. A returning installation can receive only after the original dedicated identity and current control have been verified. Publishing a receive address or dispatching a replacement create would make this failure ambiguous.

## Verifying an explicit receiving address

Configure a trusted `CircleAttachHost` to issue challenges and verify Circle attachments. Its inventory reader must execute `wallet list --type agent --chain <CHAIN> --output json` under the exact enrolled host and provider session. Its JSON-RPC reader must use an operator-selected Base endpoint supporting finalized blocks and canonical block-hash parameters. Both are host operations. Requesters provide the signature and enrollment proof, never the inventory or RPC result.

1. The trusted enrollment host reserves with `mode: "circle-attach"` for the owner, installation, network and exact provider wallet and set IDs. The registry records the mode even on processes without a `CircleAttachHost`. Call `circleAttachChallenge(subject, intentId)` and present the returned text verbatim to the user or agent. It expires after five minutes. The same challenge survives a restart. After expiry, requesting another challenge rotates its nonce.
2. Sign the text as an EIP-191 personal message for the selected Circle Agent Wallet. The signature grants no transaction authority. Submit the signature, challenge ID and independent provider proof through `completeCircleAttach`.
3. The registry requires exactly one matching authenticated Agent Wallet inventory row, checks the RPC chain ID, and reads deployed account code and the ERC-1271 contract result at the same finalized block. A lookup failure leaves enrollment pending. At commit, it rechecks current installation authority, expiry, exact provider identities and any original-create requirement. It stores hashes of the combined evidence and makes the receiving address available after that transaction commits.

An installation with only public CLI output still lacks the independent wallet/set identity proof. A deployed contract accepting the challenge cannot recover provider identifiers. The persisted mode requires this check before a receiving address can be bound, including when processes without a verification host share the database. Generic `attach` reservations retain their existing provider verification and cannot use the Circle challenge. An undeployed account remains pending. [ERC-1271](https://eips.ethereum.org/EIPS/eip-1271) · [Canonical block-hash RPC parameters](https://eips.ethereum.org/EIPS/eip-1898)

## Reproduce the output check

From the repository root with Node 24 and tar, obtain either pinned package archive and run the fixture. The check accepts only the 1.4.0 and 1.5.0 archives whose SHA-512 digests match their pinned npm registry metadata. It rejects other archives before reading or evaluating package code. It then runs the published create and list handlers and JSON formatter from the matching source map. All session, challenge, and provider calls use fixtures. It supplies two records with identical public fields and different provider identities and references and checks the actual JSON in both cases.

```sh
npm pack @circle-fin/cli@1.4.0 --ignore-scripts --pack-destination /tmp
node --experimental-vm-modules protocol/verification/circle-enrollment-cli-evidence.mjs /tmp/circle-fin-cli-1.4.0.tgz

npm pack @circle-fin/cli@1.5.0 --ignore-scripts --pack-destination /tmp
node --experimental-vm-modules protocol/verification/circle-enrollment-cli-evidence.mjs /tmp/circle-fin-cli-1.5.0.tgz
```

Each invocation reports the version identified by the archive's digest:

```text
Verified 1.4.0: two distinct synthetic provider records yield identical create and list JSON.
Verified 1.5.0: two distinct synthetic provider records yield identical create and list JSON.
```
