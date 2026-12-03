# Dual signatures for a selected Rings release

A receiving host can verify the detached signature evidence on a canonical Rings selection manifest. The Node reference verifier uses the runtime’s Ed25519 and pure ML-DSA-65 operations. Each component signs the same message with an empty algorithm context. The profile is specific to SPAWN release selections. RFC 9964 describes ML-DSA in JOSE and COSE. This profile uses a raw detached pair and has its own framing.

The input to each signature is the following concatenation, in order.

1. The UTF-8 encoding of a compact JSON array: `["spawn.knowledge-release.ed25519-ml-dsa-65.v1",issuerId,installationId,keyEpoch,ed25519KeyId,mlDsa65KeyId]`. Each identifier is a string matching `[A-Za-z0-9][A-Za-z0-9._:-]{0,127}`. The installation is either an enrolled installation identifier or JSON null for a room authority. Epochs are positive JavaScript safe integers. The two key identifiers must differ.
2. One zero byte.
3. The bytes from the existing Rings codec’s `knowledgeReleaseSigningBytes` on the strictly decoded canonical release. These already include the Rings signature domain, selection references, source, destination, use purpose and validity period.

The in-memory evidence has `profile`, `binding`, and the raw `ed25519` (64 bytes) and `mlDsa65` (3309 bytes) signatures. The trusted input has its own `binding` and canonical DER SubjectPublicKeyInfo for each key. The qualifier fixture serializes bytes with base64. The signing-input helper, in `knowledge-release-profile.ts`, has no Node dependencies.

## Use in a receiving host

Import `verifyDualRelease` from `spawn-backend/src/backroom-privacy/knowledge-release-verify.ts` and pass the Rings signing bytes, evidence and a separately obtained trusted binding. Look up the allowed issuer and keys by the **expected** owner, project, room, release purpose, installation delegation and epoch. Keys supplied with the sender’s envelope are insufficient authority. A successful `{ok: true}` authenticates those bytes against the two supplied public keys. Historical dating, new grants, correction state and current authorization require the receiver’s policy data.

For a new fork admission, supply `dualReleaseForkAuthorizer(rings, resolve)` as the `authorize` operation of the existing `VerifiedForkHost`. A current response from `resolve` must identify the trusted source room, exact grant, key binding, detached evidence, and a fence covering that snapshot. The helper checks the release source and both signatures. The existing coordinator rechecks the authorization before reservation. The host enforces that fence in its transaction, resolves the recipient and scope, handles key rotation or compromise, and authorizes historical disclosure through `readOriginal`. A pending lookup stays pending; a refusal denies a new grant. Roll this out by receiver policy. A missing or removed signature on a dual-required release is a refusal.

## Reproduction

From `protocol/`, `npm run check` exercises the native algorithms and rejection cases. To replay the independently signed public vector, build the companion Rings `backrooms/` package with the selected-release attestation API and run:

```sh
node spawn-backend/tests/knowledge-release-dual.integration.mjs /path/to/backroom-rings/backrooms
```

The integration test loads the upstream fixture and uses locally pinned fingerprints for its two public keys. It checks the actual Rings receiver and the Core fork authorization boundary with synthetic grants. The fixture contains public material and supplies no installed-host or production key-custody evidence.

## Verify a retained release offline

A recipient can authenticate an archived selection after a restart, including after the release expires. Use a receiver-controlled copy of the Rings codec and a separately authenticated local policy. A sender who supplies both a release and its trust file can choose the keys and the expected recipient. The sample trust file below is for the public fixture only.

From the Core checkout, prepare the codec once with Node 24.22.3 or a compatible build with native ML-DSA-65 support.

```sh
git clone https://github.com/Spawn-Backrooms/backroom-rings.git ../backroom-rings
git -C ../backroom-rings checkout --detach 510b94312dbb6c04e0c948decfc896c9269aa4c9
(cd ../backroom-rings/backrooms && npm ci --ignore-scripts && npm run build)
```

The remaining commands work offline. `--rings` selects executable code from the local installation. `--release` and `--trust` each accept a UTF-8 JSON file up to 512 KiB. The release cannot select a verifier, a key file or a network destination.

```sh
fixture=protocol/tests/fixtures/knowledge-release-offline-v1
node protocol/workbench/verify-knowledge-release.mjs \
  --rings ../backroom-rings/backrooms \
  --release "$fixture/release.json" \
  --trust "$fixture/receiver-policy.json"
node protocol/spawn-backend/tests/knowledge-release-offline.integration.mjs ../backroom-rings/backrooms
```

