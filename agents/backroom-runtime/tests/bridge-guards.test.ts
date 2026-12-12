import assert from 'node:assert/strict';
import test from 'node:test';
import { NativeRuntimeBridge, type RuntimeConversation } from '../src/bridge.ts';
import type { NativeAuthority } from '../src/contracts.ts';
import { fixtureBinding } from './native-fixture.ts';

function spyAuthority(calls: string[], resolveResult?: unknown): NativeAuthority {
  return {
    async resolveWork(bindingRef, action) {
      calls.push(`resolveWork:${action}:${String(bindingRef)}`);
      return resolveResult;
    },
    async prepareDispatch() { calls.push('prepareDispatch'); },
    async recordAdmission() { calls.push('recordAdmission'); },
    async readAdmission(bindingRef) {
      calls.push(`readAdmission:${String(bindingRef)}`);
      return { submissionId: 'sub_1', acceptedAt: '2026-11-12T00:00:00.000Z', uid: 'uid_1' };
    },
    async resolveConversation() { calls.push('resolveConversation'); return null; },
    async executeModel() { calls.push('executeModel'); return null; },
    async executeTool() { calls.push('executeTool'); return null; },
    async stop(bindingRef) { calls.push(`stop:${String(bindingRef)}`); },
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

test('NativeRuntimeBridge rejects malformed bindingRef before calling native.resolveWork', async () => {
  for (const badRef of ['', '   ', '../escape', 'has space', '-leading-dash', 'a'.repeat(201), null as unknown as string]) {
    const calls: string[] = [];
    const bridge = new NativeRuntimeBridge(spyAuthority(calls), () => spyConversation(calls));
    await assert.rejects(bridge.send(badRef), /NATIVE_BINDING_REF_INVALID/);
    await assert.rejects(bridge.read(badRef, 'sub_1'), /NATIVE_BINDING_REF_INVALID/);
    await assert.rejects(bridge.abort(badRef), /NATIVE_BINDING_REF_INVALID/);
    assert.deepEqual(calls, []);
  }
});

test('NativeRuntimeBridge.read rejects malformed submissionId before calling native authority', async () => {
  const binding = await fixtureBinding('bridge_sub_id');
  for (const badSub of ['', '   ', '../sub', 'sub with space', 's'.repeat(201), null as unknown as string]) {
    const calls: string[] = [];
    const bridge = new NativeRuntimeBridge(spyAuthority(calls, binding), () => spyConversation(calls));
    await assert.rejects(bridge.read(binding.binding_ref, badSub), /NATIVE_SUBMISSION_ID_INVALID/);
    assert.deepEqual(calls, []);
  }
});

test('NativeRuntimeBridge forwards verified binding.binding_ref on valid read and abort', async () => {
  const binding = await fixtureBinding('bridge_valid');
  const calls: string[] = [];
  const bridge = new NativeRuntimeBridge(spyAuthority(calls, binding), () => spyConversation(calls));
  assert.deepEqual(await bridge.read(binding.binding_ref, 'sub_1'), { submissionId: 'sub_1' });
  await bridge.abort(binding.binding_ref);
  assert.deepEqual(calls, [
    `resolveWork:read:${binding.binding_ref}`,
    `readAdmission:${binding.binding_ref}`,
    'conv.read:sub_1',
    `resolveWork:abort:${binding.binding_ref}`,
    `stop:${binding.binding_ref}`,
    'conv.abort',
  ]);
});

test('NativeRuntimeBridge validates the conversation handle before prepare on send, but still stops the run on abort', async () => {
  const binding = await fixtureBinding('bridge_bad_conv_handle');
  const calls: string[] = [];
  const brokenBridge = new NativeRuntimeBridge(
    spyAuthority(calls, binding),
    () => null as unknown as RuntimeConversation,
  );
  await assert.rejects(brokenBridge.send(binding.binding_ref), /NATIVE_CONVERSATION_UNAVAILABLE/);
  await assert.rejects(brokenBridge.abort(binding.binding_ref), /NATIVE_CONVERSATION_UNAVAILABLE/);
  // A failed send must not leave a prepared intent with no dispatch. A failed
  // abort still stops the native run — stopping is the one effect that still
  // works when the conversation handle is broken, and the refusal still
  // surfaces because the conversation itself cannot be aborted.
  assert.deepEqual(calls, [
    `resolveWork:dispatch:${binding.binding_ref}`,
    `resolveWork:abort:${binding.binding_ref}`,
    `stop:${binding.binding_ref}`,
  ]);
});

test('NativeRuntimeBridge fails closed with explicit error when authority or conversation factory is unavailable', async () => {
  const calls: string[] = [];
  assert.throws(
    () => new NativeRuntimeBridge(undefined as unknown as NativeAuthority, () => spyConversation(calls)),
    /NATIVE_AUTHORITY_UNAVAILABLE/,
  );
  assert.throws(
    () => new NativeRuntimeBridge(null as unknown as NativeAuthority, () => spyConversation(calls)),
    /NATIVE_AUTHORITY_UNAVAILABLE/,
  );
  assert.throws(
    () => new NativeRuntimeBridge(spyAuthority(calls), null as unknown as (id: string) => RuntimeConversation),
    /NATIVE_CONVERSATION_UNAVAILABLE/,
  );

  const binding = await fixtureBinding('bridge_bad_conv');
  const brokenBridge = new NativeRuntimeBridge(
    spyAuthority(calls, binding),
    () => null as unknown as RuntimeConversation,
  );
  await assert.rejects(brokenBridge.send(binding.binding_ref), /NATIVE_CONVERSATION_UNAVAILABLE/);
  await assert.rejects(brokenBridge.read(binding.binding_ref, 'sub_1'), /NATIVE_CONVERSATION_UNAVAILABLE/);
  await assert.rejects(brokenBridge.abort(binding.binding_ref), /NATIVE_CONVERSATION_UNAVAILABLE/);
});
