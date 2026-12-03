import assert from 'node:assert/strict';
import test from 'node:test';
import { isContextOverflow, normalizeContext } from '@earendil-works/pi-ai';
import { MODEL_ID, WIRE_PROTOCOL, bindingIdentity, sha256, type NativeAuthority } from '../src/contracts.ts';
import { nativeExecutionInstrumentation } from '../src/execution-context.ts';
import { nativeFundedProvider } from '../src/provider.ts';
import { fixtureBinding } from './native-fixture.ts';

const PROVIDER_REQUEST_ID = 'gen_provider_1';

// The authority records the provider's reply as is: an HTTP status, the raw body
// and the provider request ID it saw on the response.
async function replyFor(name: string, httpStatus: number, responseText: string) {
  const binding = await fixtureBinding(name);
  const identity = await bindingIdentity(binding);
  const authority = {
    resolveConversation: async () => binding,
    executeModel: async (request: { request_key: string; wire_sha256: string }) => ({
      protocol: WIRE_PROTOCOL, request_key: request.request_key, wire_sha256: request.wire_sha256,
      operation_id: 'op_1', operation_ordinal: 0, hold_ref: 'hold_1', state: 'recorded', provenance: 'synthetic',
      http_status: httpStatus, response_text: responseText, response_sha256: await sha256(responseText),
      provider_request_id: PROVIDER_REQUEST_ID, receipt_ref: 'receipt_1', cost_micro_usd: '0', accounting: 'settled',
    }),
  } as unknown as NativeAuthority;
  const provider = nativeFundedProvider(() => authority);
  const model = provider.getModels().find(item => item.id === MODEL_ID)!;
  const context = normalizeContext({ systemPrompt: 'Sealed task',
    messages: [{ role: 'user', content: 'same text', timestamp: 100 }] });
  const reply = await nativeExecutionInstrumentation().interceptor(
    { type: 'model', turnId: 'overflow-turn' } as never, { instanceId: identity.conversation_id } as never,
    async () => provider.streamSimple(model, context, {}).result());
  return { reply, model };
}

test('an OpenAI-shape context_length_exceeded body without a top-level id reaches Flue overflow recovery', async () => {
  // OpenAI-compatible error bodies carry no top-level "id".
  const body = JSON.stringify({ error: {
    message: "This model's maximum context length is 16384 tokens. However, your messages resulted in 20000 tokens.",
    type: 'invalid_request_error', param: 'messages', code: 'context_length_exceeded',
  } });
  const { reply, model } = await replyFor('overflow_without_id', 400, body);
  assert.equal(reply.stopReason, 'error');
  assert.match(reply.errorMessage ?? '', /^NATIVE_CONTEXT_LENGTH_EXCEEDED: /);
  assert.ok(isContextOverflow(reply, model.contextWindow));
});

test('an overflow body that names a different response id is still refused', async () => {
  const body = JSON.stringify({ id: 'gen_someone_else', error: { code: 'context_length_exceeded', message: 'overflow' } });
  const { reply } = await replyFor('overflow_foreign_id', 400, body);
  assert.equal(reply.stopReason, 'error');
  assert.equal(reply.errorMessage, 'NATIVE_PROVIDER_RECEIPT_MISMATCH');
});

test('a successful completion must still match the recorded provider request id', async () => {
  const completion = (id: string) => JSON.stringify({ id, model: MODEL_ID,
    choices: [{ index: 0, message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 3, completion_tokens: 1 } });
  const matched = await replyFor('success_matched', 200, completion(PROVIDER_REQUEST_ID));
  assert.equal(matched.reply.stopReason, 'stop');
  assert.equal(matched.reply.responseId, PROVIDER_REQUEST_ID);
  const foreign = await replyFor('success_foreign_id', 200, completion('gen_someone_else'));
  assert.equal(foreign.reply.stopReason, 'error');
  assert.equal(foreign.reply.errorMessage, 'NATIVE_PROVIDER_RECEIPT_MISMATCH');
});