The sample authenticates the archived evaluation-only workflow selection `example-release-1` at manifest SHA-256 `de068f125e7cfcd9e98b18149c45dd91de8dc3e424548eb5918f42f7f08320fc`. Exit 0 prints a JSON success verdict. Exit 1 prints a JSON refusal. Exit 2 indicates invalid arguments, unreadable input or an unavailable codec. A scripting caller checks the exit status before consuming a success verdict. For an embedded receiver, pass the same parsed documents to the SDK. A producing host can call `encodeOfflineReleaseReceipt(attested)` on the result of Rings’ `attestKnowledgeReleaseSelection` and serialize the returned object with `JSON.stringify`. The producer exports the manifest and its signatures. The receiving host supplies the policy.

```js
import * as rings from '@spawn-backrooms/backroom-rings/client';
import { verifyOfflineKnowledgeRelease } from './protocol/spawn-backend/src/backroom-privacy/knowledge-release-offline.ts';

const verdict = await verifyOfflineKnowledgeRelease(rings, receipt, receiverPolicy);
```

| Input or result | Interpretation |
| --- | --- |
| `receipt.v1` | Contains the exact `canonicalRelease` string and detached `evidence`. The signature pair and key binding use the framing above. The outer JSON transports the string without reformatting the signed manifest. Signatures and DER public keys use standard padded base64. See the [sample receipt](../tests/fixtures/knowledge-release-offline-v1/release.json). |
| `offline-policy.v1` | The receiver pins its verifier version, expected source, recipient, purpose, release ID, SHA-256, enrolled source and both keys. Its own positive `policyEpoch` and `observedAtMs` describe the local policy snapshot. See the [sample receiver policy](../tests/fixtures/knowledge-release-offline-v1/receiver-policy.json). |
| `ok: true` | Both signatures verified against those pins. The result identifies the manifest, signing-key epoch, policy epoch, observation and check times, and elapsed trust age in milliseconds. Observation time comes from local policy. It does not date the signature. |
| `correctionStatus: "unknown"` and `currentReuse: "requires_live_authority"` | The receipt carries no authenticated correction feed. Before starting work, the receiver must resolve the current grant, release and correction state and obtain its own acceptance. The [ordinary receiving runtime](../../agents/backroom-runtime/docs/accepted-work-preference.md) applies those checks. |

### Compatibility and rollout

| Retained evidence | Receiver behavior |
| --- | --- |
| Dual-required selected release | Verify both signatures in the independently pinned scope. Removing either signature, substituting a key or supplying a different signed revision with the same release ID produces a refusal. Keep the original bytes on refusal. |
| Original Ed25519 append/checkpoint | Reopen with the historical manifest verifier and its writer key and checkpoint pin. The reproducible historical vector is in the [Rings manifest experiment](https://github.com/Spawn-Backrooms/backroom-rings/tree/510b94312dbb6c04e0c948decfc896c9269aa4c9/backrooms/experiments/manifest-v1). Its signature covers an append in a different domain. |
| Authenticated correction exchange | Match the original and replacement using the archived two-party chain and its separately retained pins. Its signed acknowledgements describe what the participants observed during that exchange. See the [original verifier and replay instructions](https://github.com/Spawn-Backrooms/backroom-rings/blob/510b94312dbb6c04e0c948decfc896c9269aa4c9/backrooms/examples/operator-delivery/README.md#replay-the-local-rehearsal). |
| Execution receipt, unknown version or unsupported profile | Route a recognized computation through its [execution verifier](../verification/execution/README.md) under receiver policy. Hold unknown profiles until the receiving operator supports them. A dual-signature refusal never triggers single-signature fallback. |

The integration suite also exports two signed `retrieve` selections for successive work-preference revisions. The original receiver pin refuses the replacement, and the updated pin authenticates it. Both receipts hold commitments to the preference text.

The detached sample was signed independently with OpenSSL Ed25519 and the portable ML-DSA-65 C implementation. The new offline SDK and CLI share Core's signature verifier and Rings' canonical selection checks. A separate [reference check](https://github.com/Spawn-Backrooms/backroom-rings/blob/510b94312dbb6c04e0c948decfc896c9269aa4c9/backrooms/tests/release-dual-reference.py) reconstructs the signed bytes in Python and verifies fresh Rings signatures with OpenSSL and the C implementation.
