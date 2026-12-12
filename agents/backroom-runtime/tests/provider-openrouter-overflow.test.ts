import assert from 'node:assert/strict';
import test from 'node:test';
import { isContextOverflow, normalizeContext } from '@earendil-works/pi-ai';
import { MODEL_ID, WIRE_PROTOCOL, bindingIdentity, sha256, type NativeAuthority } from '../src/contracts.ts';
import { nativeExecutionInstrumentation } from '../src/execution-context.ts';
import { nativeFundedProvider } from '../src/provider.ts';
import { fixtureBinding } from './native-fixture.ts';

const PROVIDER_REQUEST_ID = 'gen_provider_1';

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

// OpenRouter's documented error body: `error.code` is the numeric HTTP status and
// the typed reason is `error.metadata.error_type`.
const openRouterError = (code: number, errorType: string) => JSON.stringify({ error: {
  code, message: "This endpoint's maximum context length is 16384 tokens. However, you requested about 20000 tokens.",
  metadata: { error_type: errorType },
} });

test('an OpenRouter-shape context_length_exceeded body reaches Flue overflow recovery', async () => {
  const { reply, model } = await replyFor('openrouter_overflow', 400, openRouterError(400, 'context_length_exceeded'));
  assert.equal(reply.stopReason, 'error');
  assert.equal(reply.errorMessage, 'NATIVE_CONTEXT_LENGTH_EXCEEDED: maximum context length is 16384 tokens');
  assert.ok(isContextOverflow(reply, model.contextWindow));
});

test('other OpenRouter 400 errors and a mismatched status are still provider refusals', async () => {
  for (const [status, body] of [
    [400, openRouterError(400, 'invalid_request')],
    [400, openRouterError(400, 'max_tokens_exceeded')],
    [400, openRouterError(429, 'context_length_exceeded')],
    [429, openRouterError(400, 'context_length_exceeded')],
    [400, JSON.stringify({ error: { code: 400, message: 'overflow' } })],
  ] as const) {
    const { reply } = await replyFor('openrouter_refused', status, body);
    assert.equal(reply.stopReason, 'error');
    assert.equal(reply.errorMessage, 'NATIVE_PROVIDER_REJECTED', body);
  }
});

test('an OpenRouter-shape overflow that names a different response id is still refused', async () => {
  const body = JSON.stringify({ id: 'gen_someone_else', ...JSON.parse(openRouterError(400, 'context_length_exceeded')) });
  const { reply } = await replyFor('openrouter_overflow_foreign_id', 400, body);
  assert.equal(reply.errorMessage, 'NATIVE_PROVIDER_RECEIPT_MISMATCH');
});
