import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { canonicalJson } from '../src/core/research-exchange.mjs';
// @ts-expect-error verification/execution/*.mjs does not ship .d.ts files
import { PROFILE } from '../../verification/execution/handoff.mjs';
// @ts-expect-error verification/execution/*.mjs does not ship .d.ts files
import { bullProofStatement, prepareBullProof, proofCriterion, replayBullProof } from '../../verification/execution/bull-commission.mjs';

const digest = (bytes: Uint8Array | string) => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const hash = (value: unknown) => digest(canonicalJson(value));

function makeValidWork() {
  const input = new Uint8Array([1, 2, 3]);
  const artifact = new Uint8Array([4, 0, 0, 0]);
  const request = {
    stage_id: 'stage-01',
    stage_revision: 1,
    service_revision: 1,
    buyer: { installation_id: 'buyer-inst', project_id: 'buyer-proj', room_id: 'buyer-room' },
    provider: { installation_id: 'seller-inst', project_id: 'seller-proj', room_id: 'seller-room' },
    selected_input: {
      classification: 'public',
      content_hash: digest(input),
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
  };
  const order_digest = hash(terms);
  const order = {
    job_id: 'order-1',
    terms,
    order_digest,
    approvals: {
      buyer: { role: 'buyer', order_digest, installation_id: 'buyer-inst', owner_id: 'buyer-owner' },
      seller: { role: 'seller', order_digest, installation_id: 'seller-inst', owner_id: 'seller-owner' },
    },
    delivery: {
      revision: 1,
      artifact_hash: digest(artifact),
      receipt_id: 'delivery-rcpt-1',
    },
  };
  return { order, request, criteria, receiverProfile: PROFILE, delivery: {}, input, artifact };
}

describe('bull-commission work/request/envelope boundary guards', () => {
  it('proofCriterion fails closed with BULL_PROOF_INPUT_UNSUPPORTED on null, primitives, arrays, revoked Proxies, and throwing getters', () => {
    const { proxy: revoked, revoke } = Proxy.revocable({}, {});
    revoke();
    const throwingGetter = {
      get stage_id() {
        throw new Error('BOOM');
      },
    };
    for (const bad of [null, undefined, 123, 'str', [], revoked, throwingGetter]) {
      expect(() => proofCriterion(bad as any, PROFILE)).toThrow('BULL_PROOF_INPUT_UNSUPPORTED');
    }
  });

  it('bullProofStatement rejects null, prototype-inherited work, accessor work fields, revoked Proxies, and peer=null digest collision with BULL_PROOF_ORIGINAL_MISMATCH', () => {
    const valid = makeValidWork();
    expect(bullProofStatement(valid)).toMatch(/^sha256:[a-f0-9]{64}$/);

    const { proxy: revoked, revoke } = Proxy.revocable(valid, {});
    revoke();

    const getterWork = { ...valid };
    Object.defineProperty(getterWork, 'order', {
      enumerable: true,
      get() {
        return valid.order;
      },
    });

    const nullPeerTerms = {
      schema: 'spawn.bull-funded-order.v1',
      provider: 'bull',
      order_id: 'order-1',
      peer_request_digest: hash(null),
      criteria_digest: 'sha256:' + '0'.repeat(64),
      buyer_installation: 'buyer-inst',
      seller_installation: 'seller-inst',
      service_revision: 1,
    };
    const nullPeerOrder = {
      job_id: 'order-1',
      terms: nullPeerTerms,
      order_digest: hash(nullPeerTerms),
      delivery: { revision: 1, artifact_hash: 'sha256:' + '0'.repeat(64), receipt_id: 'r1' },
    };

    for (const bad of [
      null,
      undefined,
      [],
      revoked,
      Object.create(valid),
      getterWork,
      { order: nullPeerOrder, request: null, criteria: [], receiverProfile: PROFILE },
    ]) {
      expect(() => bullProofStatement(bad as any)).toThrow('BULL_PROOF_ORIGINAL_MISMATCH');
    }
  });

  it('prepareBullProof and replayBullProof reject null, prototype-inherited, and accessor work objects with BULL_PROOF_ORIGINAL_MISMATCH', async () => {
    const valid = makeValidWork();
    const getterWork = { ...valid };
    Object.defineProperty(getterWork, 'input', {
      enumerable: true,
      get() {
        return valid.input;
      },
    });

    for (const bad of [null, Object.create(valid), getterWork]) {
      await expect(prepareBullProof(bad as any)).rejects.toThrow('BULL_PROOF_ORIGINAL_MISMATCH');
      await expect(replayBullProof(bad as any)).rejects.toThrow('BULL_PROOF_ORIGINAL_MISMATCH');
    }
  });
});
