# Delta/Slop repository runner — public source opening

This commit publishes the merged reusable source closure: source acquisition, exact Git archive/checkout verification, historical/dependency object verification, durable SQLite runner, signed supervisor, Linux resource-enforcing launcher, dependency bundle verification and the existing test suites. It is not a live Backroom, paid runner, or qualified execution installation. The native mission/authority, Bank and actual service routing remain maintained separately.

## Pinned source and tooling

- Historical root a15abf509f39bf87781119462b81d9c5e08a6848 / tree f1b46359686d510c2463af3d4e3703286b1cfbd6, exact source profile in src/contracts.ts, Lean 4.35.0, unmodified Lake lock in upstream-pins/lake-manifest.json.
- Node >=24 and locked dev dependencies; Linux with cgroup v2, immutable mounts, pinned bubblewrap and compiled launcher for actual isolated execution. Never substitute a fake cgroup directory or mutable image.
- `source-inventory.json` records every copied source/test blob and mode. Check the files with `git hash-object <path>` against the inventory before reproduction. No private source identifiers or host records are included.

## Checks from a clean checkout

    cd services/slop-cash-runner
    npm ci --ignore-scripts
    npm run typecheck
    npm test

Tests exercise actual SQLite and filesystem behavior, signed synthetic supervisor responses, source validation, and native fail-closed guards. Archive-dependent cases require exact pinned public source archive and tree inputs. Use only public source files, bounded acquisition, a new private journal directory and an independent local host. Read the individual suite prerequisites; missing or skipped cases are not passes.

The installed supervisor image builder requires an approved digest-pinned Linux base, e.g. `node native/build-supervisor-image.mjs --check APPROVED_BASE@sha256:DIGEST local/supervisor:test`; replace the schematic digest with a real reviewed pin. The image is not supplied here. The --build path consumes compute and needs the operator's approval. Source/checkout preparation and bundle verification do not confer execution authority. A successful process is not a formal proof. Measured Linux usage is not a provider bill.

## Remaining

The current candidate-aware mission driver, checkout and runner adapter are pending native review; they are not part of this merged-source snapshot. Public-safe draft follow-through must identify the exact experimental source. Actual harmless pinned repository execution through the isolated Linux boundary, original recovery, resource/cancellation checks, independent reproduction and both official historical validators are still unqualified. No source export implies production admission, grants, payment, upstream submission or DCO signoff. See THIRD_PARTY_NOTICES.md.
