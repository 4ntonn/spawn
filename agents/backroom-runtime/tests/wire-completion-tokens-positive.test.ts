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

const response = (content: string | null, completionTokens: number) => JSON.stringify({
  id: 'gen_1', model: MODEL_ID,
  choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 100, completion_tokens: completionTokens, total_tokens: 100 + completionTokens },
});

test('assistantFromResponse rejects zero completion tokens for delivered content', () => {
  assert.throws(() => assistantFromResponse(response('hi', 0), model, 200), /NATIVE_USAGE_REQUIRED/);
});

test('assistantFromResponse accepts positive completion tokens and an empty completion at zero', () => {
  assert.equal(assistantFromResponse(response('hi', 1), model, 200).usage.output, 1);
  assert.equal(assistantFromResponse(response(null, 0), model, 200).usage.output, 0);
});
