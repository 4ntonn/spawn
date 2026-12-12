import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import vm from 'node:vm';
import { createHash } from 'node:crypto';
import { canonicalJson, parseEnvelope } from '../../spawn-backend/src/core/research-exchange.mjs';
import { evaluateFiles, receiptProfile, replayDeliveryBytes } from './evaluate.mjs';
import { RULE, PROFILE, prepare, verifyRiscZeroReceipt } from './handoff.mjs';
import { RULE as DELTA_RULE, STAGE } from './delta/verify.mjs';
import { DELTA_OPENVM_PROFILE, DELTA_RISC_ZERO_PROFILE, OPENVM_PROFILE, verifyDeliveryBytes } from './verify.mjs';

const file = name => fileURLToPath(new URL(name, import.meta.url));
const count = [file('fixtures/delivery.json'), 'stage-01', file('fixtures/input.txt'), file('fixtures/count.le32')];
const delta = name => [file('delta/fixtures/'+name+'.json'), STAGE, file('delta/fixtures/'+name+'.bin'), file('delta/fixtures/'+name+'.le32')];

function selected([delivery, stage, input, artifact]) {
  return { delivery: JSON.parse(readFileSync(delivery)), stage, input: readFileSync(input), artifact: readFileSync(artifact) };
}

test('the file entry point defaults to replay for both rules and preserves a correct rejection', async () => {
  const verdict = await evaluateFiles(RULE, ...count);
  assert.equal(verdict.verdict, 'direct_replay_matched');
  assert.equal(verdict.receipt_sha256, undefined);
  for (const [name, outcome] of [['pass','pass'], ['quad','pass'], ['reject','reject']]) {
    const decision = await evaluateFiles(DELTA_RULE, ...delta(name));
    assert.equal(decision.verdict, 'direct_replay_matched');
    assert.equal(decision.check_outcome, outcome);
  }
});

test('replays check selected bytes and reject an incorrect computation or a different mission', async () => {
  const countWork = selected(count);
  await assert.rejects(replayDeliveryBytes(RULE, {...countWork, input: Buffer.of(0)}), /disagrees/);
  const work = selected(delta('reject'));
  await assert.rejects(replayDeliveryBytes(DELTA_RULE, {...work, artifact: Buffer.of(1,0,0,0)}), /disagrees/);
  await assert.rejects(replayDeliveryBytes(DELTA_RULE, {...work, input: Buffer.of(1)}), /selected Delta candidate/);
  await assert.rejects(replayDeliveryBytes(DELTA_RULE, countWork), /unsupported Delta stage/);
  const pending = replayDeliveryBytes(DELTA_RULE, work);
  work.input.fill(0);
  work.artifact[0] = 1;
  assert.equal((await pending).check_outcome, 'reject');
});

test('durable policy selects the approved engine for the rule and never falls back to replay', async () => {
  assert.equal(receiptProfile(RULE), PROFILE);
  assert.equal(receiptProfile(DELTA_RULE), DELTA_RISC_ZERO_PROFILE);
  assert.equal(receiptProfile(DELTA_RULE, DELTA_OPENVM_PROFILE), DELTA_OPENVM_PROFILE);
  assert.throws(() => receiptProfile(DELTA_RULE, OPENVM_PROFILE), /unsupported receipt profile/);
  assert.throws(() => receiptProfile('unknown'), /unsupported receiver rule/);
  await assert.rejects(evaluateFiles(RULE, ...count, '--require-receipt'), /expected --require-receipt/);
  await assert.rejects(evaluateFiles(RULE, ...count, '--require-receipt', file('fixtures/missing'), '/bin/true'), /ENOENT/);
  const proof = file('fixtures/count-lf.receipt');
  await assert.rejects(evaluateFiles(RULE, ...count, '--require-receipt', proof, '/bin/true'), /unapproved local verifier/);
});

