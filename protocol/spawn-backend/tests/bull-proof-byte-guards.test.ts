import { createHash } from 'node:crypto';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { canonicalJson } from '../src/core/research-exchange.mjs';
// @ts-expect-error verification/execution/*.mjs does not ship .d.ts files
import { PROFILE } from '../../verification/execution/handoff.mjs';
// @ts-expect-error verification/execution/*.mjs does not ship .d.ts files
import { prepareBullProof, proofCriterion, verifyBullProof } from '../../verification/execution/bull-commission.mjs';
// @ts-expect-error verification/execution/*.mjs does not ship .d.ts files
import { BullProofReviews } from '../../verification/execution/bull-proof-review.mjs';
// @ts-expect-error verification/execution/*.mjs does not ship .d.ts files
import { ResearchStageEvidence } from '../../verification/execution/stage-evidence.mjs';

type ResizableArrayBuffer = ArrayBuffer & { resize(newByteLength: number): void };
const ResizableArrayBufferCtor = ArrayBuffer as unknown as new (
  byteLength: number,
  options?: { maxByteLength: number },
) => ResizableArrayBuffer;

const digest = (bytes: Uint8Array | string) => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const hash = (value: unknown) => digest(canonicalJson(value));

function makeWork(inputBytes: Uint8Array, artifactBytes: Uint8Array) {
  const request = {
    stage_id: 'stage-01',
    stage_revision: 1,
    service_revision: 1,
    buyer: { installation_id: 'buyer-inst', project_id: 'buyer-proj', room_id: 'buyer-room' },
    provider: { installation_id: 'seller-inst', project_id: 'seller-proj', room_id: 'seller-room' },
    selected_input: {
      classification: 'public',
      content_hash: digest(inputBytes),
      revision: 1,
    },
  };
  const criteria = [proofCriterion(request, PROFILE)];
  const terms = {
    schema: 'spawn.bull-funded-order.v1',
    provider: 'bull',
    order_id: 'order-1',
    peer_request_digest: hash(request),
    criteria_digest: hash(criteria),
    buyer_installation: 'buyer-inst',
    seller_installation: 'seller-inst',
    service_revision: 1,
    arbiter: 'arbiter-1',
  };
  const order_digest = hash(terms);
  const order = {
    job_id: 'order-1',
    status: 'delivered',
    terms,
    order_digest,
    approvals: {
      buyer: { role: 'buyer', order_digest, installation_id: 'buyer-inst', owner_id: 'buyer-owner' },
      seller: { role: 'seller', order_digest, installation_id: 'seller-inst', owner_id: 'seller-owner' },
    },
    delivery: {
      revision: 1,
      artifact_hash: digest(artifactBytes),
      receipt_id: 'delivery-rcpt-1',
    },
  };
  return { order, request, criteria, receiverProfile: PROFILE, delivery: {} };
}

function makeOobResized() {
  const rab = new ResizableArrayBufferCtor(8, { maxByteLength: 16 });
  const view = new Uint8Array(rab, 0, 4);
  rab.resize(2);
  return view;
}

function makeDetached() {
  const ab = new ArrayBuffer(4) as ArrayBuffer & { transfer(): ArrayBuffer };
  const view = new Uint8Array(ab);
  ab.transfer();
  return view;
}

