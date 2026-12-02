import assert from 'node:assert/strict';
import test from 'node:test';
import { NativeRuntimeBridge, type RuntimeConversation } from '../src/bridge.ts';
import type { NativeAuthority } from '../src/contracts.ts';
import { fixtureBinding } from './native-fixture.ts';

async function bridgeWith(admission: unknown) {
  const binding = await fixtureBinding('bridge_read_admission');
  const calls: string[] = [];
  const authority: NativeAuthority = {
    async resolveWork() { return binding; },
    async prepareDispatch() { calls.push('prepareDispatch'); },
    async recordAdmission() { calls.push('recordAdmission'); },
    async readAdmission() { calls.push('readAdmission'); return admission; },
    async resolveConversation() { return null; },
    async executeModel() { return null; },
    async executeTool() { return null; },
    async stop() { calls.push('stop'); },
  };
  const conversation = (): RuntimeConversation => ({
    async dispatch() { throw new Error('unexpected dispatch'); },
    async read(id) { calls.push(`conv.read:${id}`); return { submissionId: id }; },
    async abort() { calls.push('conv.abort'); },
  });
  return { bridge: new NativeRuntimeBridge(authority, conversation), binding, calls };
}

test('NativeRuntimeBridge.read refuses work with no recorded admission with a typed code, like the research bridge', async () => {
  for (const missing of [null, undefined]) {
    const { bridge, binding, calls } = await bridgeWith(missing);
    await assert.rejects(bridge.read(binding.binding_ref, 'sub_1'), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, 'NATIVE_ADMISSION_NOT_RECORDED');
      return true;
    });
    assert.deepEqual(calls, ['readAdmission']);
  }
});

test('NativeRuntimeBridge.read still reads a recorded admission', async () => {
  const { bridge, binding, calls } = await bridgeWith({
    submissionId: 'sub_1', acceptedAt: '2026-12-01T00:00:00.000Z', uid: 'uid_1',
  });
  assert.deepEqual(await bridge.read(binding.binding_ref, 'sub_1'), { submissionId: 'sub_1' });
  assert.deepEqual(calls, ['readAdmission', 'conv.read:sub_1']);
});
