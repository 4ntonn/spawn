# Delta W6 collinearity certificate

An independent reviewer can verify that the ProximityPrize W6 collinearity verifier accepted or rejected the exact signature certificate in a retained SPAWN candidate delivery. The public Python probe checks a finite combinatorial condition in the rate-1/4, n=16, k=4 research lane. Each signature selects three of seven root coordinates and three of nine missed coordinates. The guest checks distinctness, pair intersections, root-fiber size, the geometry of balanced triples, and closure when two balanced triples share a pair. The upstream reference and licensing details are in [upstream/NOTICE.md](upstream/NOTICE.md).

The bounded profile admits 1–13 signatures. It covers the assertions in upstream `verify(sigs)`. Its witness-count printout is diagnostic. Solver constraints in `build()`, including the W2 bound, sit outside this profile. A successful execution produces a **pass** or **reject** result for this subcheck. Both have genuine execution proofs. Neither result establishes the Delta theorem, completeness of the search, Lean validation, payer authority, release approval or supervisor qualification.

## Receiver inputs and public claim

Select the retained original delivery, stage, candidate input, claimed output bytes, complete proof and locally qualified verifier. The candidate's file source selects the **input** by exact SHA-256 and byte length. The result artifact is four separate little-endian bytes. The SHA-256 of canonical [mission.json](mission.json) selects the upstream mission manifest. The checker policy binds that manifest and its rule, and the statement digest binds the statement in the manifest. The exchange envelope selects the original assignment, candidate revision, parent, actor, target, disclosure and grant.

Each encoded certificate starts with a one-byte signature count. Every record is eight bytes, `3, root0, root1, root2, 3, missed0, missed1, missed2`. Coordinate order within each triple is immaterial to the rule and remains committed by the input hash. Repeated coordinates, illegal ranges, bad record lengths or inconsistent counts fail the subcheck. The wire profile bounds the candidate to 1–105 bytes. Input outside that wire bound fails before verifier dispatch.

The guest reads a 32-byte context, little-endian u32 input length, then the input. The context is SHA-256 of the UTF-8 prefix `SPAWN execution receipt v1` followed by one NUL and canonical JSON containing `envelope_sha256`, `rule`, and `stage`. The logical journal is exactly 68 bytes, built as `context || SHA256(input) || u32_le(result)`. The RISC Zero verifier checks a native, assumption-free composite receipt for the pinned image and the entire expected journal. A stored result includes both `verdict: "execution_verified"` and `check_outcome: "pass" | "reject"`. The receiver controls the profile and its trust pins. This standalone verifier can replay historical receipts. Current assignment authority, retries, cancellation and evidence custody belong to the surrounding research transport.

## Reproduce

Run the commands from `protocol/verification/execution` on Linux x86-64 using the Rust 1.100.1 toolchain, rust-src, and RISC Zero 3.1.0 binary specified in the [execution build instructions](../README.md). The build uses the existing Cargo lockfiles, packaged upstream kernel, compiler pin and path trimming.

```sh
export CARGO_TARGET_DIR="$PWD/target"
sh build.sh delta-guest
python3 delta/baseline.py delta/fixtures/pass.bin
python3 delta/baseline.py delta/fixtures/reject.bin
python3 delta/baseline.py delta/fixtures/quad.bin
python3 delta/compare.py
r0vm --id --elf "$CARGO_TARGET_DIR/delta-w6-collinear.r0bf"
export SPAWN_RECEIPT_VERIFIER="$CARGO_TARGET_DIR/release/spawn-receipt-verifier"
node --test delta/verify.test.mjs
for name in pass reject quad; do
  node delta/verify.mjs verify "delta/fixtures/$name.json" delta-w6-collinear \
    "delta/fixtures/$name.bin" "delta/fixtures/$name.le32" \
    "delta/fixtures/$name.receipt" "$SPAWN_RECEIPT_VERIFIER"
done
```

The pinned image ID is `1221a0f923666c3e11bc3837379b21849c98c3c309a1f90a9d1389f6d1532ff3`. Compare the program and verifier binary hashes against [profile.json](profile.json). The test independently checks the old count-LF proof against this program and exercises changed assignment, stage, candidate, policy, mission and result. The native equivalence script compares 1,233 cases between the extracted upstream Python function and the actual Rust guest kernel built for the host CPU. It includes all single-byte perturbations with values 0–9 around a valid four-signature example and seeded certificates up to the bound. These comparisons exercise a bounded port and do not constitute a formal equivalence proof.

To produce a new receipt for the four-signature fixture, run:

