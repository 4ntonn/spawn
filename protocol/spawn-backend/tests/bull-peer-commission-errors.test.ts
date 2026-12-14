import { createHash } from "node:crypto";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { DomainError, hash } from "../src/common";
import { BullPeerCommissions, type PeerCommissionRequest } from "../src/external-work/bull-peer-commission";
import { TestSql } from "./sql";

type Es2024ArrayBuffer = ArrayBuffer & {
  resize(newByteLength: number): void;
  transfer(): ArrayBuffer;
};

function expectDomainError(fn: () => unknown, code: string, status: number) {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(DomainError);
  expect((caught as DomainError).code).toBe(code);
  expect((caught as DomainError).status).toBe(status);
}

const validRequest = {
  parent_order_id: "parent-order",
  stage_id: "review-edit",
  stage_revision: 3,
  buyer: {
    project_id: "project-buyer",
    installation_id: "buyer",
    room_id: "room-buyer",
  },
  provider: {
    project_id: "project-provider",
    installation_id: "seller",
    room_id: "room-provider",
  },
  selected_input: {
    artifact_id: "artifact-1",
    revision: 1,
    content_hash: hash("content"),
    export_grant_id: "grant-1",
    export_grant_epoch: 4,
    license_hash: hash("license"),
    classification: "private",
  },
  service_revision: hash("service revision"),
  max_micro_usdc: "25000000",
};

