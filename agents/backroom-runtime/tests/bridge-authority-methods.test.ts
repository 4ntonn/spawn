import assert from 'node:assert/strict';
import test from 'node:test';
import { NativeRuntimeBridge, type RuntimeConversation } from '../src/bridge.ts';
import type { NativeAuthority } from '../src/contracts.ts';
import { fixtureBinding } from './native-fixture.ts';

function validAuthority(calls: string[], resolveResult?: unknown): NativeAuthority {
  return {
    async resolveWork(bindingRef, action) {
      calls.push(`resolveWork:${action}:${String(bindingRef)}`);
      return resolveResult;
    },
    async prepareDispatch() { calls.push('prepareDispatch'); },
    async recordAdmission() { calls.push('recordAdmission'); },
    async readAdmission() {
      calls.push('readAdmission');
      return { submissionId: 'sub_1', acceptedAt: '2026-11-12T00:00:00.000Z', uid: 'uid_1' };
    },
    async resolveConversation() { return null; },
    async executeModel() { return null; },
    async executeTool() { return null; },
    async stop() { calls.push('stop'); },
  };
}

function spyConversation(calls: string[]): RuntimeConversation {
  return {
    async dispatch() {
      calls.push('dispatch');
      return { submissionId: 'sub_1', acceptedAt: '2026-11-12T00:00:00.000Z', uid: 'uid_1' };
    },
    async read(id) { calls.push(`conv.read:${id}`); return { submissionId: id }; },
    async abort() { calls.push('conv.abort'); },
  };
}

test('NativeRuntimeBridge rejects authority objects missing required bridge methods at construction', () => {
  const requiredMethods = ['resolveWork', 'prepareDispatch', 'recordAdmission', 'readAdmission', 'stop'] as const;
  for (const missing of requiredMethods) {
    const partial: Record<string, unknown> = { ...validAuthority([]) };
    delete partial[missing];
    assert.throws(
      () => new NativeRuntimeBridge(partial as unknown as NativeAuthority, () => spyConversation([])),
      /NATIVE_AUTHORITY_UNAVAILABLE/,
      `expected missing ${missing} to throw NATIVE_AUTHORITY_UNAVAILABLE`,
    );
  }
});

test('NativeRuntimeBridge cannot dispatch an unrecorded side effect when recordAdmission is missing', async () => {
  const binding = await fixtureBinding('bridge_missing_record');
  const calls: string[] = [];
  const partial: Record<string, unknown> = { ...validAuthority(calls, binding) };
  delete partial.recordAdmission;

  assert.throws(
    () => new NativeRuntimeBridge(partial as unknown as NativeAuthority, () => spyConversation(calls)),
    /NATIVE_AUTHORITY_UNAVAILABLE/,
  );
  assert.deepEqual(calls, []);
});

test('NativeRuntimeBridge rejects array-shaped conversation objects with NATIVE_CONVERSATION_UNAVAILABLE', async () => {
  const binding = await fixtureBinding('bridge_array_conv');
  const calls: string[] = [];
  const arrayConv = Object.assign([], spyConversation(calls));
  const bridge = new NativeRuntimeBridge(
    validAuthority(calls, binding),
    () => arrayConv as unknown as RuntimeConversation,
  );
  await assert.rejects(bridge.send(binding.binding_ref), /NATIVE_CONVERSATION_UNAVAILABLE/);
  assert.ok(!calls.includes('dispatch'));
});