```sh
node delta/verify.mjs input delta/fixtures/quad.json delta-w6-collinear \
  delta/fixtures/quad.bin delta/fixtures/quad.le32 > "$CARGO_TARGET_DIR/delta-quad.input"
env -u RISC0_DEV_MODE RAYON_NUM_THREADS=2 r0vm --elf "$CARGO_TARGET_DIR/delta-w6-collinear.r0bf" \
  --initial-input "$CARGO_TARGET_DIR/delta-quad.input" --receipt-kind composite \
  --receipt "$CARGO_TARGET_DIR/delta-quad.receipt"
node delta/verify.mjs verify delta/fixtures/quad.json delta-w6-collinear \
  delta/fixtures/quad.bin delta/fixtures/quad.le32 "$CARGO_TARGET_DIR/delta-quad.receipt" \
  "$SPAWN_RECEIPT_VERIFIER"
```

## Measured native and proof costs

The pass and reject certificate values come from upstream's regression suite. The rejected delivery is a linked correction containing the duplicate signature. The four-signature example is constructed for this pilot and exercises balanced triples, shared-pair closure and all six four-point pair scores. Every row below includes a retained real proof replayed using a separately built, pinned verifier.

| Candidate | Signatures | Result | Direct Python | Prove wall time | Prover peak RSS | Local verify, full CLI | Receipt |
|---|---:|---|---:|---:|---:|---:|---:|
| Published positive case | 1 | pass | 4.35 µs | 24.51 s | 315,184 KiB | 113.86 ms | 209,750 B |
| Published duplicate case | 2 | reject | 9.07 µs | 24.53 s | 314,920 KiB | 79.95 ms | 209,750 B |
| Four-signature closure case | 4 | pass | 41.11 µs | 27.39 s | 315,504 KiB | 80.30 ms | 209,750 B |

Linux x86-64 shared AMD EPYC 9V74; CPU prover with two Rayon threads. Each proving time is one wall-clock run. Native timing is the arithmetic mean of 2,000 in-process runs of `baseline.accepts` using resident input; verifier timing is the median of five fresh Node CLI processes including local binary pinning, receipt verification and process startup. These measure different operational paths. Python is 3.12.16. Prover RSS uses Linux child-process `getrusage`. This pilot demonstrates portable verification of an original run. A direct rerun has far lower cost on all measured certificates.

## Two engines and durable stage attachment

The OpenVM and RISC Zero guests compile the same `kernel.rs`. The native OpenVM application proof commits to SHA-256 of the 68-byte journal, and the RISC Zero native composite receipt reveals the journal directly. Both journal checks bind the independently selected mission, candidate input and computed result. [OpenVM build, proof replay and local timings](openvm/README.md).

From `protocol/verification/execution/`, set the two native verifier paths per the engine build guides. Run:

```sh
node verify.mjs spawn.execution.delta-w6-collinear.openvm-2.1.0-app.v1 \
  delta/fixtures/reject.json delta-w6-collinear delta/fixtures/reject.bin delta/fixtures/reject.le32 \
  delta/openvm/fixtures/reject.app.proof "$SPAWN_OPENVM_VERIFIER"
node --test delta/verify.test.mjs delta/openvm/verify.test.mjs
SPAWN_STAGE_FIXTURE=delta-risc0 node --test stage-evidence.test.mjs
SPAWN_STAGE_FIXTURE=delta-openvm node --test stage-evidence.test.mjs
```

The workbench qualification sends the accepted assignment and candidate through the ordinary research exchange. It attaches the first proof twice concurrently and gets one stored original. A linked correction receives a new proof with a rejection outcome. A fresh process reloads both original proof records and rechecks them against the separately retained input and result for each revision. Cancellation, lease expiry, authority change and substitution leave a pending stage without a new receipt.

### Relation to the native mission

The W6 subcheck is supplemental evidence on the public research exchange. The native Delta mission driver at `a142302bc26f497918ec53e8674385cf35ff4e1c` selects a Git candidate during formalization and checks its base, head, tree and source receipt. It has no consumer for this detached W6 receipt. Official mission attribution requires an authorized link between that selected Git candidate and the retained certificate and proof. Native validation then requires distinct settled originals for `scripts/validate.sh` and `scripts/validate.sh --axioms`, a completed axiom audit and independent review. The configured acceptance authority makes the final decision. [Native driver and stage gates](https://github.com/Spawn-Backrooms/spawn/blob/a142302bc26f497918ec53e8674385cf35ff4e1c/protocol/spawn-backend/src/slop-cash/research-mission-v2.mjs#L212-L267)

[Machine-readable qualification](qualification.json) records the three matched inputs, RISC Zero and OpenVM receipts, successful proving runs, the interrupted OpenVM attempt, the local rerun control and measurement exclusions. Provider charges were unmeasured.

The [native formalization attribution guide](native-attribution.md) describes the receiver-side link from a retained W6 check to an exact selected Git candidate from the Delta v2 mission driver.