describe('bull-commission and bull-proof-review Uint8Array snapshot guards', () => {
  it('verifyBullProof rejects detached, out-of-bounds resized, revoked Proxy, and forged subclass receipts while accepting cross-realm Uint8Array', async () => {
    const { proxy: revoked, revoke } = Proxy.revocable(new Uint8Array([1, 2, 3]), {});
    revoke();
    class ForgedEmptyReceipt extends Uint8Array {
      override get length() { return 4; }
    }
    for (const bad of [
      new Uint8Array(0),
      makeDetached(),
      makeOobResized(),
      revoked,
      new ForgedEmptyReceipt(0),
      new Uint16Array([1, 2]),
    ]) {
      await expect(verifyBullProof({} as any, bad as any, '/verifier')).rejects.toThrow('BULL_PROOF_RECEIPT_REQUIRED');
    }

    const crossRealmReceipt = vm.runInNewContext('new Uint8Array([1, 2, 3, 4])');
    await expect(
      verifyBullProof({ order: {}, request: {}, criteria: [] } as any, crossRealmReceipt, '/verifier'),
    ).rejects.toThrow('BULL_PROOF_ORIGINAL_MISMATCH');
  });

  it('prepareBullProof rejects detached, out-of-bounds resized, revoked Proxy, and forged subclass bytes while accepting cross-realm and valid empty Uint8Array', async () => {
    const empty = new Uint8Array(0);
    const validArtifact = new Uint8Array([1, 0, 0, 0]);
    const baseWork = makeWork(empty, validArtifact);

    const { proxy: revoked, revoke } = Proxy.revocable(new Uint8Array([1, 2, 3, 4]), {});
    revoke();
    class ForgedOversizedInput extends Uint8Array {
      override get length() { return 0; }
    }
    class ForgedArtifact extends Uint8Array {
      override get length() { return 4; }
    }

    for (const badInput of [
      makeDetached(),
      makeOobResized(),
      revoked,
      new ForgedOversizedInput(4097),
      new Uint16Array([1, 2]),
    ]) {
      await expect(prepareBullProof({ ...baseWork, input: badInput, artifact: validArtifact })).rejects.toThrow('BULL_PROOF_BYTE_LIMIT');
    }

    for (const badArtifact of [
      makeDetached(),
      makeOobResized(),
      revoked,
      new ForgedArtifact(0),
      new Uint16Array([1, 2]),
    ]) {
      await expect(prepareBullProof({ ...baseWork, input: empty, artifact: badArtifact })).rejects.toThrow('BULL_PROOF_BYTE_LIMIT');
    }

    for (const validEmpty of [new Uint8Array(0), new Uint8Array(new ResizableArrayBufferCtor(0, { maxByteLength: 16 }))]) {
      await expect(prepareBullProof({ ...baseWork, input: validEmpty, artifact: validArtifact })).rejects.not.toThrow('BULL_PROOF_BYTE_LIMIT');
    }

    const crossInput = vm.runInNewContext('new Uint8Array([10, 11, 12])');
    const crossArtifact = vm.runInNewContext('new Uint8Array([1, 0, 0, 0])');
    const crossWork = makeWork(new Uint8Array([10, 11, 12]), validArtifact);
    await expect(prepareBullProof({ ...crossWork, input: crossInput, artifact: crossArtifact })).rejects.not.toThrow('BULL_PROOF_BYTE_LIMIT');
  });

  it('BullProofReviews.accept rejects detached, out-of-bounds resized, revoked Proxy, and forged subclass bytes and accepts cross-realm Uint8Array', async () => {
    const empty = new Uint8Array(0);
    const validArtifact = new Uint8Array([1, 0, 0, 0]);
    const { order, request, criteria } = makeWork(empty, validArtifact);

    let hostInput: unknown = empty;
    let hostArtifact: unknown = validArtifact;
    const store = {
      sql: { exec() { return []; } },
      atomic<T>(fn: () => T) { return fn(); },
    };
    const evidence = Object.assign(Object.create(ResearchStageEvidence.prototype), {
      store,
      queue: { transport: { read() { throw Error('REACHED_TRANSPORT_READ'); } } },
    });
    const journal = {
      assertSqlAuthority() {},
      read() { return order; },
    };
    const reviews = new BullProofReviews(
      { store } as any,
      journal as any,
      evidence as any,
      () => ({
        authority_fence: 'fence-1',
        delivery_id: 'sha256:' + 'a'.repeat(64),
        receiverProfile: PROFILE,
        request,
        criteria,
        review: {
          decision: 'accept',
          order_digest: order.order_digest,
          arbiter: 'arbiter-1',
          owner_id: 'arbiter-owner',
          delivery: order.delivery,
        },
        input: hostInput,
        artifact: hostArtifact,
      }),
    );

    const { proxy: revoked, revoke } = Proxy.revocable(new Uint8Array([1, 2, 3, 4]), {});
    revoke();
    class ForgedOversizedInput extends Uint8Array {
      override get length() { return 0; }
    }

    for (const badInput of [makeDetached(), makeOobResized(), revoked, new ForgedOversizedInput(4097)]) {
      hostInput = badInput;
      hostArtifact = validArtifact;
      await expect(reviews.accept('subj-1', 'order-1')).rejects.toThrow('BULL_PROOF_BYTE_LIMIT');
    }

    hostInput = vm.runInNewContext('new Uint8Array(0)');
    hostArtifact = vm.runInNewContext('new Uint8Array([1, 0, 0, 0])');
    await expect(reviews.accept('subj-1', 'order-1')).rejects.toThrow('REACHED_TRANSPORT_READ');
  });
});
