import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeContext, type Api, type Model, type TranscriptContext } from '@earendil-works/pi-ai';
import {
  MODEL_ID, PROVIDER_ID, RUNTIME_VERSION, SUMMARY_MODEL_ID, TOOL_VERSION, WIRE_PROTOCOL,
  sha256, type NativeWorkBinding,
} from '../src/contracts.ts';
import { prepareModelRequest } from '../src/wire.ts';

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

const model = baseModelObject() as unknown as Model<Api>;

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

function throwingModel(key: 'provider' | 'api' | 'id'): Model<Api> {
  return Object.defineProperty(baseModelObject(), key, {
    enumerable: true,
    get() {
      throw new Error('boom');
    },
  }) as unknown as Model<Api>;
}

test('prepareModelRequest rejects a revoked-proxy or throwing-getter model as NATIVE_MODEL_NOT_QUALIFIED', async () => {
  const { binding, hash } = await makeBinding();
  const context = baseContext();
  const { proxy: revokedModel, revoke } = Proxy.revocable({}, {});
  revoke();
  const badModels: unknown[] = [
    revokedModel,
    throwingModel('provider'),
    throwingModel('api'),
    throwingModel('id'),
  ];
  for (const badModel of badModels) {
    await assert.rejects(
      prepareModelRequest(binding, hash, 'root', badModel as Model<Api>, context),
      (error: unknown) => error instanceof Error && error.message === 'NATIVE_MODEL_NOT_QUALIFIED',
    );
  }
});

test('prepareModelRequest reads model.id once so an unstable getter cannot change the wire model', async () => {
  const { binding, hash } = await makeBinding();
  const context = baseContext();
  let reads = 0;
  const unstable = Object.defineProperty(baseModelObject(), 'id', {
    enumerable: true,
    get() {
      reads += 1;
      return reads === 1 ? MODEL_ID : 42;
    },
  }) as unknown as Model<Api>;
  const request = await prepareModelRequest(binding, hash, 'root', unstable, context);
  assert.equal(reads, 1);
  assert.equal((JSON.parse(request.wire_text) as { model: unknown }).model, MODEL_ID);
  assert.equal(request.call_site, 'root/agent');
});

test('prepareModelRequest still accepts the summary model and reports compaction', async () => {
  const { binding, hash } = await makeBinding();
  const context = baseContext();
  const summary = { ...baseModelObject(), id: SUMMARY_MODEL_ID, name: SUMMARY_MODEL_ID } as unknown as Model<Api>;
  const request = await prepareModelRequest(binding, hash, 'root', summary, context);
  assert.equal((JSON.parse(request.wire_text) as { model: unknown }).model, SUMMARY_MODEL_ID);
  assert.equal(request.call_site, 'root/compaction');
});
