import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { NativeRuntimeBridge, type RuntimeConversation } from '../src/bridge.ts';
import { NativeResearchBridge } from '../src/research-bridge.ts';
import { canonicalJson, sha256, type AcceptedWorkPreference, type NativeAuthority } from '../src/contracts.ts';
import {
  NATIVE_RESEARCH_NORMALIZATION, NATIVE_RESEARCH_OWNER, NATIVE_RESEARCH_PROTOCOL,
  nativeResearchConversation,
  type NativeResearchAuthority, type NativeResearchBinding, type NativeResearchSelector,
} from '../src/native-research-contract.ts';
import { fixtureBinding } from './native-fixture.ts';

async function makeValidResearchBinding(runId: string): Promise<NativeResearchBinding> {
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
    deadline_ms: Date.now() + 120_000,
  };
  return {
    ...basis,
    binding_hash: await sha256(canonicalJson(basis)),
    wire_sha256: await sha256('retained wire'),
  };
}

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const receipt = { submissionId: 'sub_iso_1', acceptedAt: '2026-12-01T00:00:00.000Z', uid: 'uid_iso_1' };

const pin: AcceptedWorkPreference = {
  version: 'spawn.accepted-work-preference.v1',
  selectionId: 'preference',
  releaseId: 'release',
  operationId: 'delivery',
  source: { ownerId: 'source', projectId: 'project', roomId: hash('room') },
  recipient: { ownerId: 'recipient', projectId: 'other-project', audienceId: 'reviewers' },
  childId: 'child',
  manifestSha256: hash('manifest'),
  revisionBindingDigest: hash('blinded-record'),
  objectSha256: hash('Use numbered written handoffs'),
  acceptedRevision: hash('verified-local-revision'),
  reviewReceipt: hash('review'),
  acceptanceReceipt: hash('local-acceptance'),
  authorityReceipt: hash('authority'),
};

test('NativeRuntimeBridge.send isolates intent across prepareDispatch, conversation.dispatch, and recordAdmission', async () => {
  const binding = await fixtureBinding('bridge_send_iso_1');
  let dispatchedInitialHash = '';
  let dispatchedKey = '';
  let recordedHash = '';
  let recordedKey = '';
  let expectedHash = '';
  let expectedKey = '';

  const authority: NativeAuthority = {
    resolveWork: async () => binding,
    prepareDispatch: async (intent) => {
      expectedHash = intent.binding_hash;
      expectedKey = intent.delivery_key;
      (intent as { binding_hash: string }).binding_hash = 'tampered-hash';
      (intent as { delivery_key: string }).delivery_key = 'tampered-key';
    },
    recordAdmission: async (intent, rec) => {
      recordedHash = intent.binding_hash;
      recordedKey = intent.delivery_key;
      (rec as { submissionId: string }).submissionId = 'tampered-submission';
    },
    readAdmission: async () => null,
    resolveConversation: async () => binding,
    executeModel: async () => { throw new Error('unused'); },
    executeTool: async () => { throw new Error('unused'); },
    stop: async () => {},
  };

  const conversation = (): RuntimeConversation => ({
    async dispatch(input) {
      dispatchedInitialHash = (input.initialData as { binding_hash: string }).binding_hash;
      dispatchedKey = input.idempotencyKey;
      return receipt;
    },
    async read() { return null; },
    async abort() {},
  });

  const bridge = new NativeRuntimeBridge(authority, conversation);
  const returned = await bridge.send(binding.binding_ref);
  assert.equal(dispatchedInitialHash, expectedHash);
  assert.equal(dispatchedKey, expectedKey);
  assert.equal(recordedHash, expectedHash);
  assert.equal(recordedKey, expectedKey);
  assert.equal(returned.submissionId, receipt.submissionId);
});

test('NativeRuntimeBridge.send isolates intent and work_preference across preparePreferenceDispatch and recordAdmission', async () => {
  const binding = await fixtureBinding('bridge_send_iso_pref', { work_preference: pin });
  let expectedRef = '';
  let recordedRef = '';
  let dispatchedChildId = '';

  const authority: NativeAuthority = {
    resolveWork: async () => binding,
    prepareDispatch: async () => { throw new Error('unexpected ordinary prepare'); },
    preparePreferenceDispatch: async (intent, selected) => {
      expectedRef = intent.binding_ref;
      (intent as { binding_ref: string }).binding_ref = 'tampered-ref';
      (selected as { childId: string }).childId = 'tampered-child';
      return 'Use numbered written handoffs';
    },
    recordAdmission: async (intent) => {
      recordedRef = intent.binding_ref;
    },
    readAdmission: async () => null,
    resolveConversation: async () => binding,
    executeModel: async () => { throw new Error('unused'); },
    executeTool: async () => { throw new Error('unused'); },
    stop: async () => {},
  };

  const conversation = (): RuntimeConversation => ({
    async dispatch(input) {
      dispatchedChildId = (input.initialData as { work_preference: AcceptedWorkPreference }).work_preference.childId;
      return receipt;
    },
    async read() { return null; },
    async abort() {},
  });

  const bridge = new NativeRuntimeBridge(authority, conversation);
  await bridge.send(binding.binding_ref);
  assert.equal(recordedRef, expectedRef);
  assert.equal(dispatchedChildId, 'child');
});

