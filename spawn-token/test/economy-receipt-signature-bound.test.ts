import { describe, expect, it } from 'vitest';
import { verifyEconomyFeeReceipt } from '../src/economy/receipt.js';

describe('verifyEconomyFeeReceipt signature bound', () => {
  it('refuses an overlong signature before base58 decoding it', async () => {
    // bs58 decoding is quadratic in input length; a 64-byte signature is at
    // most 88 base58 characters, so anything past the launch verifier's
    // 128-character cap is refused by length, not decoded first.
    const result = await verifyEconomyFeeReceipt(
      {} as never, {} as never, {} as never, 'z'.repeat(20_000), {} as never,
    );
    expect(result).toEqual({ status: 'rejected', reason: 'INVALID_TRANSACTION_SIGNATURE' });
  });
});
