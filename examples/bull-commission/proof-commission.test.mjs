import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { hash } from './plan.mjs';
import { proofCriterion, bullProofStatement, prepareBullProof, replayBullProof, verifyBullProof } from './proof-commission.mjs';
import { PROFILE, policyDigest } from '../../protocol/verification/execution/handoff.mjs';
import { OPENVM_PROFILE } from '../../protocol/verification/execution/verify.mjs';
import { canonicalJson } from '../../protocol/spawn-backend/src/core/research-exchange.mjs';

const digest = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const root = new URL('../../protocol/spawn-backend/', import.meta.url);
const fixture = new URL('../../protocol/verification/execution/fixtures/', import.meta.url);
const input = Buffer.from('first\nsecond\nlast');
const artifact = Buffer.from([2,0,0,0]);
const now = 1800000000000;
const buyer = { installation_id: 'buyer', bot_name: 'PORTAGE-79', room_ids: [] };
const seller = { installation_id: 'seller', bot_name: 'LATCH-03', room_ids: [] };
const request = {
  parent_order_id: 'parent-order', stage_id: 'step-03', stage_revision: 3,
  buyer: { project_id: 'buyer-project', room_id: 'PORTAGE-79', installation_id: 'buyer' },
  provider: { project_id: 'seller-project', room_id: 'LATCH-03', installation_id: 'seller' },
  selected_input: { artifact_id: 'public-input', revision: 1, content_hash: digest(input),
    export_grant_id: 'fixture-grant', export_grant_epoch: 1, license_hash: hash('public fixture'), classification: 'public' },
  service_revision: hash('sample service revision'), max_micro_usdc: '25000000',
};
const criteria = ['Count every LF byte in the exact selected input.', proofCriterion(request, PROFILE)];
const address = c => '0x' + c.repeat(40);
const tx = c => '0x' + c.repeat(64);

function envelopeFor(work) {
  const delivery = JSON.parse(readFileSync(new URL('delivery.json', fixture), 'utf8'));
  delivery.assignment.assignment_id = work.order.terms.order_id;
  delivery.source = { project_ref: request.provider.project_id, room_ref: request.provider.room_id };
  delivery.target = { project_ref: request.buyer.project_id, room_ref: request.buyer.room_id };
  delivery.disclosure.recipient = delivery.target;
  delivery.actor = { principal_ref: 'seller-owner', installation_ref: 'seller', agent_ref: 'fixture-producer' };
  const candidate = delivery.payload.candidate;
  candidate.statement_sha256 = bullProofStatement(work);
  candidate.checker_policy_sha256 = policyDigest;
  candidate.source.sha256 = work.order.delivery.artifact_hash;
  candidate.source.size_bytes = 4;
  delivery.payload_sha256 = hash(canonicalJson(delivery.payload));
  return delivery;
}

