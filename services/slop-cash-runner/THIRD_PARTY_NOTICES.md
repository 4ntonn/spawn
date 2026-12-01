# Third-party notices: repository runner

SPAWN-owned sources in this directory are Apache-2.0. No upstream source archive, dependency cache, Lean binary, credentials, operator installation or runtime journal is bundled.

- Historical source: [SlopDotCash/proximityprize at a15abf509f39bf87781119462b81d9c5e08a6848](https://github.com/SlopDotCash/proximityprize/tree/a15abf509f39bf87781119462b81d9c5e08a6848). [Upstream licensing](https://github.com/SlopDotCash/proximityprize/blob/a15abf509f39bf87781119462b81d9c5e08a6848/LICENSE): historical Apache-2.0 and dual MIT/Apache-2.0 contributions subject to preserved file-level notices. The exact upstream dependency lock is retained unmodified as upstream-pins/lake-manifest.json. The tiny raw Git commit fixture retains the public Git object bytes for the source verifier; it is not an upstream work claim.
- Lean [v4.35.0](https://github.com/leanprover/lean4/tree/v4.35.0) (Apache-2.0), and its exact Git dependencies from the lock:
  - CompPoly: [a1ac8925bde72472724e978d7aa9b94bef3149d9](https://github.com/Verified-zkEVM/CompPoly/tree/a1ac8925bde72472724e978d7aa9b94bef3149d9)
  - checkdecls: [3d425859e73fcfbef85b9638c2a91708ef4a22d4](https://github.com/PatrickMassot/checkdecls/tree/3d425859e73fcfbef85b9638c2a91708ef4a22d4)
  - «doc-gen4»: [0e1ffe2e4ba5ecfdfaf15c65b8d3805dbb7134ae](https://github.com/leanprover/doc-gen4/tree/0e1ffe2e4ba5ecfdfaf15c65b8d3805dbb7134ae)
  - VCVio: [9054989327a7185ff19ef9ff0f119cccea479501](https://github.com/Verified-zkEVM/VCVio/tree/9054989327a7185ff19ef9ff0f119cccea479501)
  - mathlib: [56a005855ea17e0b0958f73ec801ae140b0a1679](https://github.com/leanprover-community/mathlib4/tree/56a005855ea17e0b0958f73ec801ae140b0a1679)
  - leansqlite: [4ed2f27ecf81792abc8ff848670ac4356d0c4794](https://github.com/leanprover/leansqlite/tree/4ed2f27ecf81792abc8ff848670ac4356d0c4794)
  - Cli: [c24fe6078c630e89b489bffe59b3e20ac30d12c8](https://github.com/leanprover/lean4-cli/tree/c24fe6078c630e89b489bffe59b3e20ac30d12c8)
  - UnicodeBasic: [6e48acac3a91665fcdc4a20d50b7ce6b7b41711f](https://github.com/fgdorais/lean4-unicode-basic/tree/6e48acac3a91665fcdc4a20d50b7ce6b7b41711f)
  - BibtexQuery: [876b844aa52183cbcc0d82fdd4d1fc349f0dac34](https://github.com/dupuisf/BibtexQuery/tree/876b844aa52183cbcc0d82fdd4d1fc349f0dac34)
  - MD4Lean: [31907cc18f48a95384f99cee5582c00fb39e0f67](https://github.com/acmepjz/md4lean/tree/31907cc18f48a95384f99cee5582c00fb39e0f67)
  - QuantumFoundations: [901aaab7967ceecd2240d0b38bbde7cf3e2c14ac](https://github.com/lean-crypto-foundations/QuantumFoundations/tree/901aaab7967ceecd2240d0b38bbde7cf3e2c14ac)
  - PolyFun: [4181c82238142d9b73403fbf4c4b13e1a801e400](https://github.com/Verified-zkEVM/PolyFun/tree/4181c82238142d9b73403fbf4c4b13e1a801e400)
  - plausible: [dfa4f38190d07c37e315953e08b90fe2d95b3c24](https://github.com/leanprover-community/plausible/tree/dfa4f38190d07c37e315953e08b90fe2d95b3c24)
  - LeanSearchClient: [d6b4c7be5be75ec4917c873ac50c756dc1436372](https://github.com/leanprover-community/LeanSearchClient/tree/d6b4c7be5be75ec4917c873ac50c756dc1436372)
  - importGraph: [a41f0e9a4dea23188ea9cc1c41ac9f8bbafe0b93](https://github.com/leanprover-community/import-graph/tree/a41f0e9a4dea23188ea9cc1c41ac9f8bbafe0b93)
  - proofwidgets: [df72b022e558978a1c50264cfc4d7fec86fa8e04](https://github.com/leanprover-community/ProofWidgets4/tree/df72b022e558978a1c50264cfc4d7fec86fa8e04)
  - aesop: [4a174c490d8707121c4a9290800489f105d85e07](https://github.com/leanprover-community/aesop/tree/4a174c490d8707121c4a9290800489f105d85e07)
  - Qq: [dce0ad79c486cb1fb504af04f953c3466b0c6db8](https://github.com/leanprover-community/quote4/tree/dce0ad79c486cb1fb504af04f953c3466b0c6db8)
  - batteries: [66e469188fe07963e5cf666c7d4433f45b8131c5](https://github.com/leanprover-community/batteries/tree/66e469188fe07963e5cf666c7d4433f45b8131c5)
  - cslib: [5b56df99362532c46e1175381fbbdd755bd56030](https://github.com/leanprover/cslib/tree/5b56df99362532c46e1175381fbbdd755bd56030)
- Gitlinks and historical ArkLib source are additionally pinned by the source and dependency verifier; preserve their upstream licenses. These source and runtime bytes are not vendored.
- Node >=24, SQLite (public domain), Python if the upstream scripts require it, Git, Linux kernel, C compiler, libc and bubblewrap come from the operator environment. Bubblewrap is LGPL-2.0-or-later; retain the exact distributed package notices. The base image and its OS/runtime dependencies must be separately reviewed and pinned by the operator. No image digest is asserted by this export.
- Node development dependencies are installed, not vendored; see package-lock.json. Direct dev dependencies: TypeScript (Apache-2.0), @types/node (MIT). Preserve notices for their transitive/optional packages.

Independent license audit of all external Git and image dependencies and the final image SBOM remain required before distributing binaries.
