# Third-party notices

SPAWN-owned worker and client source is Apache-2.0 under the repository LICENSE. No upstream compiler, proof tree, cache, image or credentials are bundled.

The historical official checker profile fetches the exact [PEqualNP source revision](https://github.com/open-goat/pequalnp-proofs/tree/218e6c6a3be9786e97215d4786f82a34d4d4b36e) (Apache-2.0, [license](https://github.com/open-goat/pequalnp-proofs/blob/218e6c6a3be9786e97215d4786f82a34d4d4b36e/LICENSE)). The upstream lock is retained unmodified in upstream-pins/lake-manifest.json. The reproduction harness reads the existing public proof L-gct-126 from a checked-out source, and does not submit it or claim its authorship. Upstream attribution and file-level terms remain controlling.

- Python 3.11+ standard library, including SQLite (Python Software Foundation license; SQLite public domain).
- Lean v4.36.0 ([Apache-2.0 license](https://github.com/leanprover/lean4/blob/v4.36.0/LICENSE)).
- Mathlib at fc4f59e577feb1a4956671bc04ac18aaaf8cd842 ([Apache-2.0 license](https://github.com/leanprover-community/mathlib4/blob/fc4f59e577feb1a4956671bc04ac18aaaf8cd842/LICENSE)).
- All inherited Git dependencies in the unmodified lock retain their own license and notice terms:
  - mathlib: [fc4f59e577feb1a4956671bc04ac18aaaf8cd842](https://github.com/leanprover-community/mathlib4/tree/fc4f59e577feb1a4956671bc04ac18aaaf8cd842)
  - plausible: [054b228ce0ac61d767c6e71ba73a24728f191b72](https://github.com/leanprover-community/plausible/tree/054b228ce0ac61d767c6e71ba73a24728f191b72)
  - LeanSearchClient: [4fb58e749ef3fc0395fe274f6cab70c2ea85f1c9](https://github.com/leanprover-community/LeanSearchClient/tree/4fb58e749ef3fc0395fe274f6cab70c2ea85f1c9)
  - importGraph: [8370c640afcd1cc3fb1cb9bf1560cc66eafee5e0](https://github.com/leanprover-community/import-graph/tree/8370c640afcd1cc3fb1cb9bf1560cc66eafee5e0)
  - proofwidgets: [2f0f3520daeac2d9310ff25b7a877a0e5cdaa203](https://github.com/leanprover-community/ProofWidgets4/tree/2f0f3520daeac2d9310ff25b7a877a0e5cdaa203)
  - aesop: [66ff77cf0c4c898799e4b94d14db55f7a02d0c5a](https://github.com/leanprover-community/aesop/tree/66ff77cf0c4c898799e4b94d14db55f7a02d0c5a)
  - Qq: [ff055a2fcc835935e0ae607339b455a5f5896b4b](https://github.com/leanprover-community/quote4/tree/ff055a2fcc835935e0ae607339b455a5f5896b4b)
  - batteries: [b4b25a3886a16daacaf6615c2eea7170a6e8f458](https://github.com/leanprover-community/batteries/tree/b4b25a3886a16daacaf6615c2eea7170a6e8f458)
  - Cli: [50810f72af7618bee62fe9800dc26e806c188703](https://github.com/leanprover/lean4-cli/tree/50810f72af7618bee62fe9800dc26e806c188703)
- Node and Git, GNU coreutils, util-linux/setpriv, rootless Docker and host OS packages come from the operator's measured image/host. They are not redistributed here. The operator must retain their license and notice inventory when distributing an image. An approved immutable base-image digest and actual built image digest are required, not supplied by this source export.
- TypeScript client uses the existing protocol package lock (zod MIT); see protocol/THIRD_PARTY_NOTICES.md.

The exact external repository lock is supplied, but independent inspection of every inherited package license and distribution of a closed binary image are not claimed. No image may be described as qualified by the presence of this notice.
