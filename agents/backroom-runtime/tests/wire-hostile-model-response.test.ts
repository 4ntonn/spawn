import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeContext, type Api, type Model, type TranscriptContext } from '@earendil-works/pi-ai';
import {
  MODEL_ID,
  PROVIDER_ID,
  RUNTIME_VERSION,
  TOOL_VERSION,
  WIRE_PROTOCOL,
  sha256,
  type NativeWorkBinding,
} from '../src/contracts.ts';
import { assistantFromResponse, prepareModelRequest } from '../src/wire.ts';

function baseModelObject(): Record<string, unknown> {
  return {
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
  };
}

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

function successfulBody(): string {
  return JSON.stringify({
    id: 'provider_1',
    model: MODEL_ID,
    choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 2 },
  });
}

function contextLengthBody(): string {
  return JSON.stringify({
    id: 'provider_overflow_1',
    error: { code: 'context_length_exceeded' },
  });
}

test('assistantFromResponse rejects a revoked proxy model as NATIVE_RESPONSE_INVALID', () => {
  const { proxy: revokedModel, revoke } = Proxy.revocable({}, {});
  revoke();
  assert.throws(
    () => assistantFromResponse(successfulBody(), revokedModel as unknown as Model<Api>),
    /NATIVE_RESPONSE_INVALID/,
  );
});

test('assistantFromResponse rejects a model id getter that throws on the second read', () => {
  let reads = 0;
  const model = Object.defineProperty(baseModelObject(), 'id', {
    enumerable: true,
    get() {
      reads += 1;
      if (reads >= 2) throw new Error('boom');
      return MODEL_ID;
    },
  }) as unknown as Model<Api>;
  assert.equal(model.id, MODEL_ID);
  assert.throws(() => assistantFromResponse(successfulBody(), model), /NATIVE_RESPONSE_INVALID/);
});

test('assistantFromResponse reads model.id once so an unstable getter cannot change the response model', () => {
  let reads = 0;
  const model = Object.defineProperty(baseModelObject(), 'id', {
    enumerable: true,
    get() {
      reads += 1;
      return reads === 1 ? MODEL_ID : 'attacker-swapped-model';
    },
  }) as unknown as Model<Api>;
  const message = assistantFromResponse(successfulBody(), model);
  assert.equal(message.model, MODEL_ID);
  assert.equal(reads, 1);
});

test('assistantFromResponse rejects a throwing contextWindow getter on a 400 context length response', () => {
  const model = Object.defineProperty(baseModelObject(), 'contextWindow', {
    enumerable: true,
    get() {
      throw new Error('boom contextWindow');
    },
  }) as unknown as Model<Api>;
  assert.throws(() => assistantFromResponse(contextLengthBody(), model, 400), /NATIVE_RESPONSE_INVALID/);
});

test('prepareModelRequest then assistantFromResponse keeps the qualified model id after the id getter changes', async () => {
  const { binding, hash } = await makeBinding();
  const context = baseContext();
  let reads = 0;
  const model = Object.defineProperty(baseModelObject(), 'id', {
    enumerable: true,
    get() {
      reads += 1;
      return reads <= 2 ? MODEL_ID : 'attacker-swapped-model';
    },
  }) as unknown as Model<Api>;
  const request = await prepareModelRequest(binding, hash, 'root', model, context);
  assert.equal(request.call_site, 'root/agent');
  const message = assistantFromResponse(successfulBody(), model);
  assert.equal(message.model, MODEL_ID);
  assert.equal(reads, 2);
});
