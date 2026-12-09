import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { NativeRuntimeBridge, type RuntimeConversation } from '../src/bridge.ts';
import type { AcceptedWorkPreference, NativeAuthority } from '../src/contracts.ts';
import { fixtureBinding } from './native-fixture.ts';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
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
const receipt = { submissionId: 'sub_1', acceptedAt: '2026-12-01T00:00:00.000Z', uid: 'uid_1' };

async function preferenceBridge(readPreferenceAdmission: NonNullable<NativeAuthority['readPreferenceAdmission']>) {
  const binding = await fixtureBinding('bridge_read_post_pref', { work_preference: pin });
  const calls: string[] = [];
  const ordinary = () => { throw new Error('unexpected ordinary authority call'); };
  const authority: NativeAuthority = {
    resolveWork: async () => binding,
    prepareDispatch: ordinary,
    recordAdmission: async () => {},
    readAdmission: ordinary,
    resolveConversation: ordinary,
    executeModel: ordinary,
    executeTool: ordinary,
    stop: ordinary,
    readPreferenceAdmission,
  };
  const conversation = (): RuntimeConversation => ({
    async dispatch() { throw new Error('unexpected dispatch'); },
    async read(id) { calls.push(`conv.read:${id}`); return { submissionId: id, body: 'transcript' }; },
    async abort() { calls.push('conv.abort'); },
  });
  return { bridge: new NativeRuntimeBridge(authority, conversation), binding, calls };
}

test('NativeRuntimeBridge.read reports null or undefined post-read preference admission as NATIVE_ADMISSION_NOT_RECORDED', async () => {
  for (const missing of [null, undefined]) {
    let checkCount = 0;
    const { bridge, binding, calls } = await preferenceBridge(async () => {
      checkCount++;
      return checkCount === 1 ? receipt : missing;
    });
    await assert.rejects(bridge.read(binding.binding_ref, receipt.submissionId), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, 'NATIVE_ADMISSION_NOT_RECORDED');
      return true;
    });
    assert.equal(checkCount, 2);
    assert.deepEqual(calls, ['conv.read:sub_1']);
  }
});

test('NativeRuntimeBridge.read isolates intent and pin across pre-read and post-read preference admission checks', async () => {
  let checkCount = 0;
  const seenChildIds: string[] = [];
  const seenRefs: string[] = [];
  const { bridge, binding } = await preferenceBridge(async (intent, selected) => {
    checkCount++;
    seenRefs.push(intent.binding_ref);
    seenChildIds.push(selected.childId);
    if (checkCount === 1) {
      (intent as { binding_ref: string }).binding_ref = 'mutated-ref';
      (selected as { childId: string }).childId = 'mutated-child';
    }
    return receipt;
  });
  const output = await bridge.read(binding.binding_ref, receipt.submissionId);
  assert.deepEqual(output, { submissionId: 'sub_1', body: 'transcript' });
  assert.deepEqual(seenRefs, [binding.binding_ref, binding.binding_ref]);
  assert.deepEqual(seenChildIds, ['child', 'child']);
});
