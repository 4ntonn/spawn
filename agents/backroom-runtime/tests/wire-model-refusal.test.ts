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

const response = (message: Record<string, unknown>) => JSON.stringify({
  id: 'gen_1', model: MODEL_ID,
  choices: [{ message: { role: 'assistant', ...message }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
});

test('assistantFromResponse keeps a model refusal as the assistant text', () => {
  const message = assistantFromResponse(
    response({ content: null, refusal: 'I cannot help with that.' }), model, 200);
  assert.equal(message.stopReason, 'stop');
  assert.deepEqual(message.content, [{ type: 'text', text: 'I cannot help with that.' }]);
});

test('assistantFromResponse keeps content and refusal, and a null refusal changes nothing', () => {
  const both = assistantFromResponse(
    response({ content: 'Here is part of it.', refusal: 'The rest I cannot do.' }), model, 200);
  assert.deepEqual(both.content, [{ type: 'text', text: 'Here is part of it.\nThe rest I cannot do.' }]);
  const plain = assistantFromResponse(response({ content: 'hi', refusal: null }), model, 200);
  assert.deepEqual(plain.content, [{ type: 'text', text: 'hi' }]);
});

test('assistantFromResponse rejects a refusal that is not text', () => {
  assert.throws(
    () => assistantFromResponse(response({ content: null, refusal: 42 }), model, 200),
    /NATIVE_RESPONSE_INVALID/,
  );
});
