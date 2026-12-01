# Third-party notices: protocol

SPAWN-owned source in this folder is Apache-2.0 (see the repository `LICENSE`). It depends on these packages, installed from `package-lock.json` and not vendored or modified:

| Package | License | Used at |
| --- | --- | --- |
| `zod` | MIT | runtime |
| `@noble/hashes` | MIT | runtime |
| `vitest` and its dependencies | MIT and similar permissive licenses | tests only |
| `typescript` | Apache-2.0 | type checking only |

The content workflow catalogue links to third-party projects and model pages by URL only. It doesn't copy their code, weights or documentation.

- **bs58 6.0.0** (MIT), https://github.com/cryptocoinjs/bs58 — canonical public-key encoding; not a signing dependency.
- **base-x 5.0.1** (MIT), https://github.com/cryptocoinjs/base-x — bs58 transitive dependency. Exact tarball integrity pins are retained in package-lock.json. Dependency license texts are included in the installed packages.
