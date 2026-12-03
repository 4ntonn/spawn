#![no_main]
#![no_std]

use openvm_sha2::{Digest, Sha256};

openvm::entry!(main);

fn main() {
    let packet = openvm::io::read_vec();
    assert!((36..=4132).contains(&packet.len()));
    let n = u32::from_le_bytes(packet[32..36].try_into().unwrap()) as usize;
    let input = &packet[36..];
    assert_eq!(n, input.len());
    let count = input.iter().filter(|&&v| v == b'\n').count() as u32;
    let mut journal = Sha256::new();
    journal.update(&packet[..32]);
    journal.update(&Sha256::digest(input));
    journal.update(&count.to_le_bytes());
    openvm::io::reveal_bytes32(journal.finalize().into());
}
