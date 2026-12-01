import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeContext } from '@earendil-works/pi-ai';
import { nativeExecutionInstrumentation } from '../src/execution-context.ts';
import { nativeFundedProvider } from '../src/provider.ts';
import { nativeResearchProvider } from '../src/research-provider.ts';
import type { NativeAuthority } from '../src/contracts.ts';
import type { NativeResearchAuthority } from '../src/native-research-contract.ts';

test('nativeResearchProvider fails closed with NATIVE_RESEARCH_AUTHORITY_UNAVAILABLE when authority is missing', async () => {
  const instrumentation = nativeExecutionInstrumentation();
  const provider = nativeResearchProvider(() => undefined as unknown as NativeResearchAuthority);
  const model = provider.getModels()[0];
  const context = normalizeContext({ messages: [] });

  const reply = await instrumentation.interceptor!(
    { type: 'model', turnId: 'turn-1' },
    { instanceId: 'conv-1' } as never,
    () => provider.streamSimple(model, context, {}).result(),
  );

  assert.equal(reply.stopReason, 'error');
  assert.equal(reply.errorMessage, 'NATIVE_RESEARCH_AUTHORITY_UNAVAILABLE');
});

test('nativeFundedProvider fails closed with NATIVE_AUTHORITY_UNAVAILABLE when authority is missing', async () => {
  const instrumentation = nativeExecutionInstrumentation();
  const provider = nativeFundedProvider(() => undefined as unknown as NativeAuthority);
  const model = provider.getModels()[0];
  const context = normalizeContext({ messages: [] });

  const reply = await instrumentation.interceptor!(
    { type: 'model', turnId: 'turn-1' },
    { instanceId: 'conv-1' } as never,
    () => provider.streamSimple(model, context, {}).result(),
  );

  assert.equal(reply.stopReason, 'error');
  assert.equal(reply.errorMessage, 'NATIVE_AUTHORITY_UNAVAILABLE');
});

test('nativeFundedProvider and nativeResearchProvider fail closed without hanging when model is null or missing id', async () => {
  const instrumentation = nativeExecutionInstrumentation();
  const context = normalizeContext({ messages: [] });

  const funded = nativeFundedProvider(() => undefined as unknown as NativeAuthority);
  const fundedReply = await Promise.race([
    instrumentation.interceptor!(
      { type: 'model', turnId: 'turn-null-1' },
      { instanceId: 'conv-1' } as never,
      () => funded.streamSimple(null as never, context, {}).result(),
    ),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('HANG_TIMEOUT')), 300)),
  ]);
  assert.equal(fundedReply.stopReason, 'error');
  assert.equal(fundedReply.errorMessage, 'NATIVE_AUTHORITY_UNAVAILABLE');
  assert.equal(fundedReply.model, '');

  const research = nativeResearchProvider(() => undefined as unknown as NativeResearchAuthority);
  const researchReply = await Promise.race([
    instrumentation.interceptor!(
      { type: 'model', turnId: 'turn-null-2' },
      { instanceId: 'conv-1' } as never,
      () => research.streamSimple(undefined as never, context, {}).result(),
    ),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('HANG_TIMEOUT')), 300)),
  ]);
  assert.equal(researchReply.stopReason, 'error');
  assert.equal(researchReply.errorMessage, 'NATIVE_RESEARCH_AUTHORITY_UNAVAILABLE');
  assert.equal(researchReply.model, '');
});

test('nativeFundedProvider and nativeResearchProvider fail closed on disagreeing eventContext.id vs instanceId and non-object authorities', async () => {
  const instrumentation = nativeExecutionInstrumentation();
  const context = normalizeContext({ messages: [] });

  let resolveCalled = 0;
  const dummyAuthority = {
    resolveConversation: async () => { resolveCalled++; return {}; },
    executeModel: async () => ({}),
  };

  const funded = nativeFundedProvider(() => dummyAuthority as unknown as NativeAuthority);
  const fundedModel = funded.getModels()[0];
  const fundedMismatch = await instrumentation.interceptor!(
    { type: 'model', turnId: 'turn-mismatch-1' },
    { instanceId: 'conv-a', eventContext: { id: 'conv-b' } } as never,
    () => funded.streamSimple(fundedModel, context, {}).result(),
  );
  assert.equal(fundedMismatch.stopReason, 'error');
  assert.equal(fundedMismatch.errorMessage, 'NATIVE_CONVERSATION_MISMATCH');
  assert.equal(resolveCalled, 0);

  const research = nativeResearchProvider(() => dummyAuthority as unknown as NativeResearchAuthority);
  const researchModel = research.getModels()[0];
  const researchMismatch = await instrumentation.interceptor!(
    { type: 'model', turnId: 'turn-mismatch-2' },
    { instanceId: 'conv-a', eventContext: { id: 'conv-b' } } as never,
    () => research.streamSimple(researchModel, context, {}).result(),
  );
  assert.equal(researchMismatch.stopReason, 'error');
  assert.equal(researchMismatch.errorMessage, 'NATIVE_RESEARCH_CONTEXT_CHANGED');
  assert.equal(resolveCalled, 0);

  const badFunded = nativeFundedProvider(() => ({}) as unknown as NativeAuthority);
  const badFundedReply = await instrumentation.interceptor!(
    { type: 'model', turnId: 'turn-bad-auth-1' },
    { instanceId: 'conv-a' } as never,
    () => badFunded.streamSimple(fundedModel, context, {}).result(),
  );
  assert.equal(badFundedReply.stopReason, 'error');
  assert.equal(badFundedReply.errorMessage, 'NATIVE_AUTHORITY_UNAVAILABLE');

  const badResearch = nativeResearchProvider(() => ({}) as unknown as NativeResearchAuthority);
  const badResearchReply = await instrumentation.interceptor!(
    { type: 'model', turnId: 'turn-bad-auth-2' },
    { instanceId: 'conv-a' } as never,
    () => badResearch.streamSimple(researchModel, context, {}).result(),
  );
  assert.equal(badResearchReply.stopReason, 'error');
  assert.equal(badResearchReply.errorMessage, 'NATIVE_RESEARCH_AUTHORITY_UNAVAILABLE');
});
