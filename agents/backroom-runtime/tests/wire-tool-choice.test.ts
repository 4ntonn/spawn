import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeContext, type Api, type Model, type SimpleStreamOptions } from '@earendil-works/pi-ai';
import {
  MODEL_ID, PROVIDER_ID, RUNTIME_VERSION, TOOL_VERSION, WIRE_PROTOCOL,
  sha256, type NativeWorkBinding,
} from '../src/contracts.ts';
import { prepareModelRequest } from '../src/wire.ts';

const model = {
  id: MODEL_ID, name: MODEL_ID, api: WIRE_PROTOCOL, provider: PROVIDER_ID,
  baseUrl: 'https://native.invalid', reasoning: false, input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 16_384, maxTokens: 2048,
} as unknown as Model<Api>;

async function fixture() {
  const digest = await sha256('wire-tool-choice-fixture');
  const binding: NativeWorkBinding = {
    version: 'spawn.native-runtime-binding.v1', binding_ref: 'binding_tool_choice',
    tenant_id: 'tenant_1', room_id: 'room_1', work_id: 'work_1', command_id: 'command_1',
    actor_id: 'actor_1', authority_ref: 'authority_1', accepted_plan_hash: digest,
    accepted_quote_hash: digest, budget_root_id: 'budget_1', runtime_version: RUNTIME_VERSION,
    tool_version: TOOL_VERSION, transport: 'synthetic', gateway_protocol: WIRE_PROTOCOL,
    model_id: MODEL_ID, max_output_tokens: 512, deadline_ms: Date.now() + 60_000,
    message: 'Run bounded check.',
  };
  const context = normalizeContext({
    systemPrompt: 'System instructions.',
    tools: [{ name: 'native_read_v1', description: 'desc', parameters: { type: 'object' } as never }],
    messages: [{ role: 'user', content: 'Hello', timestamp: 0 }],
  });
  return { binding, hash: digest, context };
}

test('prepareModelRequest maps the provider-neutral tool choices auto and none onto the wire', async () => {
  const { binding, hash, context } = await fixture();
  for (const toolChoice of ['auto', 'none'] as const) {
    const request = await prepareModelRequest(binding, hash, 'root', model, context, { toolChoice });
    assert.equal(JSON.parse(request.wire_text).tool_choice, toolChoice);
  }
  const omitted = await prepareModelRequest(binding, hash, 'root', model, context, { toolChoice: undefined });
  assert.equal('tool_choice' in JSON.parse(omitted.wire_text), false);
});

test('prepareModelRequest rejects a tool choice outside the provider-neutral set before the wire is built', async () => {
  const { binding, hash, context } = await fixture();
  const rejected: unknown[] = [
    'required',
    'any',
    'AUTO',
    '',
    null,
    false,
    0,
    [],
    { type: 'function', function: { name: 'native_read_v1' } },
    { type: 'function', function: { name: 'not_declared' } },
  ];
  for (const toolChoice of rejected) {
    await assert.rejects(
      prepareModelRequest(binding, hash, 'root', model, context, { toolChoice } as unknown as SimpleStreamOptions),
      /^Error: NATIVE_TOOL_CHOICE_INVALID$/,
      `toolChoice ${JSON.stringify(toolChoice)} must be refused`,
    );
  }
});
