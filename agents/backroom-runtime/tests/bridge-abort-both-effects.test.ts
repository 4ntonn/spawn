import assert from 'node:assert/strict';
import test from 'node:test';
import { NativeRuntimeBridge, type RuntimeConversation } from '../src/bridge.ts';
import type { NativeAuthority } from '../src/contracts.ts';
import { canonicalJson, sha256 } from '../src/contracts.ts';
import {
  NATIVE_RESEARCH_NORMALIZATION, NATIVE_RESEARCH_OWNER, NATIVE_RESEARCH_PROTOCOL,
  nativeResearchConversation, type NativeResearchAuthority,
} from '../src/native-research-contract.ts';
import { NativeResearchBridge } from '../src/research-bridge.ts';
import { fixtureBinding } from './native-fixture.ts';

// Abort has two effects: stop the native run and abort the conversation.
// Either one failing must not skip the other, or a live funded conversation
// keeps running because the stop call happened to throw first.
test('NativeRuntimeBridge.abort still aborts the conversation when native stop throws', async () => {
  const binding = await fixtureBinding('abort_both');
  const calls: string[] = [];
  const native = {
    resolveWork: async () => binding,
    prepareDispatch: async () => {}, recordAdmission: async () => {},
    readAdmission: async () => null, resolveConversation: async () => null,
    executeModel: async () => null, executeTool: async () => null,
    stop: async () => { calls.push('stop'); throw new Error('NATIVE_STOP_FAILED'); },
  } as unknown as NativeAuthority;
  const conversation: RuntimeConversation = {
    dispatch: async () => ({ submissionId: 'sub_1', acceptedAt: '2026-11-12T00:00:00.000Z', uid: 'uid_1' }),
    read: async () => ({}),
    abort: async () => { calls.push('conv.abort'); },
  };
  const bridge = new NativeRuntimeBridge(native, () => conversation);
  await assert.rejects(bridge.abort(binding.binding_ref), /NATIVE_STOP_FAILED/);
  assert.deepEqual(calls, ['stop', 'conv.abort']);
});

test('NativeResearchBridge.abort still aborts the conversation when native stop throws', async () => {
  const selector = { owner_id: 'native_owner', project_id: 'native_project', run_id: 'native_run' };
  const basis = {
    version: 'spawn.native-research-binding.v2' as const, selector,
    binding_ref: 'original_research', owner_hash: await sha256('owner'),
    conversation_id: nativeResearchConversation(selector), delivery_key: 'original_delivery',
    protocol: NATIVE_RESEARCH_PROTOCOL, runtime_owner: NATIVE_RESEARCH_OWNER,
    normalization_version: NATIVE_RESEARCH_NORMALIZATION, transport: 'synthetic_native' as const,
    system_instructions: 'Use only supplied source.', message: 'Check ledger.',
    date_label: 'Thu, Jan 1, 1970', max_output_tokens: 2048,
    deadline_ms: Date.now() + 120_000,
  };
  const binding = { ...basis, binding_hash: await sha256(canonicalJson(basis)),
    wire_sha256: await sha256('retained wire') };
  const calls: string[] = [];
  const native = {
    resolve: async () => binding, resolveConversation: async () => binding,
    prepare: async () => {}, admitted: async () => {}, admission: async () => null,
    executeModel: async () => { throw new Error('unused'); },
    stop: async () => { calls.push('stop'); throw new Error('NATIVE_RESEARCH_STOP_FAILED'); },
  } as unknown as NativeResearchAuthority;
  const conversation: RuntimeConversation = {
    dispatch: async () => ({ submissionId: 'sub_1', acceptedAt: '2026-11-12T00:00:00.000Z', uid: 'uid_1' }),
    read: async () => ({}),
    abort: async () => { calls.push('conv.abort'); },
  };
  const bridge = new NativeResearchBridge(native, () => conversation);
  await assert.rejects(bridge.abort(selector), /NATIVE_RESEARCH_STOP_FAILED/);
  assert.deepEqual(calls, ['stop', 'conv.abort']);
});
