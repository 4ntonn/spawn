# Detached verification of a Backroom execution receipt

A recipient can verify either a RISC Zero 3.1.0 native composite receipt or an OpenVM 2.1.0 native application STARK for the same public candidate. The guest counts literal LF octets, including consecutive LF octets, in up to 4,096 input bytes. Its four-byte result uses unsigned little-endian encoding. The example input has two LF octets and a final unterminated line.

## Apply the receiving Backroom’s preference

Call `ResearchStageEvidence.evaluate(subject, lease, stage[, receipt])` on the coordinating workbench. Its synchronous `evaluate` authority lookup supplies `{stage, rule, fence, input, artifact}` from the receiver’s selected work. An omitted `requirement` defaults to `direct_replay`. The receiver recomputes the rule and compares the exact four result bytes. A match returns `verification.verdict === "direct_replay_matched"`. For Delta W6 the receiver runs the checked-in Python 3 baseline, and `check_outcome` distinguishes a passing certificate from a correctly reported rejection. Replay leaves the receipt store empty for a new stage.

When the receiver needs evidence it can retain and independently reverify, its lookup returns `requirement: "independent_receipt"` and a locally approved `verifier` path. The caller supplies the receipt bytes. Each supported rule defaults to its pinned RISC Zero profile. A receiver that has qualified OpenVM can set its exact `profile` for that rule. A verified receipt is retained on the original stage and produces `verification.verdict === "execution_verified"`. A missing or invalid receipt fails this operation. The host checks its selection, fence, transport lease and inbox grant again before returning a replay result or committing a proof. The existing explicit `attach` and `reverify` APIs continue to admit only verified receipts.

To evaluate retained files from this directory, supply the rule and original work from receiver policy. These examples use the same public input and result.

```sh
node evaluate.mjs spawn.check.count-lf.v1 fixtures/delivery.json stage-01 fixtures/input.txt fixtures/count.le32
node evaluate.mjs spawn.check.count-lf.v1 fixtures/delivery.json stage-01 fixtures/input.txt fixtures/count.le32 \
  --require-receipt fixtures/count-lf.receipt "$SPAWN_RECEIPT_VERIFIER"
```

File evaluation returns a verdict to the caller. Use the workbench API above for lease authority and durable storage. The preference applies to the count-LF and bounded Delta W6 rules.

The CLIs in this directory and in `delta/` and `openvm/` run the same whether Node is given their real path, a symlink to the file or a directory alias such as a linked worktree. `node --test cli-entry.test.mjs` checks this for every CLI without a native verifier.

## Choose a verification profile

The unified CLI takes the receiver's explicit profile, original delivery, stage, input, selected artifact, receipt and local verifier executable. Each profile uses its own pinned verifier and proof format. The OpenVM guest reveals the SHA-256 digest of the same 68-byte journal the RISC Zero guest reveals directly.

```sh
node verify.mjs spawn.execution.count-lf.risc0-3.1.0-composite.v1 \
  fixtures/delivery.json stage-01 fixtures/input.txt fixtures/count.le32 \
  fixtures/count-lf.receipt "$SPAWN_RECEIPT_VERIFIER"
node verify.mjs spawn.execution.count-lf.openvm-2.1.0-app.v1 \
  fixtures/delivery.json stage-01 fixtures/input.txt fixtures/count.le32 \
  openvm/fixtures/count-lf.app.proof "$SPAWN_OPENVM_VERIFIER"
node --test verify.test.mjs
```

Export the two environment variables as paths to locally qualified binaries before running the commands. The build instructions and local measurements for OpenVM are in the [OpenVM profile](openvm/README.md).

## Verify the retained RISC Zero receipt

Use Node 24 or newer, x86-64 Linux with procfs, a system linker and Rust 1.100.1. Run the following commands from this directory. The first build downloads public packages. The compiled verifier subsequently runs offline.

