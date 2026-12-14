import assert from 'node:assert/strict';
import test from 'node:test';
import * as v from 'valibot';
import {
  monidPriceInterpretationSchema,
  monidRunResultSchema,
} from '../src/monid-http-adapter.ts';

test('monid adapter short text must contain visible text', () => {
  const blank = '\u200b\u2800\u115f';
  const completed = {
    kind: 'completed',
    status: 'COMPLETED',
    stoppable: false,
    rawRun: {},
  };
  assert.equal(
    v.safeParse(monidRunResultSchema, { ...completed, runId: 'run-1' })
      .success,
    true,
  );
  assert.equal(
    v.safeParse(monidRunResultSchema, { ...completed, runId: blank })
      .success,
    false,
  );
  const price = {
    pricing: 'fixed',
    amountMinor: '100',
    currency: 'USD',
    pricingType: 'PER_CALL',
    rawPrice: {},
  };
  assert.equal(
    v.safeParse(monidPriceInterpretationSchema, { ...price, unit: 'call' })
      .success,
    true,
  );
  assert.equal(
    v.safeParse(monidPriceInterpretationSchema, { ...price, unit: blank })
      .success,
    false,
  );
});
