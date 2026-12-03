import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { evaluateFiles, receiptProfile, replayDeliveryBytes } from './evaluate.mjs';
import { RULE, PROFILE } from './handoff.mjs';
import { RULE as DELTA_RULE, STAGE } from './delta/verify.mjs';
import { DELTA_OPENVM_PROFILE, DELTA_RISC_ZERO_PROFILE, OPENVM_PROFILE } from './verify.mjs';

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
