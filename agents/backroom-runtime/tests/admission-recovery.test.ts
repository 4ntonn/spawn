import assert from 'node:assert/strict';
import test from 'node:test';
import { keyedSubmissionId, recoverFlueAdmission } from '../src/admission-recovery.ts';

const intent = {
  binding_ref: 'binding-1',
  binding_hash: `sha256:${'a'.repeat(64)}`,
  conversation_id: 'conversation-1',
  delivery_key: 'delivery-1',
};
const acceptedAt = '2026-12-15T00:00:00.000Z';
const acceptedMs = Date.parse(acceptedAt);

async function recover(canonicalReadyAt: number) {
  const submissionId = await keyedSubmissionId('agent-1', intent);
  const payload = JSON.stringify({
    kind: 'dispatch',
    submissionId,
    agent: 'agent-1',
    id: intent.conversation_id,
    initialData: { binding_ref: intent.binding_ref, binding_hash: intent.binding_hash },
    acceptedAt,
  });
  const sql = {
    exec: () => [{ kind: 'dispatch', payload, accepted_at: acceptedMs, canonical_ready_at: canonicalReadyAt }],
  };
  return recoverFlueAdmission('agent-1', sql as never, intent, async () => ({ exists: true, uid: 'uid-1' }));
}

test('a canonical-ready time before acceptance is not a receipt', async () => {
  await assert.rejects(recover(acceptedMs - 1), /NATIVE_ADMISSION_RECOVERY_MISMATCH/);
  const receipt = await recover(acceptedMs);
  assert.equal(receipt?.acceptedAt, acceptedAt);
  assert.equal(receipt?.deduplicated, true);
});
