import assert from 'node:assert/strict';
import test from 'node:test';
import type { Api, Model } from '@earendil-works/pi-ai';
import { MODEL_ID, PROVIDER_ID, WIRE_PROTOCOL } from '../src/contracts.ts';
import { assistantFromResponse } from '../src/wire.ts';

const model = {
  id: MODEL_ID, name: MODEL_ID, api: WIRE_PROTOCOL, provider: PROVIDER_ID,
  baseUrl: 'https://native.invalid', reasoning: false, input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 16_384, maxTokens: 2048,
} as unknown as Model<Api>;

const response = (usage: Record<string, unknown>) => JSON.stringify({
  id: 'gen_1', model: MODEL_ID,
  choices: [{ message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
  usage,
});

test('assistantFromResponse refuses a prompt larger than the model context window', () => {
  assert.throws(
    () => assistantFromResponse(response({ prompt_tokens: 16_385, completion_tokens: 5, total_tokens: 16_390 }), model, 200),
    /NATIVE_USAGE_REQUIRED/,
  );
  assert.throws(
    () => assistantFromResponse(response({ prompt_tokens: 1_000_000, completion_tokens: 5, total_tokens: 1_000_005 }), model, 200),
    /NATIVE_USAGE_REQUIRED/,
  );
  const exact = assistantFromResponse(
    response({ prompt_tokens: 16_384, completion_tokens: 5, total_tokens: 16_389 }), model, 200);
  assert.equal(exact.usage.input, 16_384);
});

test('assistantFromResponse rejects a usage total that disagrees with prompt + completion', () => {
  assert.throws(
    () => assistantFromResponse(response({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 999 }), model, 200),
    /NATIVE_USAGE_REQUIRED/,
  );
  assert.throws(
    () => assistantFromResponse(response({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 14 }), model, 200),
    /NATIVE_USAGE_REQUIRED/,
  );
});

test('assistantFromResponse rejects a non-integer or negative usage total', () => {
  for (const total_tokens of [15.5, -15, '15', null]) {
    assert.throws(
      () => assistantFromResponse(response({ prompt_tokens: 10, completion_tokens: 5, total_tokens }), model, 200),
      /NATIVE_USAGE_REQUIRED/,
    );
  }
});

test('assistantFromResponse accepts an agreeing or absent usage total', () => {
  const agreeing = assistantFromResponse(
    response({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }), model, 200);
  assert.equal(agreeing.usage.totalTokens, 15);
  const absent = assistantFromResponse(
    response({ prompt_tokens: 10, completion_tokens: 5 }), model, 200);
  assert.equal(absent.usage.totalTokens, 15);
});
