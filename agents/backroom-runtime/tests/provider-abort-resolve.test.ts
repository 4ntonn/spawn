import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeContext } from '@earendil-works/pi-ai';
import { MODEL_ID, bindingIdentity, type NativeAuthority } from '../src/contracts.ts';
import { nativeExecutionInstrumentation } from '../src/execution-context.ts';
import { nativeFundedProvider } from '../src/provider.ts';
import { fixtureBinding } from './native-fixture.ts';

// The same abort contract as nativeResearchProvider (research-provider-abort-deadline.test.ts).
const context = normalizeContext({
  systemPrompt: 'Sealed task',
  messages: [{ role: 'user', content: 'hello', timestamp: 100 }],
});

async function run(native: NativeAuthority, conversationId: string, signal: AbortSignal, turnId: string) {
  const provider = nativeFundedProvider(() => native);
  const model = provider.getModels().find(item => item.id === MODEL_ID)!;
  return nativeExecutionInstrumentation().interceptor!(
    { type: 'model', turnId } as never,
    { instanceId: conversationId } as never,
    async () => provider.streamSimple(model, context, { signal }).result(),
  );
}

test('nativeFundedProvider does not resolve the conversation for an already aborted turn', async () => {
  const binding = await fixtureBinding('pre_aborted');
  const identity = await bindingIdentity(binding);
  let resolveCalls = 0, executeCalls = 0;
  const native = {
    resolveConversation: async () => { resolveCalls += 1; return binding; },
    executeModel: async () => { executeCalls += 1; return {}; },
  } as unknown as NativeAuthority;
  const controller = new AbortController();
  controller.abort();

  const reply = await run(native, identity.conversation_id, controller.signal, 'pre-aborted');

  assert.equal(reply.stopReason, 'aborted');
  assert.equal(reply.errorMessage, 'NATIVE_MODEL_ABORTED');
  assert.equal(resolveCalls, 0);
  assert.equal(executeCalls, 0);
});

test('nativeFundedProvider aborts promptly while resolveConversation is pending', async () => {
  const binding = await fixtureBinding('mid_resolve_abort');
  const identity = await bindingIdentity(binding);
  let rejectPending!: (error: Error) => void;
  let executeCalls = 0;
  const native = {
    resolveConversation: () => new Promise((_resolve, reject) => { rejectPending = reject; }),
    executeModel: async () => { executeCalls += 1; return {}; },
  } as unknown as NativeAuthority;
  const controller = new AbortController();

  const pending = run(native, identity.conversation_id, controller.signal, 'mid-resolve-abort');
  queueMicrotask(() => controller.abort());
  let timer: ReturnType<typeof setTimeout> | undefined;
  const outcome = await Promise.race([
    pending,
    new Promise<'timeout'>(resolve => { timer = setTimeout(() => resolve('timeout'), 300); }),
  ]);
  clearTimeout(timer);

  if (outcome === 'timeout') assert.fail('stream stayed open after abort until the authority answered');
  assert.equal(outcome.stopReason, 'aborted');
  assert.equal(outcome.errorMessage, 'NATIVE_MODEL_ABORTED');
  assert.equal(executeCalls, 0);
  // A late authority failure after the abort is not an unhandled rejection.
  rejectPending(new Error('late resolve failure'));
  await new Promise(resolve => setTimeout(resolve, 10));
});
