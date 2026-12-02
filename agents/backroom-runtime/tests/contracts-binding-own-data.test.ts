import assert from 'node:assert/strict';
import test from 'node:test';
import { NativeRuntimeBridge, type RuntimeConversation } from '../src/bridge.ts';
import { parseBinding, type NativeAuthority } from '../src/contracts.ts';
import { fixtureBinding } from './native-fixture.ts';

function spyAuthority(calls: string[], resolved: unknown): NativeAuthority {
  return {
    async resolveWork(_bindingRef, action) { calls.push(`resolveWork:${action}`); return resolved; },
    async prepareDispatch() { calls.push('prepareDispatch'); },
    async recordAdmission() { calls.push('recordAdmission'); },
    async readAdmission() { calls.push('readAdmission'); return null; },
    async resolveConversation() { calls.push('resolveConversation'); return null; },
    async executeModel() { calls.push('executeModel'); return null; },
    async executeTool() { calls.push('executeTool'); return null; },
    async stop() { calls.push('stop'); },
  };
}

function spyConversation(calls: string[]): RuntimeConversation {
  return {
    async dispatch() {
      calls.push('dispatch');
      return { submissionId: 'sub_1', acceptedAt: '2026-11-12T00:00:00.000Z', uid: 'uid_1' };
    },
    async read(id) { calls.push(`conv.read:${id}`); return null; },
    async abort() { calls.push('conv.abort'); },
  };
}

test('parseBinding rejects a binding whose fields are inherited, like parseResearchBinding', async () => {
  const binding = await fixtureBinding('own_data');
  assert.throws(() => parseBinding(Object.create(binding)), /^Error: NATIVE_BINDING_INVALID$/);
  assert.throws(() => parseBinding(Object.assign(Object.create({ marker: true }), binding)),
    /^Error: NATIVE_BINDING_INVALID$/);
  assert.throws(() => parseBinding(null), /^Error: NATIVE_BINDING_INVALID$/);
  assert.equal(parseBinding({ ...binding }, binding.binding_ref).binding_ref, binding.binding_ref);
  assert.equal(parseBinding(Object.assign(Object.create(null), binding)).binding_ref, binding.binding_ref);
});

test('NativeRuntimeBridge.send refuses an inherited binding before prepareDispatch or dispatch', async () => {
  const binding = await fixtureBinding('own_data_send');
  const calls: string[] = [];
  const bridge = new NativeRuntimeBridge(spyAuthority(calls, Object.create(binding)), () => spyConversation(calls));
  await assert.rejects(bridge.send(binding.binding_ref), /^Error: NATIVE_BINDING_INVALID$/);
  assert.deepEqual(calls, ['resolveWork:dispatch']);
});
