import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { fixture } from './demo.mjs';
import { planCommission } from './plan.mjs';

test('emits a reproducible, unsigned Bull request for the separate 25 USDC delivery fee', () => {
  const input = fixture();
  const plan = planCommission(input);
  assert.deepEqual(plan, planCommission(fixture()));
  assert.equal(plan.state, 'local_preview');
  assert.equal(plan.request.method, 'POST');
  assert.equal(plan.request.url, 'https://www.bull.family/api/v1/templates');
  assert.equal(input.order.payer, 'recipient');
  assert.equal(input.order.settlement_rule, 'verified_usage');
  assert.equal(input.order.limits.max_micro_usd, '400000');
  assert.deepEqual(plan.request.body, {
    chain: 'solana', template: 'arbiter_escrow', asset: 'usdc',
    ...input.commercial,
    terms: 'SPAWN commission sha256:faf3bab9b99ded2e1cb47c3dffb9e9f4bc0a8f0b6ca7d176f2988e876c5f4756',
  });
  const expected = '0x' + createHash('sha256').update(plan.request.body.terms, 'utf8').digest('hex');
  assert.equal(plan.expectedSolanaTermsHash, expected);
});

test('binds the accepted scope and every commercial parameter without disclosing the brief', () => {
  const baseline = planCommission(fixture()).request.body.terms;
  const changes = [
    input => { input.order.order_id += '.v2'; },
    input => { input.order.brief += ' Use plain language.'; },
    input => { input.order.deliverables[0].name = 'new-brief'; },
    input => { input.order.acceptance_tests[0] += ' Use plain language.'; },
    input => { input.order.limits.max_micro_usd = '399999'; },
    input => { input.order.deadline_at += 60_000; },
    input => { input.commercial.amount = '7.25'; },
    input => { input.commercial.expiryHours += 1; },
    input => { [input.commercial.payer, input.commercial.payee] = [input.commercial.payee, input.commercial.payer]; },
    input => { [input.commercial.payee, input.commercial.arbiter] = [input.commercial.arbiter, input.commercial.payee]; },
  ];
  for (const change of changes) {
    const input = fixture();
    change(input);
    const { request } = planCommission(input);
    assert.notEqual(request.body.terms, baseline);
    assert.equal(request.body.amount, input.commercial.amount);
    assert.doesNotMatch(JSON.stringify(request), /fixture\.|Markdown|Intake|Review|OpenRouter/i);
  }
});

test('uses the actual SPAWN contract for stale cards, budget, payer and expired orders', () => {
  const cases = [
    [input => { input.card.version++; }, /SERVICE_CARD_STALE/],
    [input => { input.order.limits.max_micro_usd = '500001'; }, /BUDGET_EXCEEDED/],
    [input => { input.order.payer = 'requester'; }, /COMMISSION_CONTRACT_INVALID/],
    [input => { input.order.deadline_at = input.now; }, /ORDER_EXPIRED/],
    [input => { input.order.independent_review_required = false; }, /independent SPAWN review/],
    [input => { input.order.partial_delivery_allowed = true; }, /complete delivery/],
  ];
  for (const [change, error] of cases) {
    const input = fixture();
    change(input);
    assert.throws(() => planCommission(input), error);
  }
});

test('rejects ambiguous commercial input, malformed parties and insufficient review time', () => {
  const input = fixture();
  const reject = overrides => assert.throws(() =>
    planCommission({ ...input, commercial: { ...input.commercial, ...overrides } }));
  for (const amount of [0, '0', '0.000000', '1e2', '0.0000001', '18446744073709.551616']) reject({ amount });
  for (const pubkey of ['wallet', '1'.repeat(33), 'Z'.repeat(44)]) reject({ arbiter: pubkey });
  reject({ arbiter: input.commercial.payer });
  reject({ payee: input.commercial.payer });
  reject({ expiryHours: 24 });
  reject({ expiryHours: 23.5 });
  reject({ expiryHours: 8761 });
  reject({ chain: 'base' });
  reject({ ref: 'unclaimed-code' });
  const amount = '0.000001';
  assert.equal(planCommission({ ...input, commercial: { ...input.commercial, amount } }).request.body.amount, amount);
});

test('binds optional explicit partner attribution and omits it by default', () => {
  const input = fixture();
  const baseline = planCommission(input);
  assert.equal(Object.hasOwn(baseline.request.body, 'ref'), false);
  const ref = '0x' + 'a'.repeat(40);
  const attributed = planCommission({ ...input, commercial: { ...input.commercial, ref } });
  assert.equal(attributed.request.body.ref, ref);
  assert.notEqual(attributed.request.body.terms, baseline.request.body.terms);
  assert.equal(attributed.orderHash, baseline.orderHash);
  assert.throws(() => planCommission({ ...input, commercial: { ...input.commercial, ref: '0x' + '0'.repeat(40) } }));
});

test('one escrow amount and ref spelling mints one commitment', () => {
  const input = fixture();
  const plain = planCommission({ ...input, commercial: { ...input.commercial, amount: '25.5', ref: '0x' + 'ab'.repeat(20) } });
  const respelled = planCommission({ ...input, commercial: { ...input.commercial, amount: '25.500000', ref: '0x' + 'aB'.repeat(20) } });
  assert.deepEqual(respelled, plain);
  assert.equal(plain.request.body.amount, '25.5');
  assert.equal(plain.request.body.ref, '0x' + 'ab'.repeat(20));
});
