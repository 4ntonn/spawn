# Joined knowledge lifecycle qualification

This is a non-release composition of the existing public candidates, not another
knowledge registry, permission system or native host implementation.

## Pinned inputs

- Core #147: `7132c8877134e183f6f9e5868b3e52a425bcf67f` — source selection, fork coordinator, receiving and correction helpers.
- Core #148: `26c358c5d13c72910f71265ea2ba78a85f1c1dbb` — encrypted journal and scoped key resolver.
- Core #150: `ccb9b23feb0a065b63c7080f48cf406e0af8b314` — extracted preview and synthetic receiving UI.
- Core #151: `2125a5d80f3e66add0d338cf14c3c294f847a90e` — existing-library workflow and portable agent definition boundary.
- Rings #40: `ceeea1b9e921a5719eec168a249ac55c42979d9d` — release, receiving review and correction wire draft.
- Rings #41: `5481a9df3d0731f71c18d4858f52d6617681a545` — reference epoch fence.

All original implementation and test blobs are retained, apart from the explicit
test-runner change in protocol/package.json. Existing review and sign-off
requirements remain with the original PRs. No generated SDK or MCP files changed.

## Run with Node 24+

```sh
cd protocol
npm ci
npm run check
# Requires the exact Rings #41 experiment source. The test checks its Git blob SHA.
SPAWN_KNOWLEDGE_EPOCH_POLICY=/absolute/path/to/backroom-rings/backrooms/experiments/knowledge-epoch-policy.ts npm run test:knowledge:composition
```

The default check now includes the lifecycle, encrypted journal and definition
Node tests. The opt-in joined fixture is deliberately separate: it requires the
pinned Rings experiment, and fails if that source is absent or differs.
Run the actual Rings SDK release/receiving integration separately using the
existing knowledge-rings-fork.integration.mjs and the built, qualified SDK from
Rings #40. Do not substitute the synthetic codec for that qualification.

## Observed reference evidence

The five new scenarios were executed on Node 22.16.0 with experimental type
stripping and SQLite, using exact copies of six published modules; the new
fixture's Git blob is `b49478f39159cc30ab2918d4f9e065e93e2703ab`. It uses actual WebCrypto AES-GCM,
Ed25519 signatures and two file-backed SQLite databases. Independent fixture
signers are not independently administered real owners. Keys remain in process
across database reopen, not a custody process restart.

The reference lifecycle checks exact library selection, retained bytes after
parent change, separately reviewed/accepted inactive child, lost acknowledgement
and original recovery, fresh task-specific admission, exact task inputs, recipient
ciphertext not decryptable by the donor key, no donor execution state/plaintext
sentinels in the recipient database, correction before child commit and during
retrieval, same-key grant and policy change during reads, denied future reuse
before and after notification, two-generation quarantine, and immutable original
receipts. The host codecs, rights, approvals, current-state lookup and stores are
synthetic adapters. This is not native cross-project authorization, a general
cross-host atomicity proof, actual key rotation or real model execution.

Three temporary mutation probes (removal of the epoch resolver comparison,
receiving acceptance requirement and task-input binding) were detected by the
tests. No mutations are retained.

## Remaining gates

Full joined Node 24 checkout, actual Creator parser and Rings SDK integration,
independent exact-tree review, genuine contributor sign-off, canonical export
mapping and UI lock/build/browser qualification. S1 owns native authority,
transactional journal and all derivative/admission gates; S2 owns actual
recipient host enrollment. No production grant, job, balance, key, disclosure
or deployment is authorized by this fixture.