test('handoff prepare and verifyRiscZeroReceipt validate and snapshot Uint8Array bytes fail-closed', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'risc0-handoff-guards-'));
  const inertVerifier = join(tempDir, 'inert-verifier');
  writeFileSync(inertVerifier, 'not-a-pinned-verifier\n');
  try {
    const original = { envelope_sha256: 'sha256:00', stage: 'stage-01', rule: RULE };
    const valid = new Uint8Array([1, 2, 3, 4]);

    for (const bad of [null, undefined, 'abcd', [1, 2], new Uint16Array([1, 2])]) {
      assert.throws(() => verifyRiscZeroReceipt({ original, expectedJournal: bad }, valid, inertVerifier), /invalid expectedJournal/);
      assert.throws(() => verifyRiscZeroReceipt({ original, expectedJournal: valid }, bad, inertVerifier), /invalid receipt/);
    }

    const ab1 = new ArrayBuffer(4);
    const detachedJournal = new Uint8Array(ab1);
    ab1.transfer();
    assert.throws(() => verifyRiscZeroReceipt({ original, expectedJournal: detachedJournal }, valid, inertVerifier), /invalid expectedJournal/);

    const ab2 = new ArrayBuffer(4);
    const detachedReceipt = new Uint8Array(ab2);
    ab2.transfer();
    assert.throws(() => verifyRiscZeroReceipt({ original, expectedJournal: valid }, detachedReceipt, inertVerifier), /invalid receipt/);

    const crossRealmDetached = vm.runInNewContext('const ab = new ArrayBuffer(4); const u = new Uint8Array(ab); ab.transfer(); u');
    assert.throws(() => verifyRiscZeroReceipt({ original, expectedJournal: crossRealmDetached }, valid, inertVerifier), /invalid expectedJournal/);

    const { proxy: revoked, revoke } = Proxy.revocable(new Uint8Array([1, 2, 3, 4]), {});
    revoke();
    assert.throws(() => verifyRiscZeroReceipt({ original, expectedJournal: revoked }, valid, inertVerifier), /invalid expectedJournal/);
    assert.throws(() => verifyRiscZeroReceipt({ original, expectedJournal: valid }, revoked, inertVerifier), /invalid receipt/);

    const crossRealmJournal = vm.runInNewContext('new Uint8Array([0xde, 0xad, 0xbe, 0xef])');
    const crossRealmReceipt = vm.runInNewContext('new Uint8Array([0x01, 0x02, 0x03])');
    assert.throws(() => verifyRiscZeroReceipt({ original, expectedJournal: crossRealmJournal }, crossRealmReceipt, inertVerifier), /unapproved local verifier/);

    const countWork = selected(count);
    const crossInput = vm.runInNewContext(`new Uint8Array(${JSON.stringify([...countWork.input])})`);
    const crossArtifact = vm.runInNewContext(`new Uint8Array(${JSON.stringify([...countWork.artifact])})`);
    const prepared = await prepare(countWork.delivery, countWork.stage, crossInput, crossArtifact);
    assert.ok(Buffer.isBuffer(prepared.expectedJournal) && prepared.expectedJournal.length > 0);

    await assert.rejects(prepare(countWork.delivery, countWork.stage, detachedJournal, countWork.artifact), /wrong fixture size/);
    await assert.rejects(prepare(countWork.delivery, countWork.stage, countWork.input, detachedReceipt), /wrong fixture size/);
    await assert.rejects(prepare(countWork.delivery, countWork.stage, revoked, countWork.artifact), /wrong fixture size/);

    // Out-of-bounds fixed-length Uint8Array backed by a still-attached shrunk resizable ArrayBuffer
    const rab = new ArrayBuffer(8, { maxByteLength: 16 });
    const oobResized = new Uint8Array(rab, 0, 4);
    rab.resize(2);
    assert.equal(rab.detached, false);

    await assert.rejects(prepare(countWork.delivery, countWork.stage, oobResized, countWork.artifact), /wrong fixture size/);
    await assert.rejects(replayDeliveryBytes(RULE, { ...countWork, input: oobResized }), /invalid execution input/);
    await assert.rejects(
      verifyDeliveryBytes(PROFILE, { ...countWork, input: oobResized, receipt: valid, localVerifier: inertVerifier }),
      /invalid execution input/,
    );

    // Valid empty-input controls (both fixed and resizable ArrayBuffer backing) remain accepted
    for (const validEmpty of [new Uint8Array(0), new Uint8Array(new ArrayBuffer(0, { maxByteLength: 16 }))]) {
      const emptyPrepared = await prepare(countWork.delivery, countWork.stage, validEmpty, countWork.artifact);
      assert.ok(Buffer.isBuffer(emptyPrepared.expectedJournal) && emptyPrepared.expectedJournal.length > 0);
      await assert.rejects(replayDeliveryBytes(RULE, { ...countWork, input: validEmpty }), /disagrees/);
      await assert.rejects(
        verifyDeliveryBytes(PROFILE, { ...countWork, input: validEmpty, receipt: valid, localVerifier: inertVerifier }),
        /unapproved local verifier/,
      );
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('prepare accepts attached input buffers with application metadata', async () => {
  const work = selected(count);
  const input = Uint8Array.from(work.input);
  Object.defineProperty(input.buffer, 'detached', { value: 'workbench metadata' });
  const prepared = await prepare(work.delivery, work.stage, input, work.artifact);
  const expected = await prepare(work.delivery, work.stage, work.input, work.artifact);
  assert.deepEqual(prepared, expected);
});

// #1212 kept stored v1 envelopes readable after fresh Git-source admission refused these
// paths. A retained candidate citing such evidence is still the receiver's original work.
function priorWriterDelivery(delivery, paths) {
  const sha = text => 'sha256:' + createHash('sha256').update(text).digest('hex');
  const prior = structuredClone(delivery);
  prior.payload.candidate.supporting_evidence = [{ candidate_sha256: sha('dependency'), source: {
    kind: 'git', repo_ref: 'repo', base: '1'.repeat(40), commit: '2'.repeat(40), tree: '3'.repeat(40),
    files: paths.map((path, index) => ({ path, sha256: sha('retained ' + index), size_bytes: 10 })) } }];
  prior.payload_sha256 = sha(canonicalJson(prior.payload));
  return { prior, envelope_sha256: sha(canonicalJson(prior)) };
}

for (const [label, paths] of [['reserved name', ['CON.txt']], ['nonportable character', ['notes/a?b.txt']],
  ['case-distinct originals', ['Notes.txt', 'notes.txt']]]) {
  test(`replay and receipt preparation accept a retained candidate with prior-writer evidence: ${label}`, async () => {
    const countWork = selected(count);
    const { prior, envelope_sha256 } = priorWriterDelivery(countWork.delivery, paths);
    assert.throws(() => parseEnvelope(prior), /RESEARCH_INVALID/);
    const replay = await replayDeliveryBytes(RULE, { ...countWork, delivery: prior });
    assert.equal(replay.verdict, 'direct_replay_matched');
    assert.equal(replay.envelope_sha256, envelope_sha256);
    const prepared = await prepare(prior, countWork.stage, countWork.input, countWork.artifact);
    assert.deepEqual(prepared.original, { envelope_sha256, stage: countWork.stage, rule: RULE });
    await assert.rejects(verifyDeliveryBytes(PROFILE, { ...countWork, delivery: prior, receipt: Buffer.of(1),
      localVerifier: file('fixtures/missing-verifier') }), /ENOENT/);
    const dir = mkdtempSync(join(tmpdir(), 'retained-delivery-'));
    try {
      writeFileSync(join(dir, 'delivery.json'), canonicalJson(prior) + '\n');
      const fromFile = await evaluateFiles(RULE, join(dir, 'delivery.json'), ...count.slice(1));
      assert.deepEqual(fromFile, replay);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    const deltaWork = selected(delta('pass'));
    const deltaPrior = priorWriterDelivery(deltaWork.delivery, paths);
    const decision = await replayDeliveryBytes(DELTA_RULE, { ...deltaWork, delivery: deltaPrior.prior });
    assert.equal(decision.verdict, 'direct_replay_matched');
    assert.equal(decision.check_outcome, 'pass');
    assert.equal(decision.envelope_sha256, deltaPrior.envelope_sha256);
  });
}
