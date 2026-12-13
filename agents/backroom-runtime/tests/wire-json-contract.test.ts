import assert from 'node:assert/strict';
import test from 'node:test';
import { assistantFromResponse } from '../src/wire.ts';

const model = { id: 'native_model', contextWindow: 4096 } as never;

test('malformed provider JSON fails with the native response contract', () => {
  assert.throws(() => assistantFromResponse('{not json', model), /NATIVE_RESPONSE_INVALID/);
});

test('non-object provider choice entries fail with the native response contract', () => {
  for (const choice of [null, 'bad', []]) {
    const response = JSON.stringify({
      id: 'provider_original', model: 'native_model',
      choices: [choice],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    });
    assert.throws(() => assistantFromResponse(response, model), /NATIVE_RESPONSE_INVALID/);
  }
});

test('malformed tool-call arguments fail with the tool argument contract', () => {
  const response = JSON.stringify({
    id: 'provider_original', model: 'native_model',
    choices: [{ message: {
      role: 'assistant', content: null,
      tool_calls: [{ id: 'call_1', type: 'function',
        function: { name: 'native_summarize_v1', arguments: '{oops' } }],
    }, finish_reason: 'tool_calls' }],
    usage: { prompt_tokens: 1, completion_tokens: 1 },
  });
  assert.throws(() => assistantFromResponse(response, model), /NATIVE_TOOL_ARGUMENTS_INVALID/);
});

test('provider token counts whose sum exceeds MAX_SAFE_INTEGER fail with the native usage contract', () => {
  const response = JSON.stringify({
    id: 'provider_original', model: 'native_model',
    choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: Number.MAX_SAFE_INTEGER, completion_tokens: 1 },
  });
  assert.throws(() => assistantFromResponse(response, model), /NATIVE_USAGE_REQUIRED/);
});

test('duplicate keys in a provider response fail with the native response contract', () => {
  // JSON.parse keeps only the last duplicate, so a body naming "model" (or a
  // nested usage count) twice would validate as the second value while a
  // reader that keeps the first sees a different response.
  const dupModel = '{"id":"provider_original","model":"other_model","model":"native_model",'
    + '"choices":[{"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}],'
    + '"usage":{"prompt_tokens":1,"completion_tokens":1}}';
  assert.throws(() => assistantFromResponse(dupModel, model), /NATIVE_RESPONSE_INVALID/);
  const dupUsage = '{"id":"provider_original","model":"native_model",'
    + '"choices":[{"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}],'
    + '"usage":{"prompt_tokens":1000,"prompt_tokens":1,"completion_tokens":1}}';
  assert.throws(() => assistantFromResponse(dupUsage, model), /NATIVE_RESPONSE_INVALID/);
});

test('duplicate keys in tool-call arguments fail with the tool argument contract', () => {
  const response = JSON.stringify({
    id: 'provider_original', model: 'native_model',
    choices: [{ message: {
      role: 'assistant', content: null,
      tool_calls: [{ id: 'call_1', type: 'function',
        function: { name: 'native_summarize_v1',
          arguments: '{"target":"safe","target":"victim"}' } }],
    }, finish_reason: 'tool_calls' }],
    usage: { prompt_tokens: 1, completion_tokens: 1 },
  });
  assert.throws(() => assistantFromResponse(response, model), /NATIVE_TOOL_ARGUMENTS_INVALID/);
});
