import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import { canonicalJson } from '../../spawn-backend/src/core/research-exchange.mjs';
import { OfflineWorkspace } from '../../spawn-backend/src/core/offline-workbench.mjs';
import { RULE } from './handoff.mjs';
import { ResearchStageEvidence } from './stage-evidence.mjs';

const base = new URL('./fixtures/', import.meta.url);
const fixture = name => readFileSync(new URL(name, base));
const candidate = JSON.parse(fixture('delivery.json'));
const inputBytes = fixture('input.txt');
const artifactBytes = fixture('count.le32');
const stage = 'stage-01';
const service = Object.freeze({});
const hash = data => 'sha256:' + createHash('sha256').update(data).digest('hex');

function setup(resolver) {
  const dir = mkdtempSync(join(tmpdir(), 'spawn-stage-evidence-guards-'));
  let now = 1000;
  const authority = { research: (_, subject) => subject === service, conversation: () => false, researchObservation: () => false };
  const receiver = new OfflineWorkspace(join(dir, 'receiver.db'), candidate.target, authority, { now: () => now });
  const source = new OfflineWorkspace(join(dir, 'source.db'), candidate.source, authority, { now: () => now });
  const evidence = new ResearchStageEvidence(receiver, resolver);

  function message(kind, sequence, sourceEndpoint, target, messageId, replyTo, payload) {
    return {
      ...candidate,
      source: sourceEndpoint,
      target,
      sequence,
      reply_to: replyTo,
      message_id: messageId,
      original_key: messageId,
      payload,
      payload_sha256: hash(canonicalJson(payload)),
      disclosure: { ...candidate.disclosure, purpose: kind === 'request' ? 'research' : candidate.disclosure.purpose, recipient: target },
    };
  }
  function deliver(envelope, target, ack = true) {
    receiver.research.transport.append(envelope, service);
    const lease = receiver.research.claim(service);
    const receipt = target.research.transport.receive(lease.packet, service);
    if (ack) receiver.research.transport.acknowledge(receipt, service);
    return lease;
  }

  const request = message('request', 1, candidate.target, candidate.source, 'start-1', null, {
    kind: 'request',
    purpose: 'research',
    question_sha256: hash('fixture'),
    input: null,
    capability: null,
    parent_thread: null,
    budget: { mode: 'external_self', payer_ref: 'fixture', cap_micro_usd: null, authorization_ref: null },
  });
  const accept = message('accept', 2, candidate.source, candidate.target, candidate.reply_to, 'start-1', { kind: 'accept', reason: 'accepted' });
  deliver(request, source);
  deliver(accept, receiver);
  const lease = deliver(candidate, receiver, false);

  return {
    evidence,
    lease,
    close() {
      receiver.close();
      source.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('ResearchStageEvidence accepts cross-realm Uint8Array bytes in direct_replay mode', async () => {
  const crossInput = vm.runInNewContext(`new Uint8Array(${JSON.stringify([...inputBytes])})`);
  const crossArtifact = vm.runInNewContext(`new Uint8Array(${JSON.stringify([...artifactBytes])})`);
  const ctx = setup(() => ({ stage, fence: 'epoch-1', rule: RULE, input: crossInput, artifact: crossArtifact }));
  try {
    const out = await ctx.evidence.evaluate(service, ctx.lease, stage);
    assert.equal(out.verification.verdict, 'direct_replay_matched');
  } finally {
    ctx.close();
  }
});

test('ResearchStageEvidence rejects detached, out-of-bounds resized, revoked, and forged byteLength inputs while allowing valid empty input', async () => {
  const ab = new ArrayBuffer(4);
  const detached = new Uint8Array(ab);
  ab.transfer();

  const crossRealmDetached = vm.runInNewContext('const ab = new ArrayBuffer(4); const u = new Uint8Array(ab); ab.transfer(); u');

  const rab = new ArrayBuffer(8, { maxByteLength: 16 });
  const oobResized = new Uint8Array(rab, 0, 4);
  rab.resize(2);
  assert.equal(rab.detached, false);

  const { proxy: revoked, revoke } = Proxy.revocable(new Uint8Array([1, 2, 3, 4]), {});
  revoke();

  class ForgedBytes extends Uint8Array {
    get byteLength() {
      return 1;
    }
  }
  const oversizedForged = new ForgedBytes(4097);

  for (const badInput of [detached, crossRealmDetached, oobResized, revoked, oversizedForged, new Uint16Array([1, 2])]) {
    const ctx = setup(() => ({ stage, fence: 'epoch-1', rule: RULE, input: badInput, artifact: artifactBytes }));
    try {
      await assert.rejects(ctx.evidence.evaluate(service, ctx.lease, stage), /invalid stage evidence bytes/);
    } finally {
      ctx.close();
    }
  }

  // Control: valid empty Uint8Array inputs (both fixed and resizable backing) pass byte validation
  // and proceed to direct replay (which rejects only because count.le32 expects non-zero newlines).
  for (const validEmpty of [new Uint8Array(0), new Uint8Array(new ArrayBuffer(0, { maxByteLength: 16 }))]) {
    const ctx = setup(() => ({ stage, fence: 'epoch-1', rule: RULE, input: validEmpty, artifact: artifactBytes }));
    try {
      await assert.rejects(ctx.evidence.evaluate(service, ctx.lease, stage), /disagrees/);
    } finally {
      ctx.close();
    }
  }
});

test('ResearchStageEvidence snapshots host selection fields once and rejects revoked host Proxies', async () => {
  let maxReqReads = 0;
  let maxRuleReads = 0;
  const ctx = setup(() => {
    let reqReads = 0;
    let ruleReads = 0;
    return {
      stage,
      fence: 'epoch-1',
      get requirement() {
        reqReads += 1;
        maxReqReads = Math.max(maxReqReads, reqReads);
        return reqReads === 1 ? undefined : 'independent_receipt';
      },
      get rule() {
        ruleReads += 1;
        maxRuleReads = Math.max(maxRuleReads, ruleReads);
        return ruleReads === 1 ? RULE : 'evil.rule';
      },
      input: inputBytes,
      artifact: artifactBytes,
    };
  });
  try {
    const out = await ctx.evidence.evaluate(service, ctx.lease, stage);
    assert.equal(out.verification.verdict, 'direct_replay_matched');
    assert.equal(maxReqReads, 1);
    assert.equal(maxRuleReads, 1);
  } finally {
    ctx.close();
  }

  const { proxy: revokedHost, revoke } = Proxy.revocable({ stage, fence: 'epoch-1', rule: RULE, input: inputBytes, artifact: artifactBytes }, {});
  revoke();
  const ctx2 = setup(() => revokedHost);
  try {
    await assert.rejects(ctx2.evidence.evaluate(service, ctx2.lease, stage), /stage authority denied/);
  } finally {
    ctx2.close();
  }

  const arrHost = Object.assign([], { stage, fence: 'epoch-1', rule: RULE, input: inputBytes, artifact: artifactBytes });
  const ctx3 = setup(() => arrHost);
  try {
    await assert.rejects(ctx3.evidence.evaluate(service, ctx3.lease, stage), /stage authority denied/);
  } finally {
    ctx3.close();
  }
});

test('ResearchStageEvidence rejects malformed workspace and non-cloneable or revoked leases cleanly', async () => {
  assert.throws(() => new ResearchStageEvidence(null, () => ({})), /stage workspace required/);
  assert.throws(() => new ResearchStageEvidence([], () => ({})), /stage workspace required/);

  const ctx = setup(() => ({ stage, fence: 'epoch-1', rule: RULE, input: inputBytes, artifact: artifactBytes }));
  try {
    const { proxy: revokedLease, revoke } = Proxy.revocable({}, {});
    revoke();
    await assert.rejects(ctx.evidence.evaluate(service, revokedLease, stage), /invalid stage lease/);
    await assert.rejects(ctx.evidence.evaluate(service, { fn: () => {} }, stage), /invalid stage lease/);
    await assert.rejects(ctx.evidence.evaluate(service, [], stage), /invalid stage lease/);
  } finally {
    ctx.close();
  }
});
