import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { STAGE, prepareDelta, verifyDeltaRiscZeroBytes } from './verify.mjs';
import { verifyDeltaOpenVmBytes } from './openvm/verify.mjs';

const file = name => fileURLToPath(new URL(name, import.meta.url));
const passDelivery = JSON.parse(readFileSync(file('fixtures/pass.json'), 'utf8'));
const passInput = readFileSync(file('fixtures/pass.bin'));
const passResult = readFileSync(file('fixtures/pass.le32'));

function detachedUint8Array(bytes) {
  const ab = new ArrayBuffer(bytes.length);
  new Uint8Array(ab).set(bytes);
  const view = new Uint8Array(ab);
  structuredClone(ab, { transfer: [ab] });
  assert.equal(ab.detached, true);
  return view;
}

test('prepareDelta rejects detached ArrayBuffers, spoofed Uint8Arrays, and non-cloneable deliveries', async () => {
  await assert.rejects(
    prepareDelta(passDelivery, STAGE, detachedUint8Array(passInput), passResult),
    /wrong selected Delta candidate bytes/,
  );
  await assert.rejects(
    prepareDelta(passDelivery, STAGE, passInput, detachedUint8Array(passResult)),
    /invalid Delta result/,
  );
  const spoofed = { [Symbol.toStringTag]: 'Uint8Array', length: 4, buffer: { detached: false } };
  await assert.rejects(
    prepareDelta(passDelivery, STAGE, spoofed, passResult),
    /wrong selected Delta candidate bytes/,
  );
  await assert.rejects(
    prepareDelta({ ...passDelivery, bad: () => {} }, STAGE, passInput, passResult),
    /expected Delta candidate delivery/,
  );
});

test('prepareDelta accepts cross-realm Uint8Arrays', async () => {
  const crossInput = vm.runInNewContext(`new Uint8Array(${JSON.stringify([...passInput])})`);
  const crossResult = vm.runInNewContext(`new Uint8Array(${JSON.stringify([...passResult])})`);
  assert.equal(crossInput instanceof Uint8Array, false);
  const prepared = await prepareDelta(passDelivery, STAGE, crossInput, crossResult);
  assert.equal(prepared.original.check_outcome, 'pass');
});

test('verifyDeltaRiscZeroBytes and verifyDeltaOpenVmBytes reject detached receipts and hostile work objects', async () => {
  for (const verifyFn of [verifyDeltaRiscZeroBytes, verifyDeltaOpenVmBytes]) {
    await assert.rejects(
      verifyFn({
        delivery: passDelivery,
        stage: STAGE,
        input: passInput,
        artifact: passResult,
        receipt: detachedUint8Array(Buffer.of(1, 2, 3)),
        localVerifier: '/bin/true',
      }),
      /wrong Delta receipt size/,
    );
    await assert.rejects(verifyFn(null), /wrong selected Delta candidate bytes/);
    const revocable = Proxy.revocable({}, {});
    revocable.revoke();
    await assert.rejects(verifyFn(revocable.proxy), /wrong selected Delta candidate bytes/);
  }
});
