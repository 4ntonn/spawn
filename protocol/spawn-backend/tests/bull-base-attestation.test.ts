import { Transaction } from "ethers/transaction";
import { afterEach, expect, it, vi } from "vitest";
import { hash } from "../src/common";
import {
  observeBaseBullAttestation,
  prepareBaseBullAttestation,
  prepareBaseBullAttestationRequest,
} from "../src/external-work/bull-base-attestation";
import { attestationFixture, attestationGas as gas } from "./bull-base-attestation-fixture";

afterEach(() => vi.restoreAllMocks());

it("binds the original lock, accepted review, zero-value attestation and remaining fee ceiling", async () => {
  const x = attestationFixture(),
    call = await prepareBaseBullAttestation(x.order, x.rpc);
  const request = prepareBaseBullAttestationRequest(x.order, call, gas, "700", x.journal, x.now);
  expect(request).toMatchObject({
    sender: x.terms.arbiter,
    agreement_id: "7",
    review_receipt_id: "review-1",
    prior_gas_bound_wei: "160200",
    attestation_gas_bound_wei: "80700",
    aggregate_gas_bound_wei: "240900",
  });
  const envelope = Transaction.from(request.unsigned_transaction);
  expect(envelope.data).toBe(x.tx.input);
  expect(envelope.value).toBe(0n);
  expect(envelope.isSigned()).toBe(false);
  expect(() =>
    prepareBaseBullAttestationRequest(x.order, call, gas, x.terms.max_gas_cost_wei, x.journal, x.now),
  ).toThrow("BULL_AGGREGATE_GAS_LIMIT");
  expect(() =>
    prepareBaseBullAttestationRequest(x.order, call, gas, "0", x.journal, x.terms.expires_at_seconds),
  ).toThrow();
  const ownReview = { ...x.order.review!, owner_id: x.order.approvals.seller.owner_id };
  await expect(prepareBaseBullAttestation({ ...x.order, review: ownReview }, x.rpc)).rejects.toThrow(
    "BULL_ACCEPTED_DELIVERY_REQUIRED",
  );
  await expect(prepareBaseBullAttestation({ ...x.order, review_checkpoint: null }, x.rpc)).rejects.toThrow(
    "BULL_REVIEW_CHECKPOINT_REQUIRED",
  );
  await expect(
    prepareBaseBullAttestation({ ...x.order, lock: { ...x.order.lock!, agreement_id: "8" } }, x.rpc),
  ).rejects.toThrow();
});

it("reconciles the original finalized first attestation after the durable review, including same-block repeats", async () => {
  const x = attestationFixture(),
    call = await prepareBaseBullAttestation(x.order, x.rpc);
  const request = prepareBaseBullAttestationRequest(x.order, call, gas, "700", x.journal, x.now);
  // A stale chain head can be older than the accepted decision's durable wall clock.
  const lateOrder = {
    ...x.order,
    review_checkpoint: { ...x.order.review_checkpoint!, recorded_at_ms: (x.now + 3) * 1000 },
  };
  const lateCall = await prepareBaseBullAttestation(lateOrder, x.rpc);
  const lateRequest = prepareBaseBullAttestationRequest(
    lateOrder,
    lateCall,
    gas,
    "700",
    x.journal,
    x.now + 3,
  );
  const observe = () => observeBaseBullAttestation(x.order, request, x.pinned, x.rpc);
  await expect(observe()).resolves.toBeNull();
  x.mine(x.pinned);
  await expect(observeBaseBullAttestation(lateOrder, lateRequest, x.pinned, x.rpc)).rejects.toThrow();
  vi.spyOn(Date, "now").mockReturnValue((x.terms.expires_at_seconds + 1000) * 1000);
  await expect(observe()).resolves.toMatchObject({
    transaction_hash: x.pinned,
    transaction_index: 1,
    block_number: 15,
    review_digest: hash(x.order.review),
    request_id: request.request_id,
  });
  x.state.history.push({ ...x.event, transactionHash: x.other, transactionIndex: "0x2" });
  await expect(observe()).resolves.toMatchObject({ transaction_hash: x.pinned });
  x.state.history[1].transactionIndex = "0x0";
  await expect(observe()).rejects.toThrow();
  x.state.history.pop();
  x.state.priorAttested = true;
  await expect(observe()).rejects.toThrow();
  x.state.priorAttested = false;
  x.tx.input = "0x";
  await expect(observe()).rejects.toThrow();
  x.tx.input = call.data;
  x.mined.timestamp = x.reviewed.timestamp;
  await expect(observe()).rejects.toThrow();
  x.mined.timestamp = "0x" + (x.now + 3).toString(16);
  x.reviewed.hash = x.other;
  await expect(observe()).rejects.toThrow();
});

it("refuses a mined copy of the call with a different reserved transaction envelope", async () => {
  const x = attestationFixture();
  const call = await prepareBaseBullAttestation(x.order, x.rpc);
  const request = prepareBaseBullAttestationRequest(x.order, call, gas, "700", x.journal, x.now);
  x.mine(x.pinned);

  for (const field of ["type", "nonce", "gas", "maxFeePerGas", "maxPriorityFeePerGas"] as const) {
    const original = x.tx[field];
    x.tx[field] = "0x42";
    await expect(observeBaseBullAttestation(x.order, request, x.pinned, x.rpc)).rejects.toThrow();
    x.tx[field] = original;
  }
  x.tx.accessList.push({ address: call.to, storageKeys: [] });
  await expect(observeBaseBullAttestation(x.order, request, x.pinned, x.rpc)).rejects.toThrow();
});
