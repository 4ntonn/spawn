import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { keyedSubmissionId, recoverFlueAdmission } from '../src/admission-recovery.ts';

const agent = 'spawn-native-research-v2';
const acceptedAt = '2026-12-01T00:00:00.000Z';

async function fixture(conversationId: string) {
  const intent = { binding_ref: 'binding', binding_hash: `sha256:${'a'.repeat(64)}`,
    conversation_id: conversationId, delivery_key: 'delivery' };
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE flue_agent_submissions (submission_id TEXT PRIMARY KEY, kind TEXT, payload TEXT, accepted_at INTEGER, canonical_ready_at INTEGER)');
  const submissionId = await keyedSubmissionId(agent, intent);
  const input = { kind: 'dispatch', submissionId, agent, id: conversationId,
    initialData: { binding_ref: intent.binding_ref, binding_hash: intent.binding_hash }, acceptedAt };
  db.prepare('INSERT INTO flue_agent_submissions VALUES (?, ?, ?, ?, ?)')
    .run(submissionId, 'dispatch', JSON.stringify(input), Date.parse(acceptedAt), Date.parse(acceptedAt));
  const sql = { exec(query: string, ...params: string[]) {
    return db.prepare(query).all(...params);
  } } as unknown as Pick<SqlStorage, 'exec'>;
  const info = async () => ({ exists: true, uid: 'original' });
  return { db, intent, sql, info, submissionId };
}

test('read-only Flue lookup recovers a native research admission', async () => {
  const f = await fixture('spawn-research-v2~owner-1~project-1~run-1');
  try {
    assert.deepEqual(await recoverFlueAdmission(agent, f.sql, f.intent, f.info), {
      submissionId: f.submissionId, acceptedAt, uid: 'original', deduplicated: true,
    });
  } finally { f.db.close(); }
});

test('read-only Flue lookup still refuses malformed research conversations', async () => {
  for (const conversationId of [
    'spawn-research-v2~owner-1~project-1',
    'spawn-research-v2~owner-1~project-1~run-1~extra',
    'spawn-research-v2~~project-1~run-1',
    'spawn-research-v2~owner 1~project-1~run-1',
  ]) {
    const f = await fixture(conversationId);
    try {
      await assert.rejects(recoverFlueAdmission(agent, f.sql, f.intent, f.info));
    } finally { f.db.close(); }
  }
});
