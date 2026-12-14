import assert from 'node:assert/strict';
import test from 'node:test';
import { NativeRuntimeBridge, type RuntimeConversation } from '../src/bridge.ts';
import { NativeResearchBridge } from '../src/research-bridge.ts';
import { canonicalJson, sha256, type NativeAuthority } from '../src/contracts.ts';
import {
  NATIVE_RESEARCH_NORMALIZATION, NATIVE_RESEARCH_OWNER, NATIVE_RESEARCH_PROTOCOL,
  nativeResearchConversation,
  type NativeResearchAuthority, type NativeResearchBinding, type NativeResearchSelector,
} from '../src/native-research-contract.ts';
import { fixtureBinding } from './native-fixture.ts';

const receipt = { submissionId: 'sub_deadline_1', acceptedAt: '2026-12-01T00:00:00.000Z', uid: 'uid_deadline_1' };

async function makeResearchBinding(runId: string, deadlineMs: number): Promise<NativeResearchBinding> {
  const selector: NativeResearchSelector = {
    owner_id: 'native_owner',
    project_id: 'native_project',
    run_id: runId,
  };
  const basis = {
    version: 'spawn.native-research-binding.v2' as const,
    selector,
    binding_ref: `ref_${runId}`,
    owner_hash: await sha256('owner'),
    conversation_id: nativeResearchConversation(selector),
    delivery_key: `del_${runId}`,
    protocol: NATIVE_RESEARCH_PROTOCOL,
    runtime_owner: NATIVE_RESEARCH_OWNER,
    normalization_version: NATIVE_RESEARCH_NORMALIZATION,
    transport: 'synthetic_native' as const,
    system_instructions: 'Use only supplied source.',
    message: 'Check ledger.',
    date_label: 'Thu, Jan 1, 1970',
    max_output_tokens: 2048,
    deadline_ms: deadlineMs,
  };
  return {
    ...basis,
    binding_hash: await sha256(canonicalJson(basis)),
    wire_sha256: await sha256('retained wire'),
  };
}

test('NativeRuntimeBridge.send rejects an expired binding before any side effect', async () => {
  const binding = await fixtureBinding('bridge_expired_deadline', { deadline_ms: Date.now() - 1000 });
  const sideEffects: string[] = [];
  const authority: NativeAuthority = {
    resolveWork: async () => binding,
    prepareDispatch: async () => { sideEffects.push('prepareDispatch'); },
    preparePreferenceDispatch: async () => { sideEffects.push('preparePreferenceDispatch'); return 'text'; },
    recordAdmission: async () => { sideEffects.push('recordAdmission'); },
    readAdmission: async () => null,
    resolveConversation: async () => binding,
    executeModel: async () => { throw new Error('unused'); },
    executeTool: async () => { throw new Error('unused'); },
    stop: async () => {},
  };
  const conversation = (): RuntimeConversation => {
    sideEffects.push('openConversation');
    return {
      async dispatch() { sideEffects.push('conversation.dispatch'); return receipt; },
      async read() { return null; },
      async abort() {},
    };
  };
  const bridge = new NativeRuntimeBridge(authority, conversation);
  await assert.rejects(
    () => bridge.send(binding.binding_ref),
    (error: unknown) => error instanceof Error && error.message === 'NATIVE_MODEL_DEADLINE_EXCEEDED',
  );
  assert.deepEqual(sideEffects, []);
});

test('NativeRuntimeBridge.send still dispatches an unexpired binding', async () => {
  const binding = await fixtureBinding('bridge_live_deadline', { deadline_ms: Date.now() + 120_000 });
  const sideEffects: string[] = [];
  const authority: NativeAuthority = {
    resolveWork: async () => binding,
    prepareDispatch: async () => { sideEffects.push('prepareDispatch'); },
    recordAdmission: async () => { sideEffects.push('recordAdmission'); },
    readAdmission: async () => null,
    resolveConversation: async () => binding,
    executeModel: async () => { throw new Error('unused'); },
    executeTool: async () => { throw new Error('unused'); },
    stop: async () => {},
  };
  const conversation = (): RuntimeConversation => ({
    async dispatch() { sideEffects.push('conversation.dispatch'); return receipt; },
    async read() { return null; },
    async abort() {},
  });
  const bridge = new NativeRuntimeBridge(authority, conversation);
  const returned = await bridge.send(binding.binding_ref);
  assert.equal(returned.submissionId, receipt.submissionId);
  assert.deepEqual(sideEffects, ['prepareDispatch', 'conversation.dispatch', 'recordAdmission']);
});

test('NativeResearchBridge.send rejects an expired binding before any side effect', async () => {
  const binding = await makeResearchBinding('bridge_expired_deadline', Date.now() - 1000);
  const sideEffects: string[] = [];
  const authority = {
    resolve: async () => binding,
    prepare: async () => { sideEffects.push('prepare'); },
    admitted: async () => { sideEffects.push('admitted'); },
    admission: async () => null,
    stop: async () => {},
  } as unknown as NativeResearchAuthority;
  const conversation = (): RuntimeConversation => {
    sideEffects.push('openConversation');
    return {
      async dispatch() { sideEffects.push('conversation.dispatch'); return receipt; },
      async read() { return null; },
      async abort() {},
    };
  };
  const bridge = new NativeResearchBridge(authority, conversation);
  await assert.rejects(
    () => bridge.send(binding.selector),
    (error: unknown) => error instanceof Error && error.message === 'NATIVE_RESEARCH_DEADLINE_EXCEEDED',
  );
  assert.deepEqual(sideEffects, []);
});

test('NativeResearchBridge.send still dispatches an unexpired binding', async () => {
  const binding = await makeResearchBinding('bridge_live_deadline', Date.now() + 120_000);
  const sideEffects: string[] = [];
  const authority = {
    resolve: async () => binding,
    prepare: async () => { sideEffects.push('prepare'); },
    admitted: async () => { sideEffects.push('admitted'); },
    admission: async () => null,
    stop: async () => {},
  } as unknown as NativeResearchAuthority;
  const conversation = (): RuntimeConversation => ({
    async dispatch() { sideEffects.push('conversation.dispatch'); return receipt; },
    async read() { return null; },
    async abort() {},
  });
  const bridge = new NativeResearchBridge(authority, conversation);
  const returned = await bridge.send(binding.selector);
  assert.equal(returned.submissionId, receipt.submissionId);
  assert.deepEqual(sideEffects, ['prepare', 'conversation.dispatch', 'admitted']);
});
