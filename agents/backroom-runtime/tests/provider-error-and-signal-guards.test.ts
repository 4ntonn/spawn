import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeContext } from '@earendil-works/pi-ai';
import { nativeExecutionInstrumentation } from '../src/execution-context.ts';
import { nativeFundedProvider } from '../src/provider.ts';
import { nativeResearchProvider } from '../src/research-provider.ts';
import { NATIVE_RESEARCH_MODEL, type NativeResearchAuthority } from '../src/native-research-contract.ts';
import type { NativeAuthority } from '../src/contracts.ts';

test('nativeFundedProvider and nativeResearchProvider fail closed without hanging when model is a revoked proxy or has a throwing id getter', async () => {
  const instrumentation = nativeExecutionInstrumentation();
  const context = normalizeContext({ messages: [] });
  const { proxy: revokedModel, revoke } = Proxy.revocable({}, {});
  revoke();
  const throwingModel = Object.defineProperty({}, 'id', {
    enumerable: true,
    get() {
      throw new Error('boom');
    },
  });

  const funded = nativeFundedProvider(() => undefined as unknown as NativeAuthority);
  const research = nativeResearchProvider(() => undefined as unknown as NativeResearchAuthority);

  for (const badModel of [revokedModel, throwingModel]) {
    const fundedReply = await Promise.race([
      instrumentation.interceptor!(
        { type: 'model', turnId: 'turn-bad-model-funded' },
        { instanceId: 'conv-1' } as never,
        () => funded.streamSimple(badModel as never, context, {}).result(),
      ),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('HANG_TIMEOUT')), 300)),
    ]);
    assert.equal(fundedReply.stopReason, 'error');
    assert.equal(fundedReply.errorMessage, 'NATIVE_AUTHORITY_UNAVAILABLE');
    assert.equal(fundedReply.model, '');

    const researchReply = await Promise.race([
      instrumentation.interceptor!(
        { type: 'model', turnId: 'turn-bad-model-research' },
        { instanceId: 'conv-1' } as never,
        () => research.streamSimple(badModel as never, context, {}).result(),
      ),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('HANG_TIMEOUT')), 300)),
    ]);
    assert.equal(researchReply.stopReason, 'error');
    assert.equal(researchReply.errorMessage, 'NATIVE_RESEARCH_AUTHORITY_UNAVAILABLE');
    assert.equal(researchReply.model, '');
  }
});

test('nativeFundedProvider and nativeResearchProvider deliver stream error instead of throwing synchronously on hostile options.signal', async () => {
  const instrumentation = nativeExecutionInstrumentation();
  const context = normalizeContext({ messages: [] });
  const { proxy: revokedOptions, revoke } = Proxy.revocable({}, {});
  revoke();
  const throwingOptions = Object.defineProperty({}, 'signal', {
    enumerable: true,
    get() {
      throw new Error('bad signal');
    },
  });

  const funded = nativeFundedProvider(() => undefined as unknown as NativeAuthority);
  const fundedModel = funded.getModels()[0];
  const research = nativeResearchProvider(() => undefined as unknown as NativeResearchAuthority);
  const researchModel = research.getModels()[0];

  for (const badOptions of [revokedOptions, throwingOptions]) {
    const fundedReply = await instrumentation.interceptor!(
      { type: 'model', turnId: 'turn-bad-opts-funded' },
      { instanceId: 'conv-1' } as never,
      () => funded.streamSimple(fundedModel, context, badOptions as never).result(),
    );
    assert.equal(fundedReply.stopReason, 'error');
    assert.equal(fundedReply.errorMessage, 'NATIVE_PROVIDER_FAILED');

    const researchReply = await instrumentation.interceptor!(
      { type: 'model', turnId: 'turn-bad-opts-research' },
      { instanceId: 'conv-1' } as never,
      () => research.streamSimple(researchModel, context, badOptions as never).result(),
    );
    assert.equal(researchReply.stopReason, 'error');
    assert.equal(researchReply.errorMessage, 'NATIVE_RESEARCH_PROVIDER_FAILED');
  }

  assert.equal(typeof NATIVE_RESEARCH_MODEL, 'string');
});

test('safeModelId reads model.id only once so an unstable getter cannot return a non-string model field on error', async () => {
  const instrumentation = nativeExecutionInstrumentation();
  const context = normalizeContext({ messages: [] });
  const funded = nativeFundedProvider(() => undefined as unknown as NativeAuthority);
  const research = nativeResearchProvider(() => undefined as unknown as NativeResearchAuthority);

  let fundedReads = 0;
  const unstableFundedModel = Object.defineProperty({}, 'id', {
    enumerable: true,
    get() {
      fundedReads += 1;
      return fundedReads === 1 ? 'model-v1' : 42;
    },
  });
  const fundedReply = await instrumentation.interceptor!(
    { type: 'model', turnId: 'turn-unstable-funded' },
    { instanceId: 'conv-1' } as never,
    () => funded.streamSimple(unstableFundedModel as never, context, {}).result(),
  );
  assert.equal(fundedReads, 1);
  assert.equal(fundedReply.stopReason, 'error');
  assert.equal(fundedReply.model, 'model-v1');

  let researchReads = 0;
  const unstableResearchModel = Object.defineProperty({}, 'id', {
    enumerable: true,
    get() {
      researchReads += 1;
      return researchReads === 1 ? NATIVE_RESEARCH_MODEL : { spoof: true };
    },
  });
  const researchReply = await instrumentation.interceptor!(
    { type: 'model', turnId: 'turn-unstable-research' },
    { instanceId: 'conv-1' } as never,
    () => research.streamSimple(unstableResearchModel as never, context, {}).result(),
  );
  assert.equal(researchReads, 1);
  assert.equal(researchReply.stopReason, 'error');
  assert.equal(researchReply.model, NATIVE_RESEARCH_MODEL);
});
