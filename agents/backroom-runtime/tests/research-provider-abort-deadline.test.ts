import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeContext } from '@earendil-works/pi-ai';
import {
  NATIVE_RESEARCH_OWNER,
  NATIVE_RESEARCH_PROTOCOL,
  NATIVE_RESEARCH_NORMALIZATION,
  nativeResearchConversation,
  type NativeResearchAuthority,
  type NativeResearchBinding,
} from '../src/native-research-contract.ts';
import { canonicalJson, sha256 } from '../src/contracts.ts';
import { nativeExecutionInstrumentation } from '../src/execution-context.ts';
import { nativeResearchProvider } from '../src/research-provider.ts';

async function makeBinding(deadlineMs: number): Promise<NativeResearchBinding> {
  const selector = { owner_id: 'abort_owner', project_id: 'abort_project', run_id: 'abort_run' };
  const basis = {
    version: 'spawn.native-research-binding.v2' as const,
    selector,
    binding_ref: 'abort_binding',
    owner_hash: await sha256('abort_owner'),
    conversation_id: nativeResearchConversation(selector),
    delivery_key: 'abort_delivery',
    protocol: NATIVE_RESEARCH_PROTOCOL,
    runtime_owner: NATIVE_RESEARCH_OWNER,
    normalization_version: NATIVE_RESEARCH_NORMALIZATION,
    transport: 'synthetic_native' as const,
    system_instructions: 'Use only supplied source.',
    message: 'Check deadline and abort.',
    date_label: 'Thu, Jan 1, 1970',
    max_output_tokens: 2048,
    deadline_ms: deadlineMs,
  };
  return {
    ...basis,
    binding_hash: await sha256(canonicalJson(basis)),
    wire_sha256: await sha256('wire'),
  };
}

test('nativeResearchProvider checks options.signal before calling resolveConversation', async () => {
  const binding = await makeBinding(Date.now() + 60_000);
  let resolveCalls = 0;
  let executeCalls = 0;
  const native = {
    resolveConversation: async () => {
      resolveCalls += 1;
      return binding;
    },
    executeModel: async () => {
      executeCalls += 1;
      return {};
    },
  } as unknown as NativeResearchAuthority;

  const provider = nativeResearchProvider(() => native);
  const model = provider.getModels()[0];
  const controller = new AbortController();
  controller.abort();
  const instrumentation = nativeExecutionInstrumentation();
  const reply = await instrumentation.interceptor!(
    { type: 'model', turnId: 'pre-aborted' },
    { instanceId: binding.conversation_id } as never,
    () => provider.streamSimple(model, normalizeContext({ messages: [] }), { signal: controller.signal }).result(),
  );

  assert.equal(reply.stopReason, 'aborted');
  assert.equal(reply.errorMessage, 'NATIVE_RESEARCH_ABORTED');
  assert.equal(resolveCalls, 0);
  assert.equal(executeCalls, 0);
});

test('nativeResearchProvider aborts promptly when options.signal fires during a pending resolveConversation', async () => {
  const binding = await makeBinding(Date.now() + 60_000);
  let rejectPending!: (err: Error) => void;
  const native = {
    resolveConversation: () =>
      new Promise((_resolve, reject) => {
        rejectPending = reject;
      }),
    executeModel: async () => ({}),
  } as unknown as NativeResearchAuthority;

  const provider = nativeResearchProvider(() => native);
  const model = provider.getModels()[0];
  const controller = new AbortController();
  const instrumentation = nativeExecutionInstrumentation();

  const replyPromise = instrumentation.interceptor!(
    { type: 'model', turnId: 'mid-resolve-abort' },
    { instanceId: binding.conversation_id } as never,
    () => provider.streamSimple(model, normalizeContext({ messages: [] }), { signal: controller.signal }).result(),
  );

  queueMicrotask(() => controller.abort());
  const outcome = await Promise.race([
    replyPromise,
    new Promise<'timeout'>(resolve => setTimeout(() => resolve('timeout'), 300)),
  ]);

  if (outcome === 'timeout') assert.fail('stream hung instead of aborting');
  assert.equal(outcome.stopReason, 'aborted');
  assert.equal(outcome.errorMessage, 'NATIVE_RESEARCH_ABORTED');

  // Late rejection after abort must not cause an unhandled rejection.
  rejectPending(new Error('late resolve failure'));
  await new Promise(resolve => setTimeout(resolve, 10));
});

test('nativeResearchProvider fails with NATIVE_RESEARCH_DEADLINE_EXCEEDED immediately after parsing an expired binding', async () => {
  const expiredBinding = await makeBinding(Date.now() - 1_000);
  let executeCalls = 0;
  const native = {
    resolveConversation: async () => expiredBinding,
    executeModel: async () => {
      executeCalls += 1;
      return {};
    },
  } as unknown as NativeResearchAuthority;

  const provider = nativeResearchProvider(() => native);
  const model = provider.getModels()[0];
  const instrumentation = nativeExecutionInstrumentation();
  // Empty context would fail selectResearchOriginal with NATIVE_RESEARCH_SINGLE_CALL_REQUIRED
  // if deadline is not enforced right after parseResearchBinding.
  const reply = await instrumentation.interceptor!(
    { type: 'model', turnId: 'expired-binding' },
    { instanceId: expiredBinding.conversation_id } as never,
    () => provider.streamSimple(model, normalizeContext({ messages: [] }), {}).result(),
  );

  assert.equal(reply.stopReason, 'error');
  assert.equal(reply.errorMessage, 'NATIVE_RESEARCH_DEADLINE_EXCEEDED');
  assert.equal(executeCalls, 0);
});