test('NativeResearchBridge.send isolates intent and selector across prepare and admitted', async () => {
  const binding = await makeValidResearchBinding('bridge_research_send_iso');
  let recordedHash = '';
  let recordedRunId = '';

  const authority = {
    resolve: async () => binding,
    prepare: async (intent: { binding_hash: string; selector: { run_id: string } }) => {
      intent.binding_hash = 'tampered-research-hash';
      intent.selector.run_id = 'tampered-run';
    },
    admitted: async (intent: { binding_hash: string; selector: { run_id: string } }, rec: { submissionId: string }) => {
      recordedHash = intent.binding_hash;
      recordedRunId = intent.selector.run_id;
      rec.submissionId = 'tampered-research-submission';
    },
    admission: async () => null,
    stop: async () => {},
  } as unknown as NativeResearchAuthority;

  const conversation = (): RuntimeConversation => ({
    async dispatch() { return receipt; },
    async read() { return null; },
    async abort() {},
  });

  const bridge = new NativeResearchBridge(authority, conversation);
  const returned = await bridge.send(binding.selector);
  assert.equal(recordedHash, binding.binding_hash);
  assert.equal(recordedRunId, binding.selector.run_id);
  assert.equal(returned.submissionId, receipt.submissionId);
});

test('NativeResearchBridge normalizes revoked-proxy selector to NATIVE_RESEARCH_SELECTOR_INVALID while preserving NATIVE_JSON_* errors', async () => {
  const authority = {
    resolve: async () => { throw new Error('unexpected resolve'); },
    prepare: async () => {},
    admitted: async () => {},
    admission: async () => null,
    stop: async () => {},
  } as unknown as NativeResearchAuthority;
  const conversation = (): RuntimeConversation => ({
    async dispatch() { return receipt; },
    async read() { return null; },
    async abort() {},
  });
  const bridge = new NativeResearchBridge(authority, conversation);

  const { proxy: revokedSelector, revoke } = Proxy.revocable({}, {});
  revoke();
  const throwingTrapSelector = new Proxy({}, {
    getPrototypeOf() {
      throw new Error('trap boom');
    },
  });

  for (const bad of [
    revokedSelector,
    throwingTrapSelector,
    { owner_id: 'owner', project_id: 'project', run_id: undefined },
  ]) {
    await assert.rejects(
      bridge.send(bad as NativeResearchSelector),
      (error: unknown) => error instanceof Error && error.message === 'NATIVE_RESEARCH_SELECTOR_INVALID',
    );
  }
  await assert.rejects(
    bridge.send({ owner_id: 'owner', project_id: 'project', run_id: Number.NaN } as unknown as NativeResearchSelector),
    /NATIVE_JSON_NUMBER/,
  );
});

test('NativeRuntimeBridge and NativeResearchBridge fail closed on revoked proxy authority or conversation handles', async () => {
  const { proxy: revokedAuth, revoke: revokeAuth } = Proxy.revocable({}, {});
  revokeAuth();
  assert.throws(
    () => new NativeRuntimeBridge(revokedAuth as never, () => ({}) as never),
    /NATIVE_AUTHORITY_UNAVAILABLE/,
  );
  assert.throws(
    () => new NativeResearchBridge(revokedAuth as never, () => ({}) as never),
    /NATIVE_RESEARCH_AUTHORITY_UNAVAILABLE/,
  );

  const { proxy: revokedConv, revoke: revokeConv } = Proxy.revocable({}, {});
  revokeConv();
  const binding = await fixtureBinding('bridge_revoked_conv');
  const runtimeBridge = new NativeRuntimeBridge(
    {
      resolveWork: async () => binding,
      prepareDispatch: async () => {},
      recordAdmission: async () => {},
      readAdmission: async () => null,
      resolveConversation: async () => binding,
      executeModel: async () => { throw new Error('unused'); },
      executeTool: async () => { throw new Error('unused'); },
      stop: async () => {},
    },
    () => revokedConv as never,
  );
  await assert.rejects(
    () => runtimeBridge.send(binding.binding_ref),
    /NATIVE_CONVERSATION_UNAVAILABLE/,
  );
});

