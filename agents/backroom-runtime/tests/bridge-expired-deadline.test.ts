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

test('runtime recovers a lost native acknowledgment after expiry with zero redispatch', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const binding = await fixtureBinding('expired_recovery', { deadline_ms: now + 1000 });
  let prepared = 0, dispatched = 0, recorded = 0, lookups = 0;
  let accepted = false;
  let admission: typeof receipt | null = null;
  const native = {
    resolveWork: async () => binding,
    prepareDispatch: async () => { prepared++; },
    recordAdmission: async () => {
      if (recorded++ === 0) throw new Error('ACK_LOST');
      admission = receipt;
    },
    readAdmission: async () => admission,
    stop: async () => {},
  } as unknown as NativeAuthority;
  const conversation = (): RuntimeConversation => ({
    dispatch: async () => { dispatched++; accepted = true; return receipt; },
    read: async () => 'original output', abort: async () => {},
  });
  const recover = async (intent: { binding_ref: string }) => {
    lookups++;
    assert.equal(intent.binding_ref, binding.binding_ref);
    return accepted ? receipt : null;
  };
  await assert.rejects(new NativeRuntimeBridge(native, conversation, recover).send(binding.binding_ref), /ACK_LOST/);
  now += 2000;
  const restarted = new NativeRuntimeBridge(native, conversation, recover);
  assert.deepEqual(await restarted.send(binding.binding_ref), receipt);
  assert.equal(await restarted.read(binding.binding_ref, receipt.submissionId), 'original output');
  assert.deepEqual(await restarted.send(binding.binding_ref), receipt);
  assert.deepEqual({ prepared, dispatched, recorded, lookups }, { prepared: 1, dispatched: 1, recorded: 2, lookups: 1 });
});

test('research recovers a lost native acknowledgment after expiry with zero redispatch', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const binding = await makeResearchBinding('expired_research_recovery', now + 1000);
  let prepared = 0, dispatched = 0, recorded = 0, lookups = 0;
  let accepted = false;
  let admission: typeof receipt | null = null;
  const native = {
    resolve: async () => binding,
    prepare: async () => { prepared++; },
    admitted: async () => { if (recorded++ === 0) throw new Error('ACK_LOST'); admission = receipt; },
    admission: async () => admission, stop: async () => {},
  } as unknown as NativeResearchAuthority;
  const conversation = (): RuntimeConversation => ({
    dispatch: async () => { dispatched++; accepted = true; return receipt; },
    read: async () => 'original output', abort: async () => {},
  });
  const recover = async (intent: { binding_hash: string }) => {
    lookups++;
    assert.equal(intent.binding_hash, binding.binding_hash);
    return accepted ? receipt : null;
  };
  await assert.rejects(new NativeResearchBridge(native, conversation, recover).send(binding.selector), /ACK_LOST/);
  now += 2000;
  const restarted = new NativeResearchBridge(native, conversation, recover);
  assert.deepEqual(await restarted.send(binding.selector), receipt);
  assert.equal(await restarted.read(binding.selector), 'original output');
  assert.deepEqual(await restarted.send(binding.selector), receipt);
  assert.deepEqual({ prepared, dispatched, recorded, lookups }, { prepared: 1, dispatched: 1, recorded: 2, lookups: 1 });
});

test('expiry during preparation refuses both fresh deliveries without dispatch', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const binding = await fixtureBinding('prepare_expiry', { deadline_ms: now + 1000 });
  const research = await makeResearchBinding('prepare_expiry', now + 1000);
  let dispatches = 0;
  const conversation = (): RuntimeConversation => ({
    dispatch: async () => { dispatches++; return receipt; }, read: async () => null, abort: async () => {},
  });
  const runtime = new NativeRuntimeBridge({
    resolveWork: async () => binding, prepareDispatch: async () => { now += 2000; },
    recordAdmission: async () => {}, readAdmission: async () => null, stop: async () => {},
  } as unknown as NativeAuthority, conversation, async () => null);
  await assert.rejects(runtime.send(binding.binding_ref), /NATIVE_MODEL_DEADLINE_EXCEEDED/);
  now -= 2000;
  const researchBridge = new NativeResearchBridge({
    resolve: async () => research, prepare: async () => { now += 2000; },
    admitted: async () => {}, admission: async () => null, stop: async () => {},
  } as unknown as NativeResearchAuthority, conversation, async () => null);
  await assert.rejects(researchBridge.send(research.selector), /NATIVE_RESEARCH_DEADLINE_EXCEEDED/);
  assert.equal(dispatches, 0);
});

test('an authority refusal cannot fall through to Flue receipt recovery', async () => {
  const binding = await fixtureBinding('recovery_authority_refusal', { deadline_ms: Date.now() - 1000 });
  let lookups = 0;
  const bridge = new NativeRuntimeBridge({
    resolveWork: async () => binding, prepareDispatch: async () => {}, recordAdmission: async () => {},
    readAdmission: async () => { throw new Error('NATIVE_AUTHORITY_REVOKED'); }, stop: async () => {},
  } as unknown as NativeAuthority, () => { throw new Error('must not open'); }, async () => { lookups++; return receipt; });
  await assert.rejects(bridge.send(binding.binding_ref), /NATIVE_AUTHORITY_REVOKED/);
  assert.equal(lookups, 0);
});
