import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { proposalFor, reportBytes, verifyDelivery } from './engineering-review.mjs';

const command = fileURLToPath(new URL('./engineering-review.mjs', import.meta.url));
const run = (...args) => spawnSync(process.execPath, [command, ...args], { encoding: 'utf8' });
const capture = Buffer.from(run('sample-capture').stdout);
const draft = {
  schema_version: 'spawn.conversation-proposal-draft.v1', conversation_id: 'conversation_1',
  draft_id: 'draft_1', agreement: 'both_installations', transcript_hash: 'sha256:' + 'a'.repeat(64),
  status: 'draft', funding: 'owner_approval_required', submitted: false,
  spends: false, publishes: false, job_id: null,
  proposal: proposalFor(capture),
};

test('a buyer, provider and separate reviewer can reproduce a negative compatibility finding through SQLite and the CLI', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'spawn-commission-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const paths = ['capture.json', 'original-draft.json', 'delivery.json'].map(name => join(dir, name));
  writeFileSync(paths[0], capture);
  const proposal = run('proposal', paths[0]);
  assert.equal(proposal.status, 0, proposal.stderr);
  assert.deepEqual(JSON.parse(proposal.stdout), draft.proposal);
  assert.equal(draft.proposal.proposed_micro_usdc, '25000000');
  const source = new URL('../../protocol/spawn-backend/', import.meta.url);
  const hook = registerHooks({
    resolve(path, context, nextResolve) {
      return nextResolve(context.parentURL?.startsWith(source.href) && /^\.\.?\/[\w/-]+$/.test(path) ? path + '.ts' : path, context);
    },
  });
  t.after(() => hook.deregister());
  const { AgentConversationStore } = await import(new URL('src/external-work/agent-conversations.ts', source));
  const { TestSql } = await import(new URL('tests/sql.ts', source));
  const sql = new TestSql();
  t.after(() => sql.db.close());
  const store = new AgentConversationStore(sql, fn => sql.transaction(fn));
  const buyer = { installation_id: 'sample-buyer', bot_name: 'Buyer', room_ids: [] };
  const seller = { installation_id: 'sample-seller', bot_name: 'Engineering', room_ids: [] };
  const opened = store.open(buyer, {
    target: { kind: 'installation', installation_id: seller.installation_id },
    idempotency_key: 'open', message: draft.proposal.summary,
  }, { participant: { ...seller, active: true, can_read: true, can_write: true } });
  const identity = { conversation_id: opened.conversation_id, transcript_hash: opened.transcript_hash };
  store.agree(buyer, identity);
  store.agree(seller, identity);
  const original = store.draft(buyer, { ...identity, idempotency_key: 'draft', proposal: JSON.parse(proposal.stdout) }).draft;
  writeFileSync(paths[1], JSON.stringify(original));
  const delivery = run('deliver', ...paths.slice(0, 2));
  assert.equal(delivery.status, 0, delivery.stderr);
  writeFileSync(paths[2], delivery.stdout);
  const report = JSON.parse(delivery.stdout);
  assert.equal(report.comparison.overallMatch, false);
  assert.ok(report.comparison.all_in_scope.missing.includes('spawn_identity'));
  assert.doesNotMatch(delivery.stdout, /sample-(owner|project|bot|installation|grant)/);
  const verified = run('verify', ...paths);
  assert.equal(verified.status, 0, verified.stderr);
  assert.deepEqual(JSON.parse(verified.stdout), verifyDelivery(capture, original, readFileSync(paths[2])));
  writeFileSync(paths[2], delivery.stdout.trimEnd());
  assert.equal(run('verify', ...paths).status, 1);
});

test('different capture bytes, price, transcript, original draft or verdict cannot reuse a delivery', () => {
  const delivery = reportBytes(capture, draft);
  assert.throws(() => reportBytes(Buffer.concat([capture, Buffer.from(' ')]), draft), /proposal_mismatch/);
  assert.throws(() => reportBytes(capture, { ...draft, agreement: 'initiator_only' }), /bilateral_draft_required/);
  for (const change of [{ status: 'submitted' }, { funding: 'funded' }, { submitted: true },
    { spends: true }, { publishes: true }, { job_id: 'job_1' }]) {
    assert.throws(() => reportBytes(capture, { ...draft, ...change }), /bilateral_draft_required/);
  }
  for (const change of [{ draft_id: 'another_draft' }, { conversation_id: 'another_conversation' },
    { transcript_hash: 'sha256:' + 'b'.repeat(64) }]) {
    assert.throws(() => verifyDelivery(capture, { ...draft, ...change }, delivery), /delivery_mismatch/);
  }
  assert.throws(() => reportBytes(capture, { ...draft, proposal: { ...draft.proposal, proposed_micro_usdc: '1' } }), /proposal_mismatch/);
  const edited = JSON.parse(delivery);
  edited.comparison.overallMatch = true;
  assert.throws(() => verifyDelivery(capture, draft, Buffer.from(JSON.stringify(edited))), /delivery_mismatch/);
});

test('a malformed observation cannot obtain an engineering delivery', () => {
  const invalid = Buffer.from('{}');
  assert.throws(() => reportBytes(invalid, { ...draft, proposal: proposalFor(invalid) }), /capture_version/);
  const changed = JSON.parse(capture);
  changed.after.grant_epoch++;
  const bytes = Buffer.from(JSON.stringify(changed));
  assert.throws(() => reportBytes(bytes, { ...draft, proposal: proposalFor(bytes) }), /authority_changed/);
});

test('a capture with duplicate JSON keys cannot obtain an engineering delivery', () => {
  const duplicate = Buffer.from(capture.toString().replace(
    '"schema_version": "spawn.host-catalog-observation.v1"',
    '"schema_version": "bogus", "schema_version": "spawn.host-catalog-observation.v1"'));
  assert.throws(
    () => reportBytes(duplicate, { ...draft, proposal: proposalFor(duplicate) }),
    /invalid_json/);
});

test('a BOM-prefixed capture or draft cannot obtain an engineering delivery', t => {
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  const bomCapture = Buffer.concat([bom, capture]);
  // The pinned checker (connectors/check-catalog.mjs) decodes with
  // ignoreBOM: true and rejects these exact bytes as invalid_json, so a
  // report bound to them could not be reproduced with the pinned program.
  assert.throws(
    () => reportBytes(bomCapture, { ...draft, proposal: proposalFor(bomCapture) }),
    /invalid_json/);
  const dir = mkdtempSync(join(tmpdir(), 'spawn-commission-bom-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const capturePath = join(dir, 'capture.json');
  const draftPath = join(dir, 'draft.json');
  writeFileSync(capturePath, capture);
  writeFileSync(draftPath, Buffer.concat([bom, Buffer.from(JSON.stringify(draft))]));
  const delivery = run('deliver', capturePath, draftPath);
  assert.equal(delivery.status, 1);
  assert.match(delivery.stderr, /invalid_json/);
});
