import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { canonicalJson } from '../../spawn-backend/src/core/research-exchange.mjs';
import { OfflineWorkspace } from '../../spawn-backend/src/core/offline-workbench.mjs';
import { ResearchStageEvidence } from './stage-evidence.mjs';
import { RULE as DELTA_RULE } from './delta/verify.mjs';
import { PROFILE, RULE } from './handoff.mjs';
import { DELTA_RISC_ZERO_PROFILE, DELTA_OPENVM_PROFILE } from './verify.mjs';

const here = fileURLToPath(import.meta.url);
const mode = process.env.SPAWN_STAGE_FIXTURE || 'count-lf';
assert.ok(['count-lf','delta-risc0','delta-openvm'].includes(mode),'unknown stage fixture');
const deltaFixture = mode !== 'count-lf';
const openVm = mode === 'delta-openvm';
const base = new URL(deltaFixture ? './delta/fixtures/' : './fixtures/',import.meta.url);
const fixture = name => readFileSync(new URL(name,base));
const candidate = JSON.parse(fixture(deltaFixture ? 'pass.json' : 'delivery.json'));
const revised = deltaFixture ? JSON.parse(fixture('reject.json')) : null;
const stage = deltaFixture ? 'delta-w6-collinear' : 'stage-01';
const proofFile = name => openVm ? '../openvm/fixtures/'+name+'.app.proof' : name+'.receipt';
const proof = fixture(deltaFixture ? proofFile('pass') : 'count-lf.receipt');
const input = fixture(deltaFixture ? 'pass.bin' : 'input.txt');
const artifact = fixture(deltaFixture ? 'pass.le32' : 'count.le32');
const hash = data => 'sha256:' + createHash('sha256').update(data).digest('hex');
const service = Object.freeze({});
const profile = openVm ? DELTA_OPENVM_PROFILE : deltaFixture ? DELTA_RISC_ZERO_PROFILE : PROFILE;
const verifier = openVm ? process.env.SPAWN_OPENVM_VERIFIER : process.env.SPAWN_RECEIPT_VERIFIER;
assert.ok(verifier,'set the relevant native verifier path');

function session(dir) {
  let now = 1000;
  // Fixture authority. The two transport endpoints have separate databases.
  const authority = { research: (_,subject) => subject === service, conversation: () => false, researchObservation: () => false };
  const open = (file, scope) => new OfflineWorkspace(join(dir,file), scope, authority, { now: () => now });
  const receiver = open('receiver.db', candidate.target);
  const source = open('source.db', candidate.source);
  function select(action, subject, context) {
    if (subject !== service || context.stage !== stage || canonicalJson(context.delivery.assignment) !== canonicalJson(candidate.assignment)) return null;
    if (action === 'read') return true;
    const fence = receiver.store.getMeta('proof-fence');
    if (!fence || ((action === 'attach' || action === 'evaluate') && receiver.store.getMeta('corrected') === '1' && context.delivery.payload.kind !== 'correction')) return null;
    const correction = revised && context.delivery.payload.kind === 'correction';
    const selected = { stage, fence, input: correction ? fixture('reject.bin') : input,
      artifact: correction ? fixture('reject.le32') : artifact };
    if (action === 'evaluate') {
      const requirement = receiver.store.getMeta('requirement') ?? undefined;
      return { ...selected, requirement, rule: deltaFixture ? DELTA_RULE : RULE,
        ...(requirement === 'independent_receipt' ? { verifier, profile: openVm ? profile : undefined } : {}) };
    }
    return { ...selected, profile, verifier };
  }
  const evidence = new ResearchStageEvidence(receiver, select);
  function message(kind, sequence, sourceEndpoint, target, messageId, replyTo, payload) {
    return { ...candidate, source: sourceEndpoint, target, sequence, reply_to: replyTo,
      message_id: messageId, original_key: messageId, payload, payload_sha256: hash(canonicalJson(payload)),
      disclosure: { ...candidate.disclosure, purpose: kind === 'request' ? 'research' : candidate.disclosure.purpose, recipient: target } };
  }
  function deliver(envelope, target, ack=true) {
    receiver.research.transport.append(envelope, service);
    const lease = receiver.research.claim(service);
    const receipt = target.research.transport.receive(lease.packet, service);
    if (ack) receiver.research.transport.acknowledge(receipt, service);
    return lease;
  }
  function admit() {
    receiver.store.setMeta('proof-fence','epoch-1');
    const request = message('request',1,candidate.target,candidate.source,'start-1',null,{
      kind:'request', purpose:'research', question_sha256:hash('fixture'), input:null, capability:null, parent_thread:null,
      budget:{ mode:'external_self', payer_ref:'fixture', cap_micro_usd:null, authorization_ref:null } });
    const accept = message('accept',2,candidate.source,candidate.target,candidate.reply_to,'start-1',{ kind:'accept', reason:'accepted' });
    deliver(request,source);
    deliver(accept,receiver);
    return deliver(candidate,receiver,false);
  }
  function cancel() {
    const e = message('cancel',4,candidate.target,candidate.source,'cancel-1',candidate.message_id,{ kind:'cancel', reason:'cancelled' });
    receiver.research.transport.append(e, service);
  }
  function correction() {
    const c = {...candidate.payload.candidate, revision:2, parent_sha256:hash(canonicalJson(candidate.payload.candidate))};
    const e = message('correction',4,candidate.source,candidate.target,'correct-1',candidate.message_id,{kind:'correction',candidate:c});
    receiver.store.setMeta('corrected','1');
    return deliver(revised || e,receiver,!revised);
  }
  return {receiver,source,evidence,admit,cancel,correction,
    expire: () => { now += 60000; }, close: () => { receiver.close(); source.close(); } };
}

