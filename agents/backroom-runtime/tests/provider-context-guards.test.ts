import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeContext } from '@earendil-works/pi-ai';
import { nativeExecutionInstrumentation } from '../src/execution-context.ts';
import { nativeFundedProvider } from '../src/provider.ts';
import type { NativeAuthority } from '../src/contracts.ts';

test('nativeFundedProvider fails closed with NATIVE_AUTHORITY_UNAVAILABLE on non-function authority or array-shaped authority', async () => {
  const instrumentation = nativeExecutionInstrumentation();
  const context = normalizeContext({ messages: [] });

  const nonFnProvider = nativeFundedProvider(null as unknown as () => NativeAuthority);
  const model = nonFnProvider.getModels()[0];
  const nonFnReply = await instrumentation.interceptor!(
    { type: 'model', turnId: 'turn-non-fn' },
    { instanceId: 'conv-1' } as never,
    () => nonFnProvider.streamSimple(model, context, {}).result(),
  );
  assert.equal(nonFnReply.stopReason, 'error');
  assert.equal(nonFnReply.errorMessage, 'NATIVE_AUTHORITY_UNAVAILABLE');

  let resolveCalled = 0;
  const arrayAuth = Object.assign([], {
    resolveConversation: async () => { resolveCalled++; return {}; },
    executeModel: async () => ({}),
  });
  const arrayProvider = nativeFundedProvider(() => arrayAuth as unknown as NativeAuthority);
  const arrayReply = await instrumentation.interceptor!(
    { type: 'model', turnId: 'turn-arr-auth' },
    { instanceId: 'conv-1' } as never,
    () => arrayProvider.streamSimple(model, context, {}).result(),
  );
  assert.equal(arrayReply.stopReason, 'error');
  assert.equal(arrayReply.errorMessage, 'NATIVE_AUTHORITY_UNAVAILABLE');
  assert.equal(resolveCalled, 0);
});

test('nativeFundedProvider fails closed with NATIVE_INSTANCE_CONTEXT_REQUIRED when flue context is missing or malformed', async () => {
  const instrumentation = nativeExecutionInstrumentation();
  const context = normalizeContext({ messages: [] });
  let resolveCalled = 0;
  const authority = {
    resolveConversation: async () => { resolveCalled++; return {}; },
    executeModel: async () => ({}),
  } as unknown as NativeAuthority;
  const provider = nativeFundedProvider(() => authority);
  const model = provider.getModels()[0];

  for (const nonObjectFlue of [null, undefined, []]) {
    await assert.rejects(
      () => instrumentation.interceptor!(
        { type: 'model', turnId: 'turn-bad-flue' },
        nonObjectFlue as never,
        () => provider.streamSimple(model, context, {}).result(),
      ),
      /NATIVE_MODEL_CONTEXT_REQUIRED/,
    );
  }
  for (const badFlue of [{ eventContext: null, instanceId: 'conv-1' }, { eventContext: {}, instanceId: '' }]) {
    const reply = await instrumentation.interceptor!(
      { type: 'model', turnId: 'turn-bad-flue' },
      badFlue as never,
      () => provider.streamSimple(model, context, {}).result(),
    );
    assert.equal(reply.stopReason, 'error');
    assert.equal(reply.errorMessage, 'NATIVE_INSTANCE_CONTEXT_REQUIRED');
  }
  assert.equal(resolveCalled, 0);
});

test('nativeFundedProvider rejects non-string or blank conversation IDs before calling resolveConversation', async () => {
  const instrumentation = nativeExecutionInstrumentation();
  const context = normalizeContext({ messages: [] });
  let resolveCalled = 0;
  const authority = {
    resolveConversation: async () => { resolveCalled++; return {}; },
    executeModel: async () => ({}),
  } as unknown as NativeAuthority;
  const provider = nativeFundedProvider(() => authority);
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
      { type: 'model', turnId: 'turn-bad-id' },
      badFlue as never,
      () => provider.streamSimple(model, context, {}).result(),
    );
    assert.equal(reply.stopReason, 'error');
    assert.equal(reply.errorMessage, 'NATIVE_INSTANCE_CONTEXT_REQUIRED');
  }
  assert.equal(resolveCalled, 0);
});
