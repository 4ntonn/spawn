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