if (process.argv[2] === '--recover') {
  const h = session(resolve(process.argv[3]));
  try {
    const id = process.argv[4];
    const record = await h.evidence.reverify(service,id,stage);
    assert.deepEqual(h.evidence.read(service,id,stage).proof,proof);
    if (process.argv[5]) {
      const next = await h.evidence.reverify(service,process.argv[5],stage);
      assert.equal(next.verification.check_outcome,'reject');
      assert.notEqual(next.candidate_sha256,record.candidate_sha256);
    }
    process.stdout.write(JSON.stringify(record));
  } finally { h.close(); }
} else {
  function setup(t) {
    const dir = mkdtempSync(join(tmpdir(),'spawn-stage-proof-'));
    const h = session(dir);
    t.after(() => { h.close(); rmSync(dir,{recursive:true,force:true}); });
    return {dir,h,lease:h.admit()};
  }

  test('the receiving host replays by default and retains a receipt only when its policy requires one', async t => {
    const {h, lease} = setup(t);
    const id = lease.packet.delivery_id;
    const direct = await h.evidence.evaluate(service, lease, stage);
    assert.equal(direct.verification.verdict, 'direct_replay_matched');
    assert.equal(direct.verification.input_sha256, hash(input));
    assert.equal(h.evidence.read(service, id, stage), null);
    await assert.rejects(h.evidence.evaluate(service, lease, stage, proof), /receipt supplied for direct replay/);

    h.receiver.store.setMeta('requirement', 'independent_receipt');
    await assert.rejects(h.evidence.evaluate(service, lease, stage), /invalid stage evidence bytes/);
    const corrupt = Buffer.from(proof);
    corrupt[0] ^= 1;
    await assert.rejects(h.evidence.evaluate(service, lease, stage, corrupt), /verification failed/);
    assert.equal(h.evidence.read(service, id, stage), null);
    const retained = await h.evidence.evaluate(service, lease, stage, proof);
    assert.equal(retained.verification.profile, profile);
    assert.equal(retained.verification.verdict, 'execution_verified');
    assert.deepEqual(await h.evidence.reverify(service, id, stage), retained);
  });

  test('a policy change or cancellation during replay prevents returning a stale verdict', async t => {
    const {h, lease} = setup(t);
    const pending = h.evidence.evaluate(service, lease, stage);
    h.receiver.store.setMeta('requirement', 'independent_receipt');
    await assert.rejects(pending, /selection changed/);
    h.receiver.store.setMeta('requirement', 'typo');
    await assert.rejects(h.evidence.evaluate(service, lease, stage), /invalid stage evidence requirement/);
    h.receiver.store.setMeta('requirement', 'direct_replay');
    const cancelled = h.evidence.evaluate(service, lease, stage);
    h.cancel();
    await assert.rejects(cancelled, /LEASE_STALE/);
  });

  test('ordinary contribution transport attaches one verified receipt; a fresh process recovers it after a correction', async t => {
    const {dir,h,lease} = setup(t);
    const id = lease.packet.delivery_id;
    const [first, retry] = await Promise.all([h.evidence.attach(service,lease,stage,proof),h.evidence.attach(service,lease,stage,proof)]);
    assert.deepEqual(first,retry);
    assert.equal(first.artifact_sha256,hash(artifact));
    assert.equal(first.verification.receipt_sha256,hash(proof));
    assert.equal(h.receiver.store.sql.exec('SELECT COUNT(*) n FROM research_stage_execution_v1')[0].n,1);
    assert.throws(() => h.evidence.read({},id,stage),/NOT_AUTHORIZED/);
    assert.throws(() => h.evidence.read(service,id,stage+'-other'),/authority denied/);
    h.receiver.research.transport.acknowledge({delivery_id:id,envelope_sha256:first.envelope_sha256},service);
    const correction = h.correction();
    assert.equal(h.evidence.read(service,correction.packet.delivery_id,stage),null);
    if (revised) {
      const revisedProof = fixture(proofFile('reject'));
      await assert.rejects(h.evidence.attach(service,correction,stage,proof),/verification failed/);
      const decision = await h.evidence.attach(service,correction,stage,revisedProof);
      assert.equal(first.verification.check_outcome,'pass');
      assert.equal(decision.verification.check_outcome,'reject');
    }
    await assert.rejects(h.evidence.attach(service,lease,stage,proof),/LEASE_STALE/);
    h.close();
    const reopened = spawnSync(process.execPath,[here,'--recover',dir,id,...(revised ? [correction.packet.delivery_id] : [])],{encoding:'utf8',timeout:60000});
    assert.equal(reopened.status,0,reopened.stderr);
    assert.deepEqual(JSON.parse(reopened.stdout),first);
  });

  test('refuses an intact inbox packet stored under another original delivery ID', async t => {
    const {h,lease}=setup(t);
    h.receiver.store.sql.exec('UPDATE research_inbox_v1 SET packet=(SELECT packet FROM research_inbox_v1 WHERE seq=2) WHERE id=?',lease.packet.delivery_id);
    await assert.rejects(h.evidence.attach(service,lease,stage,proof),/RESEARCH_INBOX_BINDING/);
    assert.throws(() => h.evidence.read(service,lease.packet.delivery_id,stage),/RESEARCH_INBOX_BINDING/);
  });

  test('detects changed historical assignment metadata before returning a receipt', async t => {
    const {h,lease}=setup(t);
    await h.evidence.attach(service,lease,stage,proof);
    h.receiver.store.sql.exec("UPDATE research_stage_execution_v1 SET record=json_set(record,'$.assignment.assignment_id','different')");
    assert.throws(() => h.evidence.read(service,lease.packet.delivery_id,stage),/corrupt stage evidence/);
  });

    test('refuses a stored stage record that is not a JSON object', async t => {
    const {h,lease}=setup(t);
    await h.evidence.attach(service,lease,stage,proof);
    for (const corrupt of ['not json','null']) {
      h.receiver.store.sql.exec('UPDATE research_stage_execution_v1 SET record=?',corrupt);
      assert.throws(() => h.evidence.read(service,lease.packet.delivery_id,stage),/corrupt stage evidence/);
    }
  });

for (const change of ['cancel','expire','rotate','corrupt']) {
    test('refuses attachment through '+change+' and preserves the empty stage', async t => {
      const {h,lease}=setup(t);
      const original=Buffer.from(proof);
      if (change==='corrupt') original[0] ^= 1;
      const work=h.evidence.attach(service,lease,stage,original);
      if (change==='cancel') h.cancel();
      if (change==='expire') h.expire();
      if (change==='rotate') h.receiver.store.setMeta('proof-fence','epoch-2');
      await assert.rejects(work,/LEASE_STALE|selection changed|verification failed/);
      assert.equal(h.evidence.read(service,lease.packet.delivery_id,stage),null);
    });
  }
}