```sh
rustup toolchain install 1.100.1 --profile minimal --component rust-src
export RUSTUP_TOOLCHAIN=1.100.1
sh build.sh verifier
node handoff.mjs verify fixtures/delivery.json stage-01 fixtures/input.txt fixtures/count.le32 \
  fixtures/count-lf.receipt target/release/spawn-receipt-verifier
SPAWN_RECEIPT_VERIFIER="$PWD/target/release/spawn-receipt-verifier" node --test handoff.test.mjs
CARGO_PROFILE_RELEASE_TRIM_PATHS=all RUSTC_BOOTSTRAP=1 cargo test --locked --release -Z trim-paths
```

Direct re-execution of the same public predicate takes a few lines of Python and needs only the selected input and candidate artifact.

```sh
python3 - <<'PY'
from pathlib import Path
data = Path("fixtures/input.txt").read_bytes()
expected = int.from_bytes(Path("fixtures/count.le32").read_bytes(), "little")
assert data.count(b"\n") == expected == 2
PY
```

The detached verifier reports the original envelope digest, stage, checker rule, native profile, image ID and exact receipt digest. Re-verification is read-only. The caller supplies the retained, authorized candidate delivery, stage and selected input from its own storage. It can attach the returned record to that stage under its ordinary persistence and review rules. An imported proof supplies no grant, review decision or payment authority.

## What the verified journal contains

The 68-byte logical journal consists of a 32-byte context hash, SHA-256 of the input, and the raw four-byte artifact. The guest reads the context and independently computes the other two quantities. Both the native verifier and the receiver compare exact bytes. The context hash is SHA-256 over UTF-8 `SPAWN execution receipt v1` followed by a zero byte and Core's canonical JSON representation of `{envelope_sha256, rule, stage}`. The rule is `spawn.check.count-lf.v1`. The digest of the retained candidate envelope binds the assignment, both project and room endpoints, candidate revision, checker policy and selected source. The checker policy for this fixture is the tagged SHA-256 digest of the UTF-8 rule name.

An offline receiver uses its own policy to supply the image ID and independently accepted verifier digest in `profile.json`. The Node entry point hashes the opened verifier then executes that same file descriptor. Its Rust implementation admits only a composite receipt without attached assumptions, checks the successful, fully resolved final claim with `Receipt::verify`, validates the receipt seal and requires an exact journal match. The binary disables development mode at compile time. Input receipts must fit the local eight-MiB profile limit and use the exact pinned serialization.

## Reproduce the RISC Zero proof