test('NativeRuntimeBridge and NativeResearchBridge normalize conversation failures and preserve native errors', async () => {
  const { proxy: revokedFn, revoke } = Proxy.revocable(
    () => { throw new Error('must not be called'); },
    {},
  );
  revoke();
  // A revoked proxy function still reports typeof 'function', so the
  // constructor accepts it; opening it must fail closed instead.
  assert.equal(typeof revokedFn, 'function');

  const binding = await fixtureBinding('bridge_revoked_conv');
  const runtimeBridgeWith = (open: () => RuntimeConversation) => new NativeRuntimeBridge(
    {
      resolveWork: async () => binding,
      prepareDispatch: async () => {},
      recordAdmission: async () => {},
      readAdmission: async () => null,
      resolveConversation: async () => binding,
      executeModel: async () => { throw new Error('unused'); },
      executeTool: async () => { throw new Error('unused'); },
      stop: async () => {},
    },
    open,
  );
  const runtimeBridge = runtimeBridgeWith(revokedFn);
  await assert.rejects(
    () => runtimeBridge.send(binding.binding_ref),
    /NATIVE_CONVERSATION_UNAVAILABLE/,
  );
  await assert.rejects(
    () => runtimeBridge.abort(binding.binding_ref),
    /NATIVE_CONVERSATION_UNAVAILABLE/,
  );

  const researchBinding = await makeValidResearchBinding('revoked_conv_fn');
  const researchBridgeWith = (open: () => RuntimeConversation) => new NativeResearchBridge(
    {
      resolve: async () => researchBinding,
      prepare: async () => {},
      admitted: async () => {},
      admission: async () => null,
      stop: async () => {},
    } as unknown as NativeResearchAuthority,
    open,
  );
  const researchBridge = researchBridgeWith(revokedFn);
  await assert.rejects(
    () => researchBridge.send(researchBinding.selector),
    /NATIVE_RESEARCH_CONVERSATION_UNAVAILABLE/,
  );

  const nativeError = new Error('NATIVE_PROVIDER_UNAVAILABLE');
  const malformed = Object.assign(new Error(), { message: 503 });
  for (const failure of [malformed, nativeError]) {
    const open = () => { throw failure; };
    await assert.rejects(runtimeBridgeWith(open).send(binding.binding_ref),
      (error: unknown) => failure === nativeError ? error === nativeError
        : error instanceof Error && error.message === 'NATIVE_CONVERSATION_UNAVAILABLE');
    await assert.rejects(researchBridgeWith(open).send(researchBinding.selector),
      (error: unknown) => failure === nativeError ? error === nativeError
        : error instanceof Error && error.message === 'NATIVE_RESEARCH_CONVERSATION_UNAVAILABLE');
  }
});

test('NativeRuntimeBridge invokes preference RPC stubs via Reflect.apply without looking up .call', async () => {
  const binding = await fixtureBinding('bridge_rpc_stub_pref', { work_preference: pin });
  // Mimic Cloudflare Workers RPC method stubs, where accessing `.call` triggers a remote
  // property lookup instead of Function.prototype.call.
  const makeRpcStub = <T extends (...args: never[]) => unknown>(fn: T): T =>
    new Proxy(fn, {
      get(_target, prop) {
        if (prop === 'call') {
          throw new Error('The RPC receiver does not implement the method "call".');
        }
        return Reflect.get(_target, prop);
      },
    });

  let prepareReads = 0;
  let readAdmissionReads = 0;
  const authority: NativeAuthority = {
    resolveWork: async () => binding,
    prepareDispatch: async () => { throw new Error('unexpected ordinary prepare'); },
    get preparePreferenceDispatch() {
      prepareReads += 1;
      return makeRpcStub(async () => 'Use numbered written handoffs');
    },
    recordAdmission: async () => {},
    readAdmission: async () => null,
    get readPreferenceAdmission() {
      readAdmissionReads += 1;
      return makeRpcStub(async () => receipt);
    },
    resolveConversation: async () => binding,
    executeModel: async () => { throw new Error('unused'); },
    executeTool: async () => { throw new Error('unused'); },
    stop: async () => {},
  };

  const conversation = (): RuntimeConversation => ({
    async dispatch() { return receipt; },
    async read() { return { text: 'ok' }; },
    async abort() {},
  });

  const bridge = new NativeRuntimeBridge(authority, conversation);
  const sent = await bridge.send(binding.binding_ref);
  assert.equal(sent.submissionId, receipt.submissionId);
  assert.equal(prepareReads, 1);
  const output = await bridge.read(binding.binding_ref, receipt.submissionId);
  assert.deepEqual(output, { text: 'ok' });
  assert.equal(readAdmissionReads, 1);
});
