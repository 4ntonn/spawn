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
