import { describe, expect, it } from "vitest";
import { DomainError, hash } from "../src/common";
import {
  observeBaseBullAttestation,
  prepareBaseBullAttestation,
  prepareBaseBullAttestationRequest,
  type BaseBullAttestationCall,
  type BullBaseAttestationRequest,
} from "../src/external-work/bull-base-attestation";
import {
  attestationFixture,
  attestationGas as gas,
} from "./bull-base-attestation-fixture";

function expectMismatch(fn: () => unknown) {
  try {
    fn();
    expect.unreachable();
  } catch (err) {
    expect(err).toBeInstanceOf(DomainError);
    expect((err as DomainError).code).toBe("BULL_ATTESTATION_MISMATCH");
    expect((err as DomainError).status).toBe(409);
  }
}

async function expectAsyncMismatch(fn: () => Promise<unknown>) {
  try {
    await fn();
    expect.unreachable();
  } catch (err) {
    expect(err).toBeInstanceOf(DomainError);
    expect((err as DomainError).code).toBe("BULL_ATTESTATION_MISMATCH");
    expect((err as DomainError).status).toBe(409);
  }
}

describe("bull-base-attestation descriptor and decode guards", () => {
  it("rejects null, throwing getter, and prototype-inherited observed call in prepareBaseBullAttestationRequest as BULL_ATTESTATION_MISMATCH", async () => {
    const x = attestationFixture();
    const call = await prepareBaseBullAttestation(x.order, x.rpc);

    for (const badObserved of [null, undefined, []]) {
      expectMismatch(() =>
        prepareBaseBullAttestationRequest(
          x.order,
          badObserved as unknown as BaseBullAttestationCall,
          gas,
          "100",
          x.journal,
          x.now,
        ),
      );
    }

    const throwingObserved = {
      ...call,
      get anchor_block_hash() {
        throw new Error("hostile observed getter");
      },
    };
    expectMismatch(() =>
      prepareBaseBullAttestationRequest(
        x.order,
        throwingObserved as unknown as BaseBullAttestationCall,
        gas,
        "100",
        x.journal,
        x.now,
      ),
    );

    const inheritedObserved = Object.create(call);
    expectMismatch(() =>
      prepareBaseBullAttestationRequest(
        x.order,
        inheritedObserved as unknown as BaseBullAttestationCall,
        gas,
        "100",
        x.journal,
        x.now,
      ),
    );
  });

  it("rejects null, throwing getter, prototype-inherited request, and malformed unsigned_transaction in observeBaseBullAttestation as BULL_ATTESTATION_MISMATCH", async () => {
    const x = attestationFixture();
    const call = await prepareBaseBullAttestation(x.order, x.rpc);
    const validRequest = prepareBaseBullAttestationRequest(
      x.order,
      call,
      gas,
      "100",
      x.journal,
      x.now,
    );
    const txHash = "0x" + "c".repeat(64);

    for (const badRequest of [null, undefined, []]) {
      await expectAsyncMismatch(() =>
        observeBaseBullAttestation(
          x.order,
          badRequest as unknown as BullBaseAttestationRequest,
          txHash,
          x.rpc,
        ),
      );
    }

    const throwingRequest = {
      ...validRequest,
      get unsigned_transaction() {
        throw new Error("hostile request getter");
      },
    };
    await expectAsyncMismatch(() =>
      observeBaseBullAttestation(
        x.order,
        throwingRequest as unknown as BullBaseAttestationRequest,
        txHash,
        x.rpc,
      ),
    );

    const inheritedRequest = Object.create(validRequest);
    await expectAsyncMismatch(() =>
      observeBaseBullAttestation(
        x.order,
        inheritedRequest as unknown as BullBaseAttestationRequest,
        txHash,
        x.rpc,
      ),
    );

    const { request_id: _old, ...body } = validRequest;
    const malformedBody = { ...body, unsigned_transaction: "0x1234" };
    const malformedRequest = {
      ...malformedBody,
      request_id: hash(malformedBody),
    } as unknown as BullBaseAttestationRequest;
    await expectAsyncMismatch(() =>
      observeBaseBullAttestation(x.order, malformedRequest, txHash, x.rpc),
    );
  });
});
