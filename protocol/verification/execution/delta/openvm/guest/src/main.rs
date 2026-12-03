#![no_std]
#![no_main]

#[path = "../../../kernel.rs"]
mod kernel;

use openvm_sha2::{Digest, Sha256};

openvm::entry!(main);

fn main() {
    let packet = openvm::io::read_vec();
    assert!((36..=36 + kernel::MAX_INPUT).contains(&packet.len()));
    let count = u32::from_le_bytes(packet[32..36].try_into().unwrap()) as usize;
    let input = &packet[36..];
    assert_eq!(count, input.len());
    let outcome = u32::from(kernel::accepts(input));
    let mut journal = Sha256::new();
    journal.update(&packet[..32]);
    journal.update(&Sha256::digest(input));
    journal.update(&outcome.to_le_bytes());
    openvm::io::reveal_bytes32(journal.finalize().into());
}
