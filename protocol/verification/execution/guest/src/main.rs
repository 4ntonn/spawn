#![no_std]
#![no_main]

use risc0_zkvm::{guest::env, sha::{Impl, Sha256}};

risc0_zkvm::guest::entry!(main);

fn main() {
    let mut context = [0u8; 32];
    let mut size = [0u8; 4];
    env::read_slice(&mut context);
    env::read_slice(&mut size);
    let size = u32::from_le_bytes(size) as usize;
    let mut input = [0u8; 4096];
    assert!(size <= input.len());
    env::read_slice(&mut input[..size]);
    let input = &input[..size];
    let count = input.iter().filter(|byte| **byte == b'\n').count() as u32;
    env::commit_slice(&context);
    env::commit_slice(Impl::hash_bytes(input).as_bytes());
    env::commit_slice(&count.to_le_bytes());
}
