# OpenVM application proof for a selected research result

A receiving host can verify the same count-LF candidate and original Backroom stage as the adjacent RISC Zero adapter. The native OpenVM 2.1.0 application proof covers successful execution of the guest with its pinned executable commitment. The guest checks a 32-byte context, a little-endian input length and at most 4,096 input bytes. Its 32 public values are the SHA-256 of the 68-byte common journal, which contains the context, SHA-256 of the input and the four-byte little-endian LF count. The example has 65 input bytes and two LF octets.

## Verify the retained fixture

Run these commands from this directory on x86-64 Linux with procfs, Node 24, Rust 1.100.1 and a system linker. The first verifier build fetches locked public dependencies. Locally built and reviewed runtime identities belong to the receiver. The included policy records the binary digest qualified on this platform.

```sh
export RUSTUP_TOOLCHAIN=1.100.1
export CARGO_TARGET_DIR="$PWD/verifier/target"
sh build-verifier.sh
node verify.mjs ../fixtures/delivery.json stage-01 ../fixtures/input.txt ../fixtures/count.le32 \
  fixtures/count-lf.app.proof verifier/target/debug/spawn-openvm-count-lf-verifier
node --test verify.test.mjs
```

The adapter derives the expected journal from the independently retained delivery, stage, input and selected result. It checks the selected artifact against the original candidate. It pins and executes the local verifier by descriptor. The Rust verifier checks the local application key digest, validates every proof segment and the public-values Merkle opening using the upstream SDK, and compares the recovered executable commitment and public values with the local expectation. The tests include stage replay, a changed input with the same LF count, a changed result, an incorrect executable commitment, incorrect key pin, truncated proof and an unapproved verifier. Successful verification returns evidence tied to the original delivery and stage. The host owns acceptance and each subsequent effect.

## Generate another proof

The trusted application key is retained in `fixtures/app.vk`. Two independent invocations of OpenVM's application key generator produced identical bytes locally. The exact measured guest executable is retained in `fixtures/count-lf.vmexe`; its SHA-256 is recorded in `profile.json`. Install the official cargo-openvm v2.1.0 x86-64 CPU release, which reports revision `05f3b73`. Use an isolated work directory for the generated proving key and proof.

```sh
export OPENVM_WORK="$PWD/target/qualification"
mkdir -p "$OPENVM_WORK"
cargo openvm keygen --app-only --manifest-path guest/Cargo.toml --config guest/openvm.toml \
  --target-dir "$OPENVM_WORK/target" --output-dir "$OPENVM_WORK"
cmp "$OPENVM_WORK/app.vk" fixtures/app.vk
node ../handoff.mjs input ../fixtures/delivery.json stage-01 ../fixtures/input.txt ../fixtures/count.le32 > "$OPENVM_WORK/input.bin"
node --input-type=module -e 'import fs from "node:fs"; console.log(JSON.stringify({input:["01"+fs.readFileSync(process.argv[1]).toString("hex")]}))' \
  "$OPENVM_WORK/input.bin" > "$OPENVM_WORK/input.json"
RAYON_NUM_THREADS=2 cargo openvm prove app --manifest-path guest/Cargo.toml --app-pk "$OPENVM_WORK/app.pk" \
  --exe fixtures/count-lf.vmexe --input "$OPENVM_WORK/input.json" --proof "$OPENVM_WORK/count-lf.app.proof"
node verify.mjs ../fixtures/delivery.json stage-01 ../fixtures/input.txt ../fixtures/count.le32 \
  "$OPENVM_WORK/count-lf.app.proof" verifier/target/debug/spawn-openvm-count-lf-verifier
```

The reference guest source and its dependency lock are under `guest/`. It was built with `cargo openvm build --locked --manifest-path guest/Cargo.toml --config guest/openvm.toml --output-dir "$OPENVM_WORK"`, Rust 1.100.1 with the rust-src component, `OPENVM_RUST_TOOLCHAIN=stable` pointing at that version, and `RUSTC_BOOTSTRAP=1`. The original guest build embeds compiler paths. Use the retained executable for exact replay. A different executable commitment requires separate review and explicit policy enrollment. Proof bytes and timing may vary.

## Local qualification

One proof was generated on a shared x86-64 AMD EPYC host with two Rayon threads, using the native SHA-2 extension. Generation took 157.288 seconds and peaked at 2,626,592 KiB resident memory. The proof occupies 559,765 bytes and the application verifying key 241,643 bytes. Three fresh Node processes verified the retained proof in 1.188, 1.241 and 1.196 seconds using the unoptimized, path-trimmed Rust verifier. Maximum observed process RSS during these checks was 46,780 KiB. Concurrent work and differing compiler optimization settings affect comparisons with other engines.

The retained format is a native application proof. Qualification covers this guest, key and fixture. Recursive aggregation, the certified recursive verifier, EVM wrappers, zero-knowledge disclosure guarantees and post-quantum parameter estimates each need separate evidence. [Upstream native verifier](https://github.com/openvm-org/openvm/blob/05f3b73e7294fbb6d38155abafc98f1fe2bcfb73/crates/sdk/src/prover/app.rs) · [Upstream proof modes](https://docs.openvm.dev/book/writing-apps/generating-proofs/).
