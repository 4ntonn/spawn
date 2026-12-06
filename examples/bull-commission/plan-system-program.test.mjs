import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture } from './demo.mjs';
import { planCommission } from './plan.mjs';

// The all-zero public key is Solana's System Program, the Solana counterpart of
// the EVM zero address. SPAWN's native planner (prepareBullHire) refuses it.
const systemProgram = '1'.repeat(32);

test('refuses the all-zero Solana public key as payer, payee or arbiter', () => {
  for (const role of ['payer', 'payee', 'arbiter']) {
    const input = fixture();
    assert.throws(
      () => planCommission({ ...input, commercial: { ...input.commercial, [role]: systemProgram } }),
      /three distinct Solana public keys/,
      role,
    );
  }
});

test('still plans the fixture wallets, so only the all-zero key is newly refused', () => {
  const input = fixture();
  const plan = planCommission(input);
  assert.equal(plan.state, 'local_preview');
  for (const role of ['payer', 'payee', 'arbiter']) {
    assert.equal(plan.request.body[role], input.commercial[role]);
  }
});
