import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { replayDeliveryBytes } from './evaluate.mjs';
import { PROFILE as RISC_ZERO_PROFILE, RULE } from './handoff.mjs';
import { verifyDeliveryBytes } from './verify.mjs';

const file = name => fileURLToPath(new URL(name, import.meta.url));
const baseDelivery = JSON.parse(readFileSync(file('fixtures/delivery.json'), 'utf8'));
const baseInput = readFileSync(file('fixtures/input.txt'));
const baseArtifact = readFileSync(file('fixtures/count.le32'));

function detachedUint8Array(bytes) {
  const ab = new ArrayBuffer(bytes.length);
  new Uint8Array(ab).set(bytes);
  const view = new Uint8Array(ab);
  structuredClone(ab, { transfer: [ab] });
  assert.equal(ab.detached, true);
  return view;
}

test('replayDeliveryBytes rejects detached ArrayBuffers, spoofed Uint8Arrays, non-cloneable deliveries, and hostile work objects', async () => {
  const detachedInput = detachedUint8Array(baseInput);
  await assert.rejects(
    replayDeliveryBytes(RULE, {
      delivery: baseDelivery,
      stage: 'stage-01',
      input: detachedInput,
      artifact: Buffer.alloc(4),
    }),
    /invalid execution input/,
  );

  const spoofed = { [Symbol.toStringTag]: 'Uint8Array', length: 4, buffer: { detached: false } };
  await assert.rejects(
    replayDeliveryBytes(RULE, {
      delivery: baseDelivery,
      stage: 'stage-01',
      input: spoofed,
      artifact: baseArtifact,
    }),
    /invalid execution input/,
  );

  await assert.rejects(
    replayDeliveryBytes(RULE, {
      delivery: { ...baseDelivery, bad: () => {} },
      stage: 'stage-01',
      input: baseInput,
      artifact: baseArtifact,
    }),
    /invalid execution input/,
  );

  const revocable = Proxy.revocable({}, {});
  revocable.revoke();
  await assert.rejects(replayDeliveryBytes(RULE, revocable.proxy), /invalid execution input/);
  await assert.rejects(replayDeliveryBytes(RULE, null), /invalid execution input/);
});

test('replayDeliveryBytes accepts cross-realm Uint8Arrays', async () => {
  const crossInput = vm.runInNewContext(`new Uint8Array(${JSON.stringify([...baseInput])})`);
  const crossArtifact = vm.runInNewContext(`new Uint8Array(${JSON.stringify([...baseArtifact])})`);
  assert.equal(crossInput instanceof Uint8Array, false);
  const verdict = await replayDeliveryBytes(RULE, {
    delivery: baseDelivery,
    stage: 'stage-01',
    input: crossInput,
    artifact: crossArtifact,
  });
  assert.equal(verdict.verdict, 'direct_replay_matched');
});

test('verifyDeliveryBytes rejects detached ArrayBuffers, non-cloneable deliveries, and hostile work objects', async () => {
  const detachedInput = detachedUint8Array(baseInput);
  await assert.rejects(
    verifyDeliveryBytes(RISC_ZERO_PROFILE, {
      delivery: baseDelivery,
      stage: 'stage-01',
      input: detachedInput,
      artifact: baseArtifact,
      receipt: Buffer.of(1, 2, 3),
      localVerifier: '/bin/true',
    }),
    /invalid execution input/,
  );

  const detachedReceipt = detachedUint8Array(Buffer.of(1, 2, 3));
  await assert.rejects(
    verifyDeliveryBytes(RISC_ZERO_PROFILE, {
      delivery: baseDelivery,
      stage: 'stage-01',
      input: baseInput,
      artifact: baseArtifact,
      receipt: detachedReceipt,
      localVerifier: '/bin/true',
    }),
    /invalid execution receipt size/,
  );

  await assert.rejects(
    verifyDeliveryBytes(RISC_ZERO_PROFILE, {
      delivery: { ...baseDelivery, bad: () => {} },
      stage: 'stage-01',
      input: baseInput,
      artifact: baseArtifact,
      receipt: Buffer.of(1, 2, 3),
      localVerifier: '/bin/true',
    }),
    /invalid execution input/,
  );

  const revocable = Proxy.revocable({}, {});
  revocable.revoke();
  await assert.rejects(verifyDeliveryBytes(RISC_ZERO_PROFILE, revocable.proxy), /invalid execution input/);
  await assert.rejects(verifyDeliveryBytes(RISC_ZERO_PROFILE, null), /invalid execution input/);
});
