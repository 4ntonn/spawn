import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { normalizeContext, type Model, type SimpleStreamOptions, type Tool, type TranscriptContext } from '@earendil-works/pi-ai';
import {
  NATIVE_RESEARCH_MODEL, NATIVE_RESEARCH_OWNER, NATIVE_RESEARCH_PROTOCOL,
  NATIVE_RESEARCH_NORMALIZATION, NATIVE_RESEARCH_PROVIDER,
  nativeResearchConversation, nativeResearchSystem,
  type NativeResearchBinding,
} from '../src/native-research-contract.ts';
import { canonicalJson, sha256 } from '../src/contracts.ts';
import { nativeExecutionInstrumentation } from '../src/execution-context.ts';
import { nativeResearchProvider } from '../src/research-provider.ts';
import { selectResearchOriginal } from '../src/research-wire.ts';
import type { NativeResearchAuthority } from '../src/native-research-contract.ts';

type ResearchModel = Model<typeof NATIVE_RESEARCH_PROTOCOL>;

const task = JSON.parse(readFileSync(new URL('./fixtures/flue-2.3.0-task.json', import.meta.url), 'utf8')) as Tool;

function baseModelObject(): Record<string, unknown> {
  return {
    id: NATIVE_RESEARCH_MODEL,
    name: NATIVE_RESEARCH_MODEL,
    api: NATIVE_RESEARCH_PROTOCOL,
    provider: NATIVE_RESEARCH_PROVIDER,
    baseUrl: 'https://invalid.local',
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 2048,
  };
}

async function makeBinding(): Promise<NativeResearchBinding> {
  const selector = { owner_id: 'native_owner', project_id: 'native_project', run_id: 'native_run' };
  const basis = {
    version: 'spawn.native-research-binding.v2' as const,
    selector,
    binding_ref: 'hostile_model_binding',
    owner_hash: await sha256('owner'),
    conversation_id: nativeResearchConversation(selector),
    delivery_key: 'hostile_model_delivery',
    protocol: NATIVE_RESEARCH_PROTOCOL,
    runtime_owner: NATIVE_RESEARCH_OWNER,
    normalization_version: NATIVE_RESEARCH_NORMALIZATION,
    transport: 'synthetic_native' as const,
    system_instructions: 'Use only supplied source.',
    message: 'Exact research prompt.',
    date_label: 'Thu, Jan 1, 1970',
    max_output_tokens: 2048,
    deadline_ms: Date.now() + 60_000,
  };
  return {
    ...basis,
    binding_hash: await sha256(canonicalJson(basis)),
    wire_sha256: await sha256('retained wire'),
  };
}

function makeContext(binding: NativeResearchBinding): TranscriptContext {
  return normalizeContext({
    systemPrompt: nativeResearchSystem(binding.system_instructions, 'Thu, Nov 12, 2026'),
    tools: [structuredClone(task)],
    messages: [{ role: 'user', content: binding.message, timestamp: 0 }],
  });
}

function revoked(): object {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

function throwingGetter<T extends object>(target: T, key: string): T {
  return Object.defineProperty(target, key, {
    enumerable: true,
    get() {
      throw new Error('boom');
    },
  });
}

test('selectResearchOriginal rejects a revoked-proxy or throwing-getter model as NATIVE_RESEARCH_MODEL_NOT_QUALIFIED', async () => {
  const binding = await makeBinding();
  const ctx = makeContext(binding);
  const badModels: unknown[] = [
    revoked(),
    throwingGetter(baseModelObject(), 'provider'),
    throwingGetter(baseModelObject(), 'id'),
    throwingGetter(baseModelObject(), 'api'),
  ];
  for (const badModel of badModels) {
    await assert.rejects(
      selectResearchOriginal(binding, 'root', badModel as ResearchModel, ctx),
      (error: unknown) => error instanceof Error && error.message === 'NATIVE_RESEARCH_MODEL_NOT_QUALIFIED',
    );
  }
});

test('selectResearchOriginal rejects revoked-proxy or throwing-getter options as NATIVE_RESEARCH_OVERRIDE_NOT_QUALIFIED', async () => {
  const binding = await makeBinding();
  const ctx = makeContext(binding);
  const model = baseModelObject() as unknown as ResearchModel;
  const badOptions: unknown[] = [
    revoked(),
    throwingGetter({}, 'apiKey'),
    throwingGetter({}, 'transport'),
    throwingGetter({}, 'maxTokens'),
  ];
  for (const badOption of badOptions) {
    await assert.rejects(
      selectResearchOriginal(binding, 'root', model, ctx, badOption as SimpleStreamOptions),
      (error: unknown) => error instanceof Error && error.message === 'NATIVE_RESEARCH_OVERRIDE_NOT_QUALIFIED',
    );
  }
});

test('selectResearchOriginal rejects a revoked-proxy context as NATIVE_RESEARCH_SINGLE_CALL_REQUIRED', async () => {
  const binding = await makeBinding();
  const model = baseModelObject() as unknown as ResearchModel;
  await assert.rejects(
    selectResearchOriginal(binding, 'root', model, revoked() as Parameters<typeof selectResearchOriginal>[3]),
    (error: unknown) => error instanceof Error && error.message === 'NATIVE_RESEARCH_SINGLE_CALL_REQUIRED',
  );
});

test('selectResearchOriginal still selects the original for the qualified model and options', async () => {
  const binding = await makeBinding();
  const ctx = makeContext(binding);
  const model = baseModelObject() as unknown as ResearchModel;
  assert.ok(await selectResearchOriginal(binding, 'root', model, ctx));
  assert.ok(await selectResearchOriginal(binding, 'root', model, ctx, { transport: 'auto', maxTokens: 2048 }));
  await assert.rejects(
    selectResearchOriginal(binding, 'other', model, ctx),
    /NATIVE_RESEARCH_MODEL_NOT_QUALIFIED/,
  );
});

test('nativeResearchProvider reports a throwing-getter model as NATIVE_RESEARCH_MODEL_NOT_QUALIFIED without executing it', async () => {
  const binding = await makeBinding();
  let executeCalls = 0;
  const native = {
    resolveConversation: async () => binding,
    executeModel: async () => {
      executeCalls += 1;
      return {};
    },
  } as unknown as NativeResearchAuthority;
  const provider = nativeResearchProvider(() => native);
  const hostile = throwingGetter({ ...provider.getModels()[0] }, 'provider') as unknown as ResearchModel;
  const instrumentation = nativeExecutionInstrumentation();
  const reply = await instrumentation.interceptor!(
    { type: 'model', turnId: 'hostile-model' },
    { instanceId: binding.conversation_id } as never,
    () => provider.streamSimple(hostile, makeContext(binding)).result(),
  );
  assert.equal(reply.stopReason, 'error');
  assert.equal(reply.errorMessage, 'NATIVE_RESEARCH_MODEL_NOT_QUALIFIED');
  assert.equal(executeCalls, 0);
});
