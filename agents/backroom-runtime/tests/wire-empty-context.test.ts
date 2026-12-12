import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeContext, type Api, type Model } from '@earendil-works/pi-ai';
import {
  MODEL_ID, PROVIDER_ID, RUNTIME_VERSION, TOOL_VERSION, WIRE_PROTOCOL, sha256,
  type NativeWorkBinding,
} from '../src/contracts.ts';
import { prepareModelRequest } from '../src/wire.ts';

const model = {
  id: MODEL_ID, name: MODEL_ID, api: WIRE_PROTOCOL, provider: PROVIDER_ID,
  baseUrl: 'https://native.invalid', reasoning: false, input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 16_384, maxTokens: 2048,
} as unknown as Model<Api>;

async function binding(): Promise<NativeWorkBinding> {
  const digest = await sha256('wire-empty-context');
  return {
    version: 'spawn.native-runtime-binding.v1', binding_ref: 'binding_empty',
    tenant_id: 'tenant_1', room_id: 'room_1', work_id: 'work_1', command_id: 'command_1',
    actor_id: 'actor_1', authority_ref: 'authority_1', accepted_plan_hash: digest,
    accepted_quote_hash: digest, budget_root_id: 'budget_1', runtime_version: RUNTIME_VERSION,
    tool_version: TOOL_VERSION, transport: 'synthetic', gateway_protocol: WIRE_PROTOCOL,
    model_id: MODEL_ID, max_output_tokens: 512, deadline_ms: Date.now() + 60_000,
    message: 'Run bounded check.',
  };
}

// Every funded call carries the dispatched work command as a user turn (the
// summary/compaction calls likewise prompt with user text). A context with
// no non-system message builds a wire request with nothing for the model to
// answer, yet it was prepared and could be dispatched against the binding.
test('prepareModelRequest refuses a context with no non-system message', async () => {
  const b = await binding();
  const hash = await sha256('hash');
  for (const context of [
    normalizeContext({ systemPrompt: 'System instructions.', messages: [] }),
    normalizeContext({ messages: [] }),
    normalizeContext({
      systemPrompt: 'System instructions.',
      messages: [{ role: 'assistant', content: [], timestamp: 0 } as never],
    }),
  ]) {
    await assert.rejects(
      prepareModelRequest(b, hash, 'root', model, context, {}),
      /NATIVE_MESSAGE_ROLE_NOT_QUALIFIED/,
    );
  }
});

test('prepareModelRequest still prepares an ordinary user turn', async () => {
  const b = await binding();
  const context = normalizeContext({
    systemPrompt: 'System instructions.',
    messages: [{ role: 'user', content: 'Run bounded check.', timestamp: 0 }],
  });
  const request = await prepareModelRequest(b, await sha256('hash'), 'root', model, context, {});
  assert.deepEqual(JSON.parse(request.wire_text).messages.at(-1),
    { role: 'user', content: 'Run bounded check.' });
});
