#!/bin/sh
set -eu
cd "$(dirname "$0")/verifier"
export CARGO_PROFILE_DEV_DEBUG=0 CARGO_PROFILE_DEV_TRIM_PATHS=all CARGO_INCREMENTAL=0
RUSTC_BOOTSTRAP=1 cargo build --locked -Z trim-paths
