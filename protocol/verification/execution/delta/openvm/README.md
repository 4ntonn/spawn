# OpenVM verification of Delta W6 candidates

The native OpenVM 2.1.0 application guest imports the same Rust certificate predicate as the RISC Zero guest. Its output authenticates the hash of the same 68-byte public journal. The checked-in `profile.json` pins this guest's executable commitment. Its application configuration matches the earlier OpenVM pilot, so the verifier and application key are reused from the [qualified engine](../../openvm/README.md).

From `protocol/verification/execution/`, replay a retained proof using the locally approved verifier and the original candidate and selected result:

```sh
node verify.mjs spawn.execution.delta-w6-collinear.openvm-2.1.0-app.v1 \
  delta/fixtures/pass.json delta-w6-collinear delta/fixtures/pass.bin delta/fixtures/pass.le32 \
  delta/openvm/fixtures/pass.app.proof "$SPAWN_OPENVM_VERIFIER"
```

To produce another proof, provision the official CPU cargo-openvm v2.1.0, Node 24 and the pinned Rust toolchain from the engine guide. From the same directory run:

```sh
export OPENVM_WORK="$PWD/target/delta-openvm"
mkdir -p "$OPENVM_WORK"
cargo openvm keygen --app-only --manifest-path delta/openvm/guest/Cargo.toml \
  --config delta/openvm/guest/openvm.toml --output-dir "$OPENVM_WORK"
cmp "$OPENVM_WORK/app.vk" openvm/fixtures/app.vk
node delta/verify.mjs input delta/fixtures/pass.json delta-w6-collinear delta/fixtures/pass.bin \
  delta/fixtures/pass.le32 > "$OPENVM_WORK/input.bin"
node --input-type=module -e 'import fs from "node:fs"; console.log(JSON.stringify({input:["01"+fs.readFileSync(process.argv[1]).toString("hex")]}))' \
  "$OPENVM_WORK/input.bin" > "$OPENVM_WORK/input.json"
RAYON_NUM_THREADS=2 cargo openvm prove app --manifest-path delta/openvm/guest/Cargo.toml \
  --app-pk "$OPENVM_WORK/app.pk" --exe delta/openvm/fixtures/w6.vmexe \
  --input "$OPENVM_WORK/input.json" --proof "$OPENVM_WORK/pass.app.proof"
node verify.mjs spawn.execution.delta-w6-collinear.openvm-2.1.0-app.v1 \
  delta/fixtures/pass.json delta-w6-collinear delta/fixtures/pass.bin delta/fixtures/pass.le32 \
  "$OPENVM_WORK/pass.app.proof" "$SPAWN_OPENVM_VERIFIER"
```

Use `cargo openvm build --locked --manifest-path delta/openvm/guest/Cargo.toml --config delta/openvm/guest/openvm.toml --output-dir "$OPENVM_WORK"` to rebuild the guest from source. The qualified build used Rust 1.100.1 with rust-src, `OPENVM_RUST_TOOLCHAIN=stable` set to that release and `RUSTC_BOOTSTRAP=1`. Local compiler paths can affect the guest identity. Use the pinned retained VM executable to replay this profile and evaluate a changed executable separately.

## Local results

The native application proof verified all three certificate results against the same upstream rule and retained mission inputs used in the RISC Zero comparison. The two-thread prover for the four-signature example received SIGKILL after 108.715 s at 2,631,440 KiB peak RSS and emitted no proof. A fresh one-thread run succeeded. The signal alone does not identify its cause.

| Input | Expected and verified result | Successful prove time | Threads | Peak RSS | Proof bytes |
| --- | --- | ---: | ---: | ---: | ---: |
| One signature | Pass | 151.723 s | 2 | 2,628,380 KiB | 559,765 |
| Duplicate signature in a correction | Reject | 149.467 s | 2 | 2,627,896 KiB | 559,765 |
| Four-signature closure | Pass | 285.086 s | 1 | 2,627,840 KiB | 560,790 |

The CPU prover ran on the same shared Linux host as the RISC Zero pilot. A fresh process using the pinned, unoptimized OpenVM verifier checked the four-signature proof in 1.128 s. The comparison records the interrupted attempt as well as successful runs. [Inputs, proof digests and resource observations](../qualification.json)
