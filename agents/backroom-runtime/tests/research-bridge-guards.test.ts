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
  run_id: 'native_run',
};

async function makeValidBinding(): Promise<NativeResearchBinding> {
  const basis = {
    version: 'spawn.native-research-binding.v2' as const,
    selector,
    binding_ref: 'original_research',
    owner_hash: await sha256('owner'),
    conversation_id: nativeResearchConversation(selector),
    delivery_key: 'original_delivery',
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

test('NativeResearchBridge constructor rejects invalid authority or conversation factory', () => {
  const noopConv = (() => ({
    dispatch: async () => ({ submissionId: 'sub_1', acceptedAt: '2026-12-01T00:00:00.000Z' }),
    read: async () => ({}),
    abort: async () => {},
  })) as unknown as (id: string) => RuntimeConversation;

  const validAuthority = {
    resolve: async () => ({}),
    prepare: async () => {},
    admitted: async () => {},
    admission: async () => null,
    stop: async () => {},
  } as unknown as NativeResearchAuthority;

  for (const badAuth of [null, undefined, [], 'auth', {}, { resolve: async () => ({}) }]) {
    assert.throws(
      () => new NativeResearchBridge(badAuth as unknown as NativeResearchAuthority, noopConv),
      /NATIVE_RESEARCH_AUTHORITY_UNAVAILABLE/,
    );
  }

  for (const badConv of [null, undefined, {}, 'conv']) {
    assert.throws(
      () => new NativeResearchBridge(validAuthority, badConv as unknown as (id: string) => RuntimeConversation),
      /NATIVE_RESEARCH_CONVERSATION_UNAVAILABLE/,
    );
  }
});

test('NativeResearchBridge send, read, and abort fail closed when conversation factory returns an incomplete handle', async () => {
  const binding = await makeValidBinding();
  const sideEffects: string[] = [];
  const authority = {
    resolve: async () => binding,
    prepare: async () => { sideEffects.push('prepare'); },
    admitted: async () => {},
    admission: async () => ({ uid: 'uid_1', submissionId: 'sub_1', acceptedAt: '2026-12-01T00:00:00.000Z' }),
    stop: async () => { sideEffects.push('stop'); },
  } as unknown as NativeResearchAuthority;

  for (const badHandle of [null, undefined, {}, { dispatch: async () => ({}) }]) {
    const bridge = new NativeResearchBridge(authority, () => badHandle as unknown as RuntimeConversation);
    await assert.rejects(bridge.send(selector), /NATIVE_RESEARCH_CONVERSATION_UNAVAILABLE/);
    await assert.rejects(bridge.read(selector), /NATIVE_RESEARCH_CONVERSATION_UNAVAILABLE/);
    await assert.rejects(bridge.abort(selector), /NATIVE_RESEARCH_CONVERSATION_UNAVAILABLE/);
  }
  // send refuses before prepare; abort still attempts the native stop for
  // every incomplete handle instead of skipping it.
  assert.deepEqual(sideEffects, ['stop', 'stop', 'stop', 'stop']);
});

test('NativeResearchBridge abort surfaces the native stop failure when handle and stop both fail', async () => {
  const binding = await makeValidBinding();
  const calls: string[] = [];
  const authority = {
    resolve: async () => binding,
    prepare: async () => {},
    admitted: async () => {},
    admission: async () => ({ uid: 'uid_1', submissionId: 'sub_1', acceptedAt: '2026-12-01T00:00:00.000Z' }),
    stop: async () => { calls.push('stop'); throw new Error('NATIVE_RESEARCH_STOP_FAILED'); },
  } as unknown as NativeResearchAuthority;

  const badHandleBridge = new NativeResearchBridge(authority, () => null as unknown as RuntimeConversation);
  await assert.rejects(badHandleBridge.abort(selector), /NATIVE_RESEARCH_STOP_FAILED/);
  assert.deepEqual(calls, ['stop']);

  const abortingBridge = new NativeResearchBridge(authority, () => ({
    dispatch: async () => ({ submissionId: 'sub_1', acceptedAt: '2026-12-01T00:00:00.000Z' }),
    read: async () => ({}),
    abort: async () => { calls.push('abort'); throw new Error('CONVERSATION_ABORT_FAILED'); },
  }) as unknown as RuntimeConversation);
  await assert.rejects(abortingBridge.abort(selector), /NATIVE_RESEARCH_STOP_FAILED/);
  assert.deepEqual(calls, ['stop', 'stop', 'abort']);
});