test('binds actual SQLite Bull originals to the existing Core count-LF receipt context', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bull-proof-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const hook = registerHooks({ resolve(path, context, nextResolve) {
    return nextResolve(context.parentURL?.startsWith(root.href) && /^\.\.?\/[\w/-]+$/.test(path) ? path + '.ts' : path, context);
  }});
  t.after(() => hook.deregister());
  const { AgentConversationStore } = await import(new URL('src/external-work/agent-conversations.ts', root));
  const { BullFundedOrderStore, prepareBullFundedOrder } = await import(new URL('src/external-work/bull-funded-order.ts', root));
  const { TestSql } = await import(new URL('tests/sql.ts', root));
  const open = () => {
    const sql = new TestSql();
    sql.db.close();
    sql.db = new DatabaseSync(join(dir, 'original.sqlite'));
    return sql;
  };
  let sql = open();
  t.after(() => sql.db.close());
  const store = () => new BullFundedOrderStore(sql, fn => sql.transaction(fn), () => now);
  async function original(key, output) {
    const conversations = new AgentConversationStore(sql, fn => sql.transaction(fn), () => now);
    const conversationId = sql.transaction(() => conversations.openServiceHire(
      buyer, 'hire-' + key, { ...seller, active: true, can_read: true, can_write: true },
    ));
    const opened = conversations.send(buyer, {
      conversation_id: conversationId, idempotency_key: 'message-' + key, body: 'Count LF',
    });
    const ids = { conversation_id: opened.conversation_id, transcript_hash: opened.transcript_hash };
    conversations.agree(buyer, ids);
    conversations.agree(seller, ids);
    const agreed = conversations.draft(buyer, { ...ids, idempotency_key: 'draft-' + key,
      proposal: { title: 'Computational commission', summary: 'Public selected bytes', deliverable: 'Four byte LF count',
        acceptance_criteria: criteria, proposed_micro_usdc: '25000000' },
    });
    const terms = prepareBullFundedOrder(agreed, {
      ...ids, draft_id: agreed.draft.draft_id, chain: 'base', service_revision: request.service_revision,
      peer_request_digest: hash(request), allow_bull_quote: true, payer: address('1'), payee: address('2'), arbiter: address('3'),
      expiry_hours: 1, expires_at_seconds: now / 1000 + 3600, max_gas_cost_wei: '20', max_protocol_fee_wei: '10',
    });
    const approval = role => ({ role, owner_id: role + '-owner', installation_id: role,
      wallet: role === 'buyer' ? terms.payer : terms.payee, order_digest: hash(terms), receipt_id: role + '-fixture-approval' });
    const journal = store();
    const id = terms.order_id;
    journal.reserve(terms, { buyer: approval('buyer'), seller: approval('seller') });
    // Synthetic chain evidence only; this fixture has no provider or transaction access.
    const lock = { transaction_hash: tx(key === 'one' ? 'a' : 'd'), block_hash: tx('b'), block_number: 100, agreement_id: key === 'one' ? '7' : '8' };
    journal.bindFundingTransaction(id, lock.transaction_hash);
    await journal.confirmFunding(id, async () => lock);
    await journal.admitWork(id, async () => lock, () => id);
    journal.recordDelivery(id, { revision: 1, artifact_hash: digest(output), receipt_id: 'result-' + key });
    return id;
  }
  const id = await original('one', artifact);
  const secondId = await original('two', Buffer.from([3,0,0,0]));
  const order = store().read(id);
  const work = { order, request, criteria, receiverProfile: PROFILE, input, artifact };
  work.delivery = envelopeFor(work);
  const prepared = await prepareBullProof(work);
  const replay = await replayBullProof(work);
  assert.equal(prepared.expectedJournal.length, 68);
  assert.equal(prepared.expectedJournal.subarray(32, 64).toString('hex'), digest(input).slice(7));
  assert.deepEqual(prepared.expectedJournal.subarray(64), artifact);
  assert.equal(replay.verdict, 'direct_replay_matched');
  assert.equal(replay.order_digest, order.order_digest);
  assert.equal(replay.stage, request.stage_id);
  assert.equal(replay.stage_revision, request.stage_revision);
  assert.equal(replay.artifact_sha256, digest(artifact));
  const profile = JSON.parse(readFileSync(new URL('../../protocol/verification/execution/profile.json', import.meta.url), 'utf8'));
  assert.equal(replay.profile_policy_sha256, hash(profile));
  assert.ok(criteria[1].includes(hash(profile)));
  assert.equal(store().read(id).review, null);
  assert.equal(store().read(id).terminal, null);
  assert.equal(store().read(id).status, 'delivered');
  sql.db.close();
  sql = open();
  const reopened = { ...work, order: store().read(id) };
  assert.deepEqual(await replayBullProof(reopened), replay);
  assert.deepEqual(await prepareBullProof(reopened), prepared);

  await t.test('rejects input, output, profile, original criteria and peer substitutions', async () => {
    await assert.rejects(replayBullProof({ ...reopened, input: Buffer.from('different') }), /BULL_PROOF_BYTES_CHANGED/);
    await assert.rejects(replayBullProof({ ...reopened, artifact: Buffer.from([3,0,0,0]) }), /BULL_PROOF_BYTES_CHANGED/);
    await assert.rejects(replayBullProof({ ...reopened, artifact: Buffer.alloc(5) }), /BULL_PROOF_BYTE_LIMIT/);
    await assert.rejects(replayBullProof({ ...reopened, receiverProfile: OPENVM_PROFILE }), /BULL_PROOF_POLICY_MISMATCH/);
    await assert.rejects(replayBullProof({ ...reopened, criteria: [criteria[0]] }), /BULL_PROOF_CRITERIA_MISMATCH/);
    await assert.rejects(replayBullProof({ ...reopened, request: { ...request, stage_revision: 4 } }), /BULL_PROOF_ORIGINAL_MISMATCH/);
    await assert.rejects(replayBullProof({ ...reopened, request: { ...request, selected_input: { ...request.selected_input, revision: 2 } } }), /BULL_PROOF_ORIGINAL_MISMATCH/);
    assert.throws(() => proofCriterion(request, 'automatic'), /BULL_PROOF_PROFILE_UNSUPPORTED/);
    assert.throws(() => proofCriterion({ ...request, selected_input: { ...request.selected_input, classification: 'private' } }, PROFILE), /BULL_PROOF_INPUT_UNSUPPORTED/);
  });
  await t.test('rejects unrelated research delivery and wrong commercial statement even with a valid envelope hash', async () => {
    const historical = JSON.parse(readFileSync(new URL('delivery.json', fixture), 'utf8'));
    await assert.rejects(prepareBullProof({ ...reopened, delivery: historical }), /BULL_PROOF_ENVELOPE_MISMATCH/);
    const wrong = structuredClone(work.delivery);
    wrong.payload.candidate.statement_sha256 = hash('unrelated original');
    wrong.payload_sha256 = hash(canonicalJson(wrong.payload));
    await assert.rejects(prepareBullProof({ ...reopened, delivery: wrong }), /BULL_PROOF_ENVELOPE_MISMATCH/);
    const another = { ...reopened, order: store().read(secondId), artifact: Buffer.from([3,0,0,0]) };
    await assert.rejects(prepareBullProof(another), /BULL_PROOF_ENVELOPE_MISMATCH/);
    another.delivery = envelopeFor(another);
    const second = await prepareBullProof(another);
    assert.notEqual(second.envelope_sha256, prepared.envelope_sha256);
    assert.notDeepEqual(second.expectedJournal.subarray(0,32), prepared.expectedJournal.subarray(0,32));
    // A properly bound but incorrect computation cannot pass direct replay.
    await assert.rejects(replayBullProof(another), /direct replay disagrees/);
  });
  await t.test('does not promote a replay, missing proof or unapproved local verifier', async () => {
    const historicalProof = readFileSync(new URL('count-lf.receipt', fixture));
    await assert.rejects(verifyBullProof(reopened, Buffer.alloc(0), '/bin/true'), /BULL_PROOF_RECEIPT_REQUIRED/);
    await assert.rejects(verifyBullProof(reopened, Buffer.alloc(8 * 1024 * 1024 + 1), '/bin/true'), /BULL_PROOF_RECEIPT_REQUIRED/);
    await assert.rejects(verifyBullProof(reopened, historicalProof, '/bin/true'), /unapproved local verifier/);
    assert.equal(store().read(id).review, null);
    assert.equal(store().read(id).terminal, null);
  });
});
