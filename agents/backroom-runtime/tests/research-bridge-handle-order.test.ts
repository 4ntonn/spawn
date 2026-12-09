import assert from 'node:assert/strict';
import test from 'node:test';
import {
  NATIVE_RESEARCH_NORMALIZATION, NATIVE_RESEARCH_OWNER, NATIVE_RESEARCH_PROTOCOL,
  nativeResearchConversation,
  type NativeResearchAuthority, type NativeResearchBinding, type NativeResearchSelector,
} from '../src/native-research-contract.ts';
import { canonicalJson, sha256 } from '../src/contracts.ts';
import type { RuntimeConversation } from '../src/bridge.ts';
import { NativeResearchBridge } from '../src/research-bridge.ts';

const selector: NativeResearchSelector = {
  owner_id: 'native_owner',
  project_id: 'native_project',
  run_id: 'native_run_handle_order',
};

async function makeValidBinding(): Promise<NativeResearchBinding> {
  const basis = {
    version: 'spawn.native-research-binding.v2' as const,
    selector,
    binding_ref: 'original_research_handle',
    owner_hash: await sha256('owner'),
    conversation_id: nativeResearchConversation(selector),
    delivery_key: 'original_delivery_handle',
    protocol: NATIVE_RESEARCH_PROTOCOL,
    runtime_owner: NATIVE_RESEARCH_OWNER,
    normalization_version: NATIVE_RESEARCH_NORMALIZATION,
    transport: 'synthetic_native' as const,
    system_instructions: 'Use only supplied source.',
    message: 'Check ledger.',
    date_label: 'Thu, Jan 1, 1970',
    max_output_tokens: 2048,
    deadline_ms: Date.now() + 120_000,
  };
  return {
    ...basis,
    binding_hash: await sha256(canonicalJson(basis)),
    wire_sha256: await sha256('retained wire'),
  };
}

test('NativeResearchBridge rejects array-shaped conversation handles with NATIVE_RESEARCH_CONVERSATION_UNAVAILABLE', async () => {
  const binding = await makeValidBinding();
  const arrayHandle = Object.assign([], {
    dispatch: async () => ({ uid: 'uid_1', submissionId: 'sub_1', acceptedAt: '2026-12-01T00:00:00.000Z' }),
    read: async () => ({}),
    abort: async () => {},
  });
  const authority = {
    resolve: async () => binding,
    prepare: async () => {},
    admitted: async () => {},
    admission: async () => ({ uid: 'uid_1', submissionId: 'sub_1', acceptedAt: '2026-12-01T00:00:00.000Z' }),
    stop: async () => {},
  } as unknown as NativeResearchAuthority;

  const bridge = new NativeResearchBridge(authority, () => arrayHandle as unknown as RuntimeConversation);
  await assert.rejects(bridge.send(selector), /NATIVE_RESEARCH_CONVERSATION_UNAVAILABLE/);
  await assert.rejects(bridge.read(selector), /NATIVE_RESEARCH_CONVERSATION_UNAVAILABLE/);
  await assert.rejects(bridge.abort(selector), /NATIVE_RESEARCH_CONVERSATION_UNAVAILABLE/);
});

test('NativeResearchBridge validates the conversation handle before prepare on send, but still stops the run on abort', async () => {
  const binding = await makeValidBinding();
  const calls: string[] = [];
  const authority = {
    resolve: async (_sel: NativeResearchSelector, op: string) => {
      calls.push(`resolve:${op}`);
      return binding;
    },
    prepare: async () => { calls.push('prepare'); },
    admitted: async () => { calls.push('admitted'); },
    admission: async () => ({ uid: 'uid_1', submissionId: 'sub_1', acceptedAt: '2026-12-01T00:00:00.000Z' }),
    stop: async () => { calls.push('stop'); },
  } as unknown as NativeResearchAuthority;

  const brokenBridge = new NativeResearchBridge(authority, () => ({}) as unknown as RuntimeConversation);
  await assert.rejects(brokenBridge.send(selector), /NATIVE_RESEARCH_CONVERSATION_UNAVAILABLE/);
  await assert.rejects(brokenBridge.abort(selector), /NATIVE_RESEARCH_CONVERSATION_UNAVAILABLE/);

  assert.deepEqual(calls, [
    'resolve:dispatch',
    'resolve:abort',
    'stop',
  ]);
});
