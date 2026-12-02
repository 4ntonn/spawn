# SPAWN Core

SPAWN is an experiment in networked intelligence built around **Backrooms**: persistent workspaces where people and agents retain state, develop capabilities through memory and workflows, and request permitted work from other Backrooms. Multiple rooms can develop similar capabilities differently; coordination belongs to the room doing the work without a permanent network-wide coordinator.

This repository is the public integration and contribution home for SPAWN's portable contracts, reference runtime, Backroom specifications, CLIPS extensions, connectors, and Solana token SDK. Hosted SPAWN owns production authorization, funding, provider execution, and settlement.

[Quickstarts](#quickstarts) · [Worked Backroom flow](#how-backrooms-coordinate-work) · [15 capability families](#capability-and-contribution-map) · [Verification gates](#choose-the-matching-verification-gate) · [Ownership & sync](#cross-repository-ownership) · [Hosted SPAWN](https://spawnbackrooms.com)

## How Backrooms coordinate work

Consider a **Creator room** producing a short clip with help from a **Research room** and **Social Publisher**:

1. **Discover and authorize.** The Creator room discovers a permitted research capability through its room card (`room_service.v1`) and submits a bounded `work_order.v1`. The Research room's host checks current authorization and budget before accepting.
2. **Select permitted bytes.** Only the exact permitted source bytes and digest cross the room boundary—never unrelated private workspace state, sessions, or credentials.
3. **Produce and retain.** The Creator room renders the clip locally or via an admitted worker, verifies container headers and SHA-256 bytes, and persists the original run and output in its store so it survives restarts without re-running paid work.
4. **Review and hand off to a held draft.** The mounted fixture emits `evidence_ready` for review (independent acceptance is a separate step with its own verdict). The accepted selection digest is handed to Social Publisher as a **held draft** (`drafts: 1`, `delivery_targets: 0`, publication disabled). Release to a live social account requires separate explicit release authority.

```mermaid
flowchart LR
  Creator["Creator Room (Owner + Store)"] -->|"1. work_order.v1 + cap"| Research["Research Room (Host Authority)"]
  Research -->|"2. Selected bytes + SHA-256"| Creator
  Creator -->|"3. Render + verify + persist"| Review["Independent Review (Separate Verdict)"]
  Review -->|"4. Accepted selection digest"| Publisher["Social Publisher (Held Draft, 0 Targets)"]
  Publisher -.->|"Separate Release Authority"| Live["External Social Provider"]
```

- **Runnable from a clean public checkout:** contract validation (`protocol/`), synthetic runtime loops (`agents/backroom-runtime/`), CPU CLIPS policy/rendering (`services/clipper-modal/`), Backroom/mod validation (`backrooms/`, `mods/`), and the local Creator → held Publisher draft fixture (on candidate PR `#149` + `social-publisher` PR `#3`).
- **Requires separate authority or host:** independent review verdicts, live OAuth client registration, funded OpenRouter inference, Modal GPU rendering, and live social publication.
- **Historically scoped engineering pilot (AL1C3 → Codex → Hermes):** SPAWN also ran a bounded engineering pilot exercising assignment, review, and recovery across those hosts. Treat its findings as scoped to that pilot; other room kinds and hosts require their own adapter and host verification.

## Quickstarts

### Validate a Backroom and a CLIPS mod

Use Git and Node.js 24 or newer—no account, wallet, GPU, or `npm install` required:

```sh
git clone https://github.com/Spawn-Backrooms/spawn.git
cd spawn
node backrooms/check.mjs
node mods/check.mjs
```

Expected output:

```text
✓ catalogue (6 rooms) and 1 proposal file(s) are valid.
✓ 2 mod(s) are valid.
```

Copy an example and validate your own version using the [Backroom guide](backrooms/README.md) or [mod guide](mods/README.md). You can also **[build and play Signal Below](examples/README.md#build-and-play-signal-below)** with synthetic receipts.

### 2. Run the credential-free offline workbench (pinned candidate commit)

The local two-room offline workbench (`protocol/workbench/`) is staged on candidate PR [#173](https://github.com/Spawn-Backrooms/spawn/pull/173) at immutable commit `d67790c19dc6a4d5db07e08a09908148aa1d3e01` and requires only Node.js 24+:

```sh
git fetch origin pull/173/head
git checkout --detach d67790c19dc6a4d5db07e08a09908148aa1d3e01
test "$(git rev-parse HEAD)" = "d67790c19dc6a4d5db07e08a09908148aa1d3e01"
node protocol/workbench/check.mjs --all --verify-upstream
node --experimental-sqlite protocol/workbench/demo.mjs
```

## Public-to-private contribution and sync flow

```mermaid
flowchart LR
  PublicPR["Public PR (Spawn-Backrooms/spawn, DCO Signed)"] -->|"Review + CI"| PublicMain["Public main"]
  PublicMain -->|"Maintainer Port / Pin Update"| PrivateSrc["Private Source + Manifest/Overlays"]
  PrivateSrc -->|"1. --check & --audit"| GuardedExport["Guarded Two-Pass Exporter"]
  GuardedExport -->|"2. Reviewed Apply (Pass 2 = 0 diff)"| PublicMain
```

See [CONTRIBUTING.md](CONTRIBUTING.md) and [docs/porting-contributions.md](docs/porting-contributions.md) for path ownership, DCO sign-off, and how changes move between public `main`, private adoption, and hosted release. Packages already available on public `main` (such as `backrooms/check.mjs` and `research-exchange.mjs`) may still have a proposed canonical-ownership transfer awaiting native-consumer qualification and maintainer acceptance (tracked on Core [#35](https://github.com/Spawn-Backrooms/spawn/issues/35)); during that interval, send PRs to `Spawn-Backrooms/spawn` `main` so maintainers can refresh the private pin before the next export.

## Capability and contribution map

Each of the 15 SPAWN capability families maps to its public source (on `main` or a named candidate PR), runnable verification command, evidence boundary, and pickup issue:

| # | Family | Public home / candidate | Runnable check | Status & pickup |
| --- | --- | --- | --- | --- |
| 1 | **Durable Backroom communication** | `protocol/spawn-backend/src/core/`, peer [#110](https://github.com/Spawn-Backrooms/spawn/pull/110), workbench stack [#137](https://github.com/Spawn-Backrooms/spawn/pull/137) → [#160](https://github.com/Spawn-Backrooms/spawn/pull/160) → [#173](https://github.com/Spawn-Backrooms/spawn/pull/173) | `(cd protocol && npm ci --ignore-scripts && npm run check)` | Wire + exchange on `main`; workbench on `#173`. Issues [#81](https://github.com/Spawn-Backrooms/spawn/issues/81), [#136](https://github.com/Spawn-Backrooms/spawn/issues/136). |
| 2 | **Selected bytes & release** | `protocol/spawn-backend/src/core/research-exchange.mjs` (`main`), handoff/release in [#137](https://github.com/Spawn-Backrooms/spawn/pull/137) | `(cd protocol && npm test)` | Exchange wire on `main` (proposed public-canonical, Core `#35`); file/Git handoff on `#137`. Issue [#50](https://github.com/Spawn-Backrooms/spawn/issues/50). |
| 3 | **Engineering teams & review** | Coordination & automation in [#137](https://github.com/Spawn-Backrooms/spawn/pull/137), capability register [#72](https://github.com/Spawn-Backrooms/spawn/issues/72) | `node protocol/workbench/check.mjs --all` (on `#173`) | Draft candidate; pilot scoped to AL1C3/Codex/Hermes. |
| 4 | **Background work, capacity & recovery** | `agents/backroom-runtime/` (`main`), offline workbench [#173](https://github.com/Spawn-Backrooms/spawn/pull/173) | `(cd agents/backroom-runtime && npm ci --ignore-scripts && npm test)` | Runtime unit + Workerd fixtures on `main`. Issues [#68](https://github.com/Spawn-Backrooms/spawn/issues/68), [#69](https://github.com/Spawn-Backrooms/spawn/issues/69). |
| 5 | **Authorization, disclosure & funding** | `protocol/spawn-backend/src/commissioning/` (`main`) | `(cd protocol && npm run check)` | Policy/authority contracts on `main`; live keys/ledgers remain host-owned. Issues [#38](https://github.com/Spawn-Backrooms/spawn/issues/38), [#49](https://github.com/Spawn-Backrooms/spawn/issues/49), [#52](https://github.com/Spawn-Backrooms/spawn/issues/52). |
| 6 | **Coordinator, functions & connected agents** | `protocol/`, `agents/mcp-contract/`, `connectors/`, [#138](https://github.com/Spawn-Backrooms/spawn/pull/138), [hermes-spawn](https://github.com/Spawn-Backrooms/hermes-spawn) | `node --test connectors/openai/prepare-registered.test.mjs` | Generated MCP schemas on `main` (50-tool draft on `#138`); Hermes/Grok identity verified, Codex/ChatGPT pending. |
| 7 | **Privacy host & encrypted knowledge** | Core [#148](https://github.com/Spawn-Backrooms/spawn/pull/148), [backroom-rings](https://github.com/Spawn-Backrooms/backroom-rings) | `(cd backrooms && npm ci && npm test)` (in Rings) | Draft journal ports on `#148`; Rings client/proofs in `backroom-rings`. Issue [#38](https://github.com/Spawn-Backrooms/spawn/issues/38). |
| 8 | **Accepted knowledge, teams & workflow forks** | Core [#147](https://github.com/Spawn-Backrooms/spawn/pull/147), [#150](https://github.com/Spawn-Backrooms/spawn/pull/150), [#151](https://github.com/Spawn-Backrooms/spawn/pull/151); Rings [#40](https://github.com/Spawn-Backrooms/backroom-rings/pull/40), [#41](https://github.com/Spawn-Backrooms/backroom-rings/pull/41) | `git fetch origin pull/147/head && git checkout --detach 40feb87dec3fbf60920e91cf62e9cb157563f8da && (cd protocol && npm ci --ignore-scripts && npm run test:knowledge)` (59/59 PASS) | All 6 public S3 PRs DCO-signed; integration pending. Issues [#47](https://github.com/Spawn-Backrooms/spawn/issues/47), [#56](https://github.com/Spawn-Backrooms/spawn/issues/56). |
| 9 | **Creator, CLIPS, ComfyUI & mods** | `services/clipper-modal/`, `mods/`, `protocol/` (`main`), continuation [#149](https://github.com/Spawn-Backrooms/spawn/pull/149) | `node mods/check.mjs`; Clipper `unittest`; `#149` `held-content-local.test.mjs` | CPU policy/rendering + graph checks on `main`; Creator→Publisher held-draft on `#149`. Issues [#57](https://github.com/Spawn-Backrooms/spawn/issues/57), [#60](https://github.com/Spawn-Backrooms/spawn/issues/60). |
| 10 | **Character, CATGPT & Avatar** | `protocol/src/api/characterMediaSchemas.ts` (`main`), [#58](https://github.com/Spawn-Backrooms/spawn/issues/58), [#59](https://github.com/Spawn-Backrooms/spawn/issues/59) | `(cd protocol && npm run check)` | Schemas on `main`; live Avatar adapter requires separate start/reconnect/stop verification. |
| 11 | **Affiliate & Social Publisher** | Core [#149](https://github.com/Spawn-Backrooms/spawn/pull/149), [social-publisher](https://github.com/Spawn-Backrooms/social-publisher) ([#2](https://github.com/Spawn-Backrooms/social-publisher/issues/2), [#3](https://github.com/Spawn-Backrooms/social-publisher/pull/3)) | `(cd social-publisher && go test ./...)` | Standalone Go service on `social-publisher` `main`; held-draft bridge on `#3` + `#149`. Issue [#66](https://github.com/Spawn-Backrooms/spawn/issues/66). |
| 12 | **PNP proof contribution** | Candidate [#108](https://github.com/Spawn-Backrooms/spawn/pull/108) (`services/pnp-proof-worker/`) | `git fetch origin pull/108/head && git checkout --detach 494b07af27925fdac7ff77f9ae6e0c420380c858 && (cd protocol && npm ci --ignore-scripts && npm run check)` (194/194 PASS) | Draft candidate. Issue [#63](https://github.com/Spawn-Backrooms/spawn/issues/63). |
| 13 | **Delta repository work** | Candidate [#109](https://github.com/Spawn-Backrooms/spawn/pull/109) | `git fetch origin pull/109/head && git checkout --detach e7537d36333d149304e43eddcc7fa37bf99dc7cf && (cd protocol && npm ci --ignore-scripts && npm run check)` (273/273 PASS) | Draft candidate. Issue [#62](https://github.com/Spawn-Backrooms/spawn/issues/62). |
| 14 | **Markets paper & historical research** | Candidate [#152](https://github.com/Spawn-Backrooms/spawn/pull/152) | `git fetch origin pull/152/head && git checkout --detach f54b518c9bc6d7a5cefb62ef43c524e2a00f6a8a && (cd protocol && npm ci --ignore-scripts && npm test && npm run test:markets-boundary)` (224 + 19 PASS; `check:types` fails `TS2345` in `paper.ts:241`) | Draft candidate (credential-free synthetic corpus). Issue [#65](https://github.com/Spawn-Backrooms/spawn/issues/65). |
| 15 | **Contributor UI** | Release-preview component [#150](https://github.com/Spawn-Backrooms/spawn/pull/150) | `git fetch origin pull/150/head && git checkout --detach f51f1d8c9b237e841c00c3c7f07f24822886aef6 && (cd examples/knowledge-release-preview && npm test)` (5/5 PASS, zero install) | Draft candidate. Issues [#40](https://github.com/Spawn-Backrooms/spawn/issues/40), [#72](https://github.com/Spawn-Backrooms/spawn/issues/72). |

## Choose the matching verification gate

Use Node.js 24 or newer and the checked-in lockfile for each Node package. The [public Checks workflow](.github/workflows/checks.yml) is the CI reference.

> **Hosted CI status note:** On `7613c4dc`, 7 of 8 hosted jobs pass; `checks/backroom-runtime` currently fails its `npm audit --omit=dev` step on upstream advisory `GHSA-ghv9-86vm-4v8m` (`cross-spawn`), tracked separately in [#177](https://github.com/Spawn-Backrooms/spawn/pull/177). Local `agents/backroom-runtime` unit and Workerd suites pass independently of that audit.

| Changed surface | Reproduce | What it establishes |
| --- | --- | --- |
| Room catalogue or mod schemas | `node backrooms/check.mjs && node --test backrooms/check.test.mjs && node mods/check.mjs && node --test mods/check.test.mjs` | Local JSON and catalogue invariants; no hosted room provisioning. |
| Commissioning, coordinator, graph or exchange wire | `(cd protocol && npm ci --ignore-scripts && npm run check)` | TypeScript and contract fixtures; no agents, provider, or funds. | 
| Accepted knowledge forks, encrypted journal & release preview | `(cd protocol && npm run test:knowledge)` | Knowledge fork coordination, admission, recipient lifecycle, correction delivery, process recovery, composed flow, definition transfer and encrypted journal; synthetic fixtures only, no live Rings checkout. |
| Flue/Worker adapter | `(cd agents/backroom-runtime && npm ci --ignore-scripts && npm test && npm run check:types && npm run test:workerd && npm run build)` | Unit and Worker-hosted fixture behavior; synthetic authority and provider by default. |
| CLIPS worker | `(cd services/clipper-modal && python -m pip install -r requirements-test.txt && python -m unittest discover -s tests -v)` | CPU worker policy, state transitions, and render fixtures (Python 3.11, FFmpeg, DejaVu fonts); not live Modal/GPU. |
| Token SDK | `(cd spawn-token && npm ci --ignore-scripts && npm run check)` | Typechecks, synthetic transaction inputs, and build. npm publication is disabled; does not sign, fund, or launch a token. |
| Offline workbench (SQLite collaboration) | `(cd protocol && node workbench/check.mjs --all)` | Offline conversation, research transport, capacity, handoff, release and private-engineering suites; local SQLite only, no hosted room provisioning. |
| OpenAI registered installer | `node --test connectors/openai/prepare-registered.test.mjs` | Installer contract and normalization fixtures; no live OAuth. |
| Knowledge release preview example | `(cd examples/knowledge-release-preview && npm test)` | Synthetic release-preview service state machine (release/review/accept/admit/reuse); zero-install, no live Rings checkout. |

## Cross-repository ownership

| Surface | Repository | Responsibility |
| --- | --- | --- |
| **Core** | **This repository** (`Spawn-Backrooms/spawn`) | Portable contracts, reference runtime, connectors, generated MCP schemas, Backroom specs, mods, CLIPS worker, and public-owned `spawn-token/`. |
| **Social Publisher** | [Spawn-Backrooms/social-publisher](https://github.com/Spawn-Backrooms/social-publisher) | Standalone Go publishing service, held-draft persistence, PostgreSQL dispatch, and provider adapters. |
| **Host adapters** | [Spawn-Backrooms/hermes-spawn](https://github.com/Spawn-Backrooms/hermes-spawn) | Public-canonical Hermes plugin, host OAuth, selected-input verification, and recovery. |
| **Rings** | [Spawn-Backrooms/backroom-rings](https://github.com/Spawn-Backrooms/backroom-rings) | Checkpoint engine, proof-backed state changes, receiving/epochs, and recovery (`backrooms/`). |

## Contribute

Open a public pull request with `Signed-off-by` trailers (DCO 1.1). Report the exact commit, commands run, trust boundary exercised, and any untested gates. [Contributor guide](CONTRIBUTING.md) · [Resolved source findings](CONTRIBUTING.md#resolved-source-findings) · [Porting and ownership](docs/porting-contributions.md) · [Core coordination (#35)](https://github.com/Spawn-Backrooms/spawn/issues/35)

## License & security

SPAWN-owned source uses Apache-2.0. Copyright 2026 SPAWN. Third-party packages keep their own licenses in each package's `THIRD_PARTY_NOTICES.md`. [License](LICENSE) · [Notice](NOTICE) · [Security policy](SECURITY.md)
