use std::{env, fs, error::Error, io::{self, Read}};
use openvm_sdk::{keygen::AppVerifyingKey, prover::verify_app_proof, DefaultStarkEngine};
use openvm_continuations::CommitBytes;
use sha2::{Digest, Sha256};
use p3_field::PrimeCharacteristicRing;

fn main() -> Result<(), Box<dyn Error>> {
    let args: Vec<_> = env::args().skip(1).collect();
    if args.len() != 4 {
        return Err("expected local verification key, its SHA-256, expected exe commitment, hex journal; supply app proof on stdin".into());
    }
    let vk_bytes = fs::read(&args[0])?;
    if hex::encode(Sha256::digest(&vk_bytes)) != args[1] {
        return Err("unexpected verification key".into());
    }
    let key: AppVerifyingKey = bitcode::deserialize(&vk_bytes)?;
    let journal = hex::decode(&args[3])?;
    if journal.len() != 68 {
        return Err("expected 68-byte statement".into());
    }
    const MAX_PROOF: usize = 8 * 1024 * 1024;
    let mut bytes = Vec::new();
    io::stdin().lock().take((MAX_PROOF + 1) as u64).read_to_end(&mut bytes)?;
    if bytes.len() > MAX_PROOF {
        return Err("proof exceeds profile limit".into());
    }
    let proof = bitcode::deserialize(&bytes)?;
    let exe = CommitBytes::from(verify_app_proof::<DefaultStarkEngine>(&key, &proof)?);
    if hex::encode(exe.as_slice()) != args[2] {
        return Err("unexpected executable".into());
    }
    let expected: Vec<openvm_sdk::F> = Sha256::digest(&journal).iter().map(|&b| openvm_sdk::F::from_u8(b)).collect();
    if proof.user_public_values.public_values != expected {
        return Err("unexpected public values".into());
    }
    println!("verified executable and SHA-256 of the expected 68-byte journal");
    Ok(())
}