The build fixes the Rust compiler commit and uses both Cargo lockfiles. The guest uses the upstream RISC Zero target and v1 compatibility kernel. The lookup of the expected image ID is independent of the proof. Use `r0vm` 3.1.0 from the official Linux release archive. Its published archive SHA-256 is `415ca205d4408f5d768b9e4d623f2aac6b869329a6cf965f0c57a88a6dbb5871`. The extracted `r0vm` used here had SHA-256 `990c7e55c5627c6d78968c5fa6c6c98119a6282b5298831ccb52178f0dff9310`. [Upstream release](https://github.com/risc0/risc0/releases/tag/v3.1.0)

```sh
sh build.sh guest
r0vm --id --elf target/count-lf.r0bf
sha256sum target/count-lf.r0bf
node handoff.mjs input fixtures/delivery.json stage-01 fixtures/input.txt fixtures/count.le32 > target/input.bin
env -u RISC0_DEV_MODE RAYON_NUM_THREADS=2 r0vm --elf target/count-lf.r0bf \
  --receipt-kind composite --initial-input target/input.bin --receipt target/fresh.receipt
node handoff.mjs verify fixtures/delivery.json stage-01 fixtures/input.txt fixtures/count.le32 \
  target/fresh.receipt target/release/spawn-receipt-verifier
```

Compare the displayed image ID and program binary digest with `profile.json`. Individual genuine receipts can differ. The retained fixture is 209,750 bytes and its SHA-256 is `622a6c373baac722f29c4a9bfc71290b4d38633269553c7a3b6f47bd7c3a1076`.

### RISC Zero local measurements

Three fresh proofs of the same 65-byte input each verified in a separate Node 24.22.3 process. The table records wall-clock time and peak resident memory on a shared AMD EPYC 9V74 Linux host with two Rayon prover threads. The direct check also opens the retained candidate, validates its binding, reads the input and compares the LF count in a fresh Node process. That column comes from three separate runs after the proving series.

| Run | Prove | Prover peak RSS | Receipt bytes | Detached verification | Direct check |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1 | 27.0750 s | 315,120 KiB | 209,750 | 90.4 ms | 72.2 ms |
| 2 | 31.2438 s | 315,480 KiB | 209,750 | 98.5 ms | 61.4 ms |
| 3 | 25.5996 s | 315,144 KiB | 209,750 | 81.4 ms | 55.2 ms |

These timings exclude compilation, network transfer and queueing. No provider price was measured. Direct replay costs less for this small input. The receipt delivers independent verification in an environment that can consume the journal and proof. These three observations provide a fixture for the [Rings #19 comparison](https://github.com/Spawn-Backrooms/backroom-rings/issues/19).

### Rebuilding on another host

For another Linux build, a receiver reviews the pinned verifier source and locks, reproduces the image commitment, tests the genuine fixture plus rejection cases against its reviewed binary, and registers that binary's digest in its locally administered profile. This registration belongs to the receiver's trust configuration. Preserve the previous profile and its decisions for historical review. Quarantine affected profiles for future acceptance when an upstream advisory changes the security assessment. Each supported platform needs its own qualification.

The public fixture establishes local native execution for this predicate. The proving host sees its inputs. Core's full hosted attachment, distinct-owner review, other checkers and the cross-engine economic decision have separate evidence requirements. [Core #479](https://github.com/Spawn-Backrooms/spawn/issues/479) · [Rings #19](https://github.com/Spawn-Backrooms/backroom-rings/issues/19) · [RISC Zero security model](https://dev.risczero.com/api/security-model)

## Retain the receipt on the original stage

A host that receives a candidate back on its coordinating workbench can attach a verified proof before acknowledging delivery. Use `ResearchStageEvidence` from `stage-evidence.mjs` with that `OfflineWorkspace` and a synchronous stage-authority lookup against the receiving store.

1. Append, lease and receive the normal contribution through the research transport. The candidate or correction must be present in the recipient inbox.
2. Call `evidence.attach(subject, lease, stage, proofBytes)`. For the `attach` lookup, resolve the expected stage, approved profile, verifier executable, input bytes and selected result bytes from the host's original work. Return these as `{stage, profile, verifier, input, artifact, fence}`. The fence is an opaque version of the current selection and authority. Changes to the selection, lease, profile or permission must invalidate an in-flight admission.
3. The native verifier runs outside the write transaction. Immediately before insertion, the adapter checks the original transport lease, current inbox read authority and stage selection again. The attachment identity includes the endpoints, full assignment, stage, candidate ID and revision. A SQLite transaction persists the full proof and its binding together. A duplicate returns the existing record. An incompatible original is refused.
4. After a lost response or restart, call `evidence.read(subject, deliveryId, stage)` for the exact original or `evidence.reverify(subject, deliveryId, stage)` to run the native verifier over it again. Return literal `true` from the `read` lookup only for a currently authorized historical disclosure. The `reverify` lookup resolves the original bytes and currently approved historical verifier. A corrected revision has a separate identity.

The retained workbench database contains the full proof, result metadata and digests. Apply the host's ordinary storage and disclosure policy. The host retains the selected input and result bytes. Authority reads must share the receiving transaction or an equivalent atomic fence. The operation records execution evidence. The ordinary reviewer, mission supervisor and settlement system control their own decisions.

Run the transport, lost-response, fresh-process restart, correction, cancellation and stale-lease checks with an approved native verifier:

```sh
SPAWN_RECEIPT_VERIFIER="$PWD/target/release/spawn-receipt-verifier" node --test stage-evidence.test.mjs
```

The [Delta W6 certificate profile](delta/README.md) runs a bounded research rule from the public ProximityPrize checker. The two engines verify both a positive result and a correction that fails the mathematical subcheck. The ordinary candidate transport retains each revision's original proof and can reverify both after a process restart.
