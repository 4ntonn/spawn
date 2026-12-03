//! Detached verifier for the RISC Zero 3.1 composite receipt profile.
use std::{env, io::{self, Read}};

use anyhow::{bail, ensure, Context, Result};
use bincode::Options;
use risc0_zkvm::{sha::Digest, InnerReceipt, Receipt};

const MAX_RECEIPT_BYTES: u64 = 8 * 1024 * 1024;
const JOURNAL_BYTES: usize = 32 + 32 + 4;

fn verify(image_id: &str, journal_hex: &str, input: impl Read) -> Result<()> {
    let expected_image = Digest::try_from(hex::decode(image_id)?.as_slice())?;
    let expected_journal = hex::decode(journal_hex)?;
    ensure!(expected_journal.len() == JOURNAL_BYTES, "invalid expected journal length");

    let mut encoded = Vec::new();
    input.take(MAX_RECEIPT_BYTES + 1).read_to_end(&mut encoded)?;
    ensure!(encoded.len() as u64 <= MAX_RECEIPT_BYTES, "receipt exceeds size limit");
    let receipt: Receipt = bincode::DefaultOptions::new()
        .with_fixint_encoding().with_limit(MAX_RECEIPT_BYTES).reject_trailing_bytes()
        .deserialize(&encoded).context("invalid receipt encoding")?;
    match &receipt.inner {
        InnerReceipt::Composite(inner) if inner.assumption_receipts.is_empty() => (),
        _ => bail!("expected a native composite receipt without dependencies"),
    }
    // verify() checks the seal, full successful final claim, empty unresolved
    // assumptions, original program image and the digest of this exact journal.
    receipt.verify(expected_image).context("invalid execution proof")?;
    ensure!(receipt.journal.bytes == expected_journal, "receipt public output mismatch");
    Ok(())
}

fn main() -> Result<()> {
    let args: Vec<_> = env::args().collect();
    ensure!(args.len() == 3, "usage: spawn-receipt-verifier IMAGE_ID JOURNAL_HEX < RECEIPT");
    verify(&args[1], &args[2], io::stdin().lock())
}

#[cfg(test)]
mod tests {
    use super::*;
    use risc0_zkvm::FakeReceipt;

    const FIXTURE: &[u8] = include_bytes!("../fixtures/count-lf.receipt");
    const IMAGE: &str = "02ad72268c9d0b8e868d5f0f85202f4b116a3ed63e6332f7654246989a9c84bb";

    #[test]
    fn rejects_mock_even_for_the_same_successful_claim_and_journal() {
        let original: Receipt = bincode::deserialize(FIXTURE).unwrap();
        let fake = InnerReceipt::Fake(FakeReceipt::new(original.claim().unwrap()));
        let journal_hex = hex::encode(&original.journal.bytes);
        let fake = Receipt::new(fake, original.journal.bytes);
        let bytes = bincode::serialize(&fake).unwrap();
        assert!(verify(IMAGE, &journal_hex, bytes.as_slice()).is_err());
    }

    #[test]
    fn rejects_another_program_even_with_the_genuine_journal() {
        let original: Receipt = bincode::deserialize(FIXTURE).unwrap();
        let journal_hex = hex::encode(&original.journal.bytes);
        assert!(verify(&"00".repeat(32), &journal_hex, FIXTURE).is_err());
    }
}
