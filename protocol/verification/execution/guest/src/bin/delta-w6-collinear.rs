#![no_std]
#![no_main]
use risc0_zkvm::{guest::env, sha::{Impl, Sha256}};

#[path = "../../../delta/kernel.rs"]
mod kernel;

risc0_zkvm::guest::entry!(main);
fn main() {
    let mut context = [0u8; 32];
    let mut len = [0; 4];
    env::read_slice(&mut context);
    env::read_slice(&mut len);
    let size = u32::from_le_bytes(len) as usize;
    let mut buf = [0u8; kernel::MAX_INPUT];
    assert!(size <= buf.len());
    let input = &mut buf[..size];
    env::read_slice(input);
    let result = u32::from(kernel::accepts(input));
    env::commit_slice(&context);
    env::commit_slice(Impl::hash_bytes(input).as_bytes());
    env::commit_slice(&result.to_le_bytes());
}
