#!/usr/bin/env sh
set -eu
cd "$(dirname "$0")"
case "${1:-}" in verifier|guest|delta-guest) ;; *) echo 'usage: sh build.sh verifier|guest|delta-guest' >&2; exit 2 ;; esac

rustc -vV | grep -qx 'commit-hash: 20ddd01716a87c0fcf06ae4752d85a4abc15bcdf' || {
  echo 'this profile requires rustc 1.100.1 (20ddd0171) and rust-src' >&2
  exit 1
}
CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$PWD/target}"
mkdir -p "$CARGO_TARGET_DIR"
CARGO_TARGET_DIR="$(cd "$CARGO_TARGET_DIR" && pwd)"
# The pinned upstream Rust target needs Cargo's build-std support. Path trimming
# keeps the guest commitment and verifier independent of checkout directories.
export CARGO_TARGET_DIR RUSTC_BOOTSTRAP=1 CARGO_PROFILE_RELEASE_TRIM_PATHS=all
cargo build --locked --release -Z trim-paths --bin spawn-receipt-verifier --example package_guest
if [ "$1" != verifier ]; then
  guest=spawn-count-lines
  output=count-lf
  if [ "$1" = delta-guest ]; then
    guest=delta-w6-collinear
    output=delta-w6-collinear
  fi
  (
    cd guest
    export RUSTFLAGS='-C passes=lower-atomic -C link-arg=-Ttext=0x00200800 -C link-arg=--fatal-warnings -C panic=abort --cfg getrandom_backend="custom"'
    cargo build --locked --release -Z trim-paths -Z build-std=std,panic_abort \
      -Z build-std-features=compiler-builtins-mem --target riscv32im-risc0-zkvm-elf --bin "$guest"
  )
  "$CARGO_TARGET_DIR/release/examples/package_guest" \
    "$CARGO_TARGET_DIR/riscv32im-risc0-zkvm-elf/release/$guest" "$CARGO_TARGET_DIR/$output.r0bf"
fi
