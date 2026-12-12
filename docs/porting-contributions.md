# Ownership, porting, and export

`Spawn-Backrooms/spawn` is a mixed-ownership repository. Each path falls into one of five classifications so outside contributors know where a change lands first and how it survives the next sync.

## Path ownership map

| Classification | Paths | Canonical direction & where to send changes |
| --- | --- | --- |
| **Public-canonical pins (accepted or proposed)** | `backrooms/check.mjs`, `backrooms/check.test.mjs`, `protocol/spawn-backend/src/core/research-exchange.mjs`, `protocol/spawn-backend/tests/research-exchange.test.ts` (and pinned exchange conformance fixtures) | Public `main` is the target home; private SPAWN consumes exact pinned blobs and refuses stale overwrites. **While a proposed ownership transfer awaits native-consumer qualification and explicit maintainer acceptance**, open PRs against public `main` (`Spawn-Backrooms/spawn`) and tag the owning maintainer on Core `#35` so the private pin is updated before the next export. |
| **Unmanaged public-owned** | `spawn-token/`, root `.gitignore`, `LICENSE`, `NOTICE` | Untouched by the Core exporter; native adoption is qualified explicitly. Open PRs directly against `Spawn-Backrooms/spawn` `main`. |
| **Private-managed mirrors** | `agents/backroom-runtime/`, `protocol/`, `services/clipper-modal/`, `connectors/` | Open PRs against `Spawn-Backrooms/spawn` `main`. After public review, a maintainer ports accepted behavior into private SPAWN (preserving original author and DCO sign-off) before the next export. |
| **Reviewed public overlays** | `README.md`, `CONTRIBUTING.md`, `mods/`, `docs/`, `.github/workflows/checks.yml`, `.github/workflows/dco.yml`, `.github/workflows/bull-local-qualification.yml`, package-specific standalone overlays | Managed by the Core exporter from private `public-export/overlay/`. Open PRs against `Spawn-Backrooms/spawn` `main`; after acceptance, a maintainer carries the exact change into the generating overlay under `public-export/overlay/` (for example, `public-export/overlay/.github/workflows/checks.yml` or `dco.yml`) so the subsequent export preserves it instead of reverting it. |
| **Authoritative generated contracts** | `agents/mcp-contract/spawn-mcp-tools.v1.json` | Emitted by the native registry generator; never hand-edit the JSON. Open an issue or PR describing the desired tool/scope change. |

Related repositories keep their own ownership: [social-publisher](https://github.com/Spawn-Backrooms/social-publisher) owns the Go service and provider adapters, [hermes-spawn](https://github.com/Spawn-Backrooms/hermes-spawn) is public-canonical for the Hermes plugin, and [backroom-rings](https://github.com/Spawn-Backrooms/backroom-rings) owns the Rings engine (`backrooms/`).

## How a contribution moves

1. **Open a signed public PR.** Include `Signed-off-by` on every commit (DCO 1.1) and run the package checks for the files you changed.
2. **Public review and merge.** Maintainers review against the package's contract and tests and merge to public `main`.
3. **Private adoption (when applicable).** For managed paths, a maintainer ports the accepted behavior into private SPAWN preserving attribution and regression tests; for public-canonical paths, the maintainer refreshes the exact pin in `public-export/manifest.json`.
4. **Guarded two-pass export.** Maintainers run `node scripts/public-export.mjs <public-checkout> --check`, `--audit`, and `--apply-reviewed <review.json>` in a disposable checkout. Review each difference against the exact source and target. Use `retain_target` for newer public files or private additions awaiting approval. The second audit must match the retained differences byte for byte, including file modes. Start a fresh audit before the next export.
5. **Hosted release (separate gate).** Production deployment on Cloudflare follows its own review and release process. A public merge is not a deployment.
