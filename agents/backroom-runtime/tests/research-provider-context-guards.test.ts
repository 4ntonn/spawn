import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeContext } from '@earendil-works/pi-ai';
import { nativeExecutionInstrumentation } from '../src/execution-context.ts';
import { nativeResearchProvider } from '../src/research-provider.ts';
import type { NativeResearchAuthority } from '../src/native-research-contract.ts';

test('nativeResearchProvider fails closed with NATIVE_RESEARCH_AUTHORITY_UNAVAILABLE on non-function or array-shaped authority', async () => {
  const instrumentation = nativeExecutionInstrumentation();
  const context = normalizeContext({ messages: [] });

  const nonFnProvider = nativeResearchProvider(null as unknown as () => NativeResearchAuthority);
  const model = nonFnProvider.getModels()[0];
  const nonFnReply = await instrumentation.interceptor!(
    { type: 'model', turnId: 'turn-res-non-fn' },
    { instanceId: 'conv-1' } as never,
    () => nonFnProvider.streamSimple(model, context, {}).result(),
  );
  assert.equal(nonFnReply.stopReason, 'error');
  assert.equal(nonFnReply.errorMessage, 'NATIVE_RESEARCH_AUTHORITY_UNAVAILABLE');

  let resolveCalled = 0;
  const arrayAuth = Object.assign([], {
    resolveConversation: async () => { resolveCalled++; return {}; },
    executeModel: async () => ({}),
  });
  const arrayProvider = nativeResearchProvider(() => arrayAuth as unknown as NativeResearchAuthority);
  const arrayReply = await instrumentation.interceptor!(
    { type: 'model', turnId: 'turn-res-arr' },
    { instanceId: 'conv-1' } as never,
    () => arrayProvider.streamSimple(model, context, {}).result(),
  );
  assert.equal(arrayReply.stopReason, 'error');
  assert.equal(arrayReply.errorMessage, 'NATIVE_RESEARCH_AUTHORITY_UNAVAILABLE');
  assert.equal(resolveCalled, 0);
});

test('nativeResearchProvider fails closed with NATIVE_RESEARCH_CONTEXT_REQUIRED when flue context is missing or malformed', async () => {
  const instrumentation = nativeExecutionInstrumentation();
  const context = normalizeContext({ messages: [] });
  let resolveCalled = 0;
  const authority = {
    resolveConversation: async () => { resolveCalled++; return {}; },
    executeModel: async () => ({}),
  } as unknown as NativeResearchAuthority;
  const provider = nativeResearchProvider(() => authority);
  const model = provider.getModels()[0];

  for (const nonObjectFlue of [null, undefined, []]) {
    await assert.rejects(
      () => instrumentation.interceptor!(
        { type: 'model', turnId: 'turn-res-flue' },
        nonObjectFlue as never,
        () => provider.streamSimple(model, context, {}).result(),
      ),
      /NATIVE_MODEL_CONTEXT_REQUIRED/,
    );
  }
  for (const badFlue of [{ eventContext: null, instanceId: 'conv-1' }, { eventContext: {}, instanceId: '' }]) {
    const reply = await instrumentation.interceptor!(
      { type: 'model', turnId: 'turn-res-flue' },
      badFlue as never,
      () => provider.streamSimple(model, context, {}).result(),
    );
    assert.equal(reply.stopReason, 'error');
    assert.equal(reply.errorMessage, 'NATIVE_RESEARCH_CONTEXT_REQUIRED');
  }
  assert.equal(resolveCalled, 0);
});

test('nativeResearchProvider rejects non-string or blank conversation IDs before calling resolveConversation', async () => {
  const instrumentation = nativeExecutionInstrumentation();
  const context = normalizeContext({ messages: [] });
  let resolveCalled = 0;
  const authority = {
    resolveConversation: async () => { resolveCalled++; return {}; },
    executeModel: async () => ({}),
  } as unknown as NativeResearchAuthority;
  const provider = nativeResearchProvider(() => authority);
  const model = provider.getModels()[0];

  for (const badFlue of [
    { instanceId: 123 },
    { instanceId: '   ' },
    { instanceId: '\u200b' },
    { instanceId: '\u2800' },
    { instanceId: '\u0301' },
    { eventContext: { id: {} } },
    { eventContext: { id: '   ' } },
    { eventContext: { id: '\u2060\u0301' } },
  ]) {
    const reply = await instrumentation.interceptor!(
      { type: 'model', turnId: 'turn-res-id' },
      badFlue as never,
      () => provider.streamSimple(model, context, {}).result(),
    );
    assert.equal(reply.stopReason, 'error');
    assert.equal(reply.errorMessage, 'NATIVE_RESEARCH_CONTEXT_REQUIRED');
  }
  assert.equal(resolveCalled, 0);
});