describe("bull-peer-commission DomainError normalization", () => {
  it("raises 422 BULL_PEER_COMMISSION_INVALID instead of ZodError on a malformed bind request", () => {
    const sql = new TestSql();
    const parent = new BullPeerCommissions(
      sql,
      (fn) => sql.transaction(fn),
      {} as never,
      () => 1800000000000,
    );
    try {
      for (const malformed of [
        null,
        {},
        { ...validRequest, stage_revision: 0 },
        { ...validRequest, max_micro_usdc: "0" },
        {
          ...validRequest,
          buyer: { ...validRequest.buyer, room_id: "" },
        },
        { ...validRequest, service_revision: "not-a-digest" },
      ]) {
        expectDomainError(
          () => parent.bind(malformed as never, {} as never),
          "BULL_PEER_COMMISSION_INVALID",
          422,
        );
      }
    } finally {
      sql.db.close();
    }
  });

  it("hardens Uint8Array snapshots in readSelectedInput, bounded stream chunks, and receiveSelectedOutput", async () => {
    const payload = new Uint8Array([1, 2, 3, 4, 5, 6]);
    const payloadHash = "sha256:" + createHash("sha256").update(payload).digest("hex");

    const ab = new ArrayBuffer(payload.byteLength) as Es2024ArrayBuffer;
    const detached = new Uint8Array(ab);
    ab.transfer();

    const rab = new (ArrayBuffer as unknown as new (len: number, opts: { maxByteLength: number }) => Es2024ArrayBuffer)(
      payload.byteLength,
      { maxByteLength: payload.byteLength + 16 },
    );
    const oob = new Uint8Array(rab, 0, payload.byteLength);
    rab.resize(2);

    const { proxy: revoked, revoke } = Proxy.revocable(new Uint8Array(payload), {});
    revoke();

    class ForgedChunk extends Uint8Array {
      override get byteLength() {
        return payload.byteLength;
      }
    }
    const forgedChunk = new ForgedChunk(payload.byteLength + 8);
    const crossRealm = vm.runInNewContext(`new Uint8Array(${JSON.stringify([...payload])})`) as Uint8Array;

    const sql = new TestSql();
    try {
      const parent = new BullPeerCommissions(
        sql,
        (fn) => sql.transaction(fn),
        {
          canCommission: () => true,
          reserveBudget: () => true,
          canReleaseInput: () => true,
          canReceive: () => true,
          canReconcileRefund: () => true,
          applyRefund: () => true,
          apply: () => true,
        },
        () => 1_800_000_000_000,
      );

      const req: PeerCommissionRequest = {
        ...validRequest,
        selected_input: { ...validRequest.selected_input, classification: "private" as const, content_hash: payloadHash },
      };
      const terms = {
        order_id: "child-order-1",
        buyer_installation: req.buyer.installation_id,
        seller_installation: req.provider.installation_id,
        service_revision: req.service_revision,
        peer_request_digest: hash(req),
        chain: "base" as const,
        currency: "usdc" as const,
        amount_micro: "1000000",
        expires_at_seconds: 1_900_000_000,
      };
      parent.bind(req, terms as never);

      const recipient = {
        owner_id: "seller-owner",
        project_id: req.provider.project_id,
        installation_id: req.provider.installation_id,
        room_ids: [req.provider.room_id],
        job_ids: [terms.order_id, "child-order-2"],
        scopes: ["artifacts:read_selected"],
        expires_at_ms: 1_900_000_000_000,
      };

      const childRunning = {
        order_id: terms.order_id,
        job_id: terms.order_id,
        order_digest: hash(terms),
        status: "funded" as const,
        terms,
        approvals: { seller: { owner_id: recipient.owner_id } },
        result: null,
        settlement: null,
      };

      for (const bad of [detached, oob, new Uint16Array([1, 2]) as unknown as Uint8Array]) {
        await expect(
          parent.releaseInput(
            terms.order_id,
            recipient as never,
            async () => childRunning as never,
            async () => bad,
          ),
        ).rejects.toMatchObject({ code: "BULL_PEER_ARTIFACT_MISMATCH", status: 409 });
      }
      await expect(
        parent.releaseInput(
          terms.order_id,
          recipient as never,
          async () => childRunning as never,
          async () => crossRealm,
        ),
      ).resolves.toEqual(payload);

      // Bounded stream input path
      const boundedReq: PeerCommissionRequest = {
        ...req,
        stage_revision: 4,
        selected_input_policy: {
          schema: "bull_peer_selected_input.v1",
          media_type: "application/octet-stream",
          byte_length: payload.byteLength,
          max_bytes: 1024,
        },
      };
      const boundedTerms = {
        ...terms,
        order_id: "child-order-2",
        peer_request_digest: hash(boundedReq),
      };
      parent.bind(boundedReq, boundedTerms as never);
      const boundedChild = {
        order_id: boundedTerms.order_id,
        job_id: boundedTerms.order_id,
        order_digest: hash(boundedTerms),
        status: "funded" as const,
        terms: boundedTerms,
        approvals: { seller: { owner_id: recipient.owner_id } },
        result: null,
        settlement: null,
      };
      for (const badChunk of [detached, oob, revoked, forgedChunk]) {
        await expect(
          parent.releaseBoundedInput(
            boundedTerms.order_id,
            recipient as never,
            async () => boundedChild as never,
            async () => ({
              byte_length: payload.byteLength,
              media_type: "application/octet-stream",
              body: new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(badChunk);
                  controller.close();
                },
              }),
            }),
          ),
        ).rejects.toMatchObject({ code: "BULL_PEER_ARTIFACT_MISMATCH", status: 409 });
      }
      await expect(
        parent.releaseBoundedInput(
          boundedTerms.order_id,
          recipient as never,
          async () => boundedChild as never,
          async () => ({
            byte_length: payload.byteLength,
            media_type: "application/octet-stream",
            body: new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(crossRealm);
                controller.close();
              },
            }),
          }),
        ),
      ).resolves.toEqual(payload);

      // Legacy receive path
      const delivery = {
        artifact_hash: payloadHash,
        artifact_id: "res-1",
      };
      const childDelivered = {
        ...childRunning,
        status: "released" as const,
        delivery,
        review: {
          decision: "accept" as const,
          order_digest: hash(terms),
          delivery,
        },
        terminal: {
          kind: "release" as const,
          tx_hash: "0x" + "1".repeat(64),
          settled_at_ms: 1_800_000_020_000,
        },
      };
      for (const bad of [detached, oob, new Uint16Array([1, 2]) as unknown as Uint8Array]) {
        await expect(
          parent.receive(
            terms.order_id,
            async () => childDelivered as never,
            async () => bad,
          ),
        ).rejects.toMatchObject({ code: "BULL_PEER_ARTIFACT_MISMATCH", status: 409 });
      }
      const received = await parent.receive(
        terms.order_id,
        async () => childDelivered as never,
        async () => crossRealm,
      );
      expect(received.outcome).toBe("returned");
    } finally {
      sql.db.close();
    }
  });

  it("fails closed on non-positive, non-integer, or throwing clocks in inputAccess", async () => {
    const payload = new Uint8Array([1, 2, 3, 4]);
    const payloadHash = "sha256:" + createHash("sha256").update(payload).digest("hex");
    const req: PeerCommissionRequest = {
      ...validRequest,
      selected_input: {
        ...validRequest.selected_input,
        classification: "private",
        content_hash: payloadHash,
      },
    };
    const terms = {
      order_id: "child-order-clock",
      chain: "base",
      currency: "usdc",
      amount_micro: "1000000",
      buyer_installation: req.buyer.installation_id,
      seller_installation: req.provider.installation_id,
      service_revision: req.service_revision,
      peer_request_digest: hash(req),
      expires_at_seconds: 1_800_000_010,
    };
    const recipient = {
      owner_id: "seller-owner",
      project_id: req.provider.project_id,
      installation_id: req.provider.installation_id,
      room_ids: [req.provider.room_id],
      job_ids: [terms.order_id],
      scopes: ["artifacts:read_selected"],
      expires_at_ms: 1_800_000_010_000,
    };
    const childRunning = {
      order_id: terms.order_id,
      job_id: terms.order_id,
      order_digest: hash(terms),
      status: "funded" as const,
      terms,
      approvals: { seller: { owner_id: recipient.owner_id } },
      result: null,
      settlement: null,
    };
    const authority = {
      canCommission: () => true,
      reserveBudget: () => true,
      canReleaseInput: () => true,
      canReceive: () => true,
      canReconcileRefund: () => true,
      applyRefund: () => true,
      apply: () => true,
    };

    const sql = new TestSql();
    try {
      let currentNow = 1_800_000_000_000;
      const parent = new BullPeerCommissions(
        sql,
        (fn) => sql.transaction(fn),
        authority as never,
        () => currentNow,
      );
      parent.bind(req, terms as never);

      for (const badNow of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
        currentNow = badNow;
        await expect(
          parent.releaseInput(
            terms.order_id,
            recipient as never,
            async () => childRunning as never,
            async () => payload,
          ),
        ).rejects.toMatchObject({ code: "BULL_PEER_INPUT_DENIED", status: 403 });
      }

      const throwingParent = new BullPeerCommissions(
        sql,
        (fn) => sql.transaction(fn),
        authority as never,
        () => {
          throw new Error("clock unavailable");
        },
      );
      await expect(
        throwingParent.releaseInput(
          terms.order_id,
          recipient as never,
          async () => childRunning as never,
          async () => payload,
        ),
      ).rejects.toMatchObject({ code: "BULL_PEER_INPUT_DENIED", status: 403 });
    } finally {
      sql.db.close();
    }
  });
});
