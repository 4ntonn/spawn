import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeContext, type Api, type Model, type SimpleStreamOptions, type TranscriptContext } from '@earendil-works/pi-ai';
import {
  MODEL_ID, PROVIDER_ID, RUNTIME_VERSION, TOOL_VERSION, WIRE_PROTOCOL,
  sha256, type NativeWorkBinding,
} from '../src/contracts.ts';
import { assistantFromResponse, prepareModelRequest } from '../src/wire.ts';

const model = {
  id: MODEL_ID,
  name: MODEL_ID,
  api: WIRE_PROTOCOL,
  provider: PROVIDER_ID,
  baseUrl: 'https://native.invalid',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 16_384,
  maxTokens: 2048,
} as unknown as Model<Api>;

async function makeBinding(): Promise<{ binding: NativeWorkBinding; hash: string }> {
  const digest = await sha256('wire-guard-fixture');
  const binding: NativeWorkBinding = {
    version: 'spawn.native-runtime-binding.v1',
    binding_ref: 'binding_wire_guard',
    tenant_id: 'tenant_1',
    room_id: 'room_1',
    work_id: 'work_1',
    command_id: 'command_1',
    actor_id: 'actor_1',
    authority_ref: 'authority_1',
    accepted_plan_hash: digest,
    accepted_quote_hash: digest,
    budget_root_id: 'budget_1',
    runtime_version: RUNTIME_VERSION,
    tool_version: TOOL_VERSION,
    transport: 'synthetic',
    gateway_protocol: WIRE_PROTOCOL,
    model_id: MODEL_ID,
    max_output_tokens: 512,
    deadline_ms: Date.now() + 60_000,
    message: 'Run bounded check.',
  };
  return { binding, hash: digest };
}

function baseContext(): TranscriptContext {
  return normalizeContext({
    systemPrompt: 'System instructions.',
    messages: [{ role: 'user', content: 'Hello', timestamp: 0 }],
  });
}

test('prepareModelRequest rejects falsy, non-object, and extended provider overrides while allowing undefined', async () => {
  const { binding, hash } = await makeBinding();
  const context = baseContext();

  const valid = await prepareModelRequest(binding, hash, 'root', model, context, {
    apiKey: undefined,
    deferred: undefined,
    maxTokens: 256,
    temperature: 0,
  });
  assert.equal(valid.call_site, 'root/agent');

  const rejectedOptions: unknown[] = [
    null,
    [],
    { apiKey: '' },
    { deferred: false },
    { reasoning: '' },
    { headers: null },
    { fetch: null },
    { env: null },
    { onPayload: null },
    { onResponse: null },
    { samplingParams: null },
    { onProviderStreamEvent: () => {} },
    { metadata: { trace: '1' } },
    { thinkingBudgets: { high: 1024 } },
  ];
  for (const options of rejectedOptions) {
    await assert.rejects(
      prepareModelRequest(binding, hash, 'root', model, context, options as SimpleStreamOptions),
      /NATIVE_PROVIDER_OVERRIDE_NOT_QUALIFIED/,
    );
  }
});

test('prepareModelRequest validates toolResult toolCallId and tool declarations', async () => {
  const { binding, hash } = await makeBinding();

  for (const badToolCallId of ['', ' ', 'bad id', '../call', undefined, 42]) {
    const context = {
      messages: [
        { role: 'user', content: 'Hi', timestamp: 0 },
        { role: 'toolResult', toolCallId: badToolCallId, toolName: 'native_read_v1', content: 'ok', isError: false, timestamp: 0 },
      ],
    } as unknown as TranscriptContext;
    await assert.rejects(
      prepareModelRequest(binding, hash, 'root', model, context),
      /NATIVE_TOOL_CALL_ID_INVALID/,
    );
  }

  const badToolNames = ['', '1invalid', 'bad-name', 'a'.repeat(65)];
  for (const badName of badToolNames) {
    const context = normalizeContext({
      tools: [{ name: badName, description: 'desc', parameters: { type: 'object' } as never }],
      messages: [{ role: 'user', content: 'Hi', timestamp: 0 }],
    });
    await assert.rejects(
      prepareModelRequest(binding, hash, 'root', model, context),
      /NATIVE_TOOL_NAME_INVALID/,
    );
  }

  const nullToolContext = {
    messages: [
      { role: 'system', content: 'System instructions.', toolsAdded: [null], timestamp: 0 },
      { role: 'user', content: 'Hi', timestamp: 0 },
    ],
  } as unknown as TranscriptContext;
  await assert.rejects(
    prepareModelRequest(binding, hash, 'root', model, nullToolContext),
    /NATIVE_TOOL_PARAMETERS_INVALID/,
  );

  for (const badParams of [null, [], 'schema', 123]) {
    const context = normalizeContext({
      tools: [{ name: 'native_read_v1', description: 'desc', parameters: badParams as never }],
      messages: [{ role: 'user', content: 'Hi', timestamp: 0 }],
    });
    await assert.rejects(
      prepareModelRequest(binding, hash, 'root', model, context),
      /NATIVE_TOOL_PARAMETERS_INVALID/,
    );
  }

  const nonStringDescription = normalizeContext({
    tools: [{ name: 'native_read_v1', description: 123 as never, parameters: { type: 'object' } as never }],
    messages: [{ role: 'user', content: 'Hi', timestamp: 0 }],
  });
  await assert.rejects(
    prepareModelRequest(binding, hash, 'root', model, nonStringDescription),
    /NATIVE_TOOL_PARAMETERS_INVALID/,
  );
});

test('assistantFromResponse rejects non-string rawText, non-integer httpStatus, empty id, and sanitizes 400 responseId', () => {
  const validBody = JSON.stringify({
    id: 'provider_1',
    model: MODEL_ID,
    choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 2 },
  });

  assert.throws(() => assistantFromResponse(123 as unknown as string, model, 200), /NATIVE_RESPONSE_INVALID/);
  assert.throws(
    () => assistantFromResponse({ toString() { throw new Error('hostile'); } } as unknown as string, model, 200),
    /NATIVE_RESPONSE_INVALID/,
  );
  assert.throws(() => assistantFromResponse(validBody, model, 200.5), /NATIVE_PROVIDER_REJECTED/);

  const emptyIdBody = JSON.stringify({
    id: '',
    model: MODEL_ID,
    choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 2 },
  });
  assert.throws(() => assistantFromResponse(emptyIdBody, model, 200), /NATIVE_RESPONSE_INVALID/);

  const overflowWithBadId = JSON.stringify({
    id: 12345,
    error: { code: 'context_length_exceeded' },
  });
  const overflowMsg = assistantFromResponse(overflowWithBadId, model, 400);
  assert.equal(overflowMsg.stopReason, 'error');
  assert.equal(overflowMsg.responseId, undefined);

  const overflowWithValidId = JSON.stringify({
    id: 'provider_overflow_1',
    error: { code: 'context_length_exceeded' },
  });
  const overflowValidMsg = assistantFromResponse(overflowWithValidId, model, 400);
  assert.equal(overflowValidMsg.responseId, 'provider_overflow_1');
});
