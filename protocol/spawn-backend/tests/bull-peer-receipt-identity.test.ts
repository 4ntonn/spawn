import { describe, expect, it } from "vitest";
import { hash } from "../src/common";
import { BullPeerCommissions } from "../src/external-work/bull-peer-commission";
import { TestSql } from "./sql";

const request = {
  parent_order_id: "parent-order",
  stage_id: "review-edit",
  stage_revision: 3,
  buyer: { project_id: "project-buyer", installation_id: "buyer", room_id: "room-buyer" },
  provider: { project_id: "project-provider", installation_id: "seller", room_id: "room-provider" },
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

function parentWithReceipt(receipt: unknown) {
  const sql = new TestSql();
  // The host authority approves based on the request; the stored receipt
  // itself must still be this row's outcome before it is replayed.
  const parent = new BullPeerCommissions(
    sql,
    (fn) => sql.transaction(fn),
    {
      canReceive: () => true,
      canReconcileRefund: () => true,
      canReconcileUnreviewedRelease: () => true,
    } as never,
    () => 1800000000000,
  );
  sql.db
    .prepare(
      "INSERT INTO bull_peer_commissions(source_project,source_room,parent_order,stage,revision,child,digest,request,receipt) VALUES(?,?,?,?,?,?,?,?,?)",
    )
    .run(
      "project-buyer",
      "room-buyer",
      "parent-order",
      "review-edit",
      3,
      "child-1",
      hash("digest"),
      JSON.stringify(request),
      JSON.stringify(receipt),
    );
  return parent;
}

const corrupt = expect.objectContaining({
  code: "BULL_PEER_RECEIPT_CORRUPT",
  status: 500,
});

describe("BullPeerCommissions stored receipt identity", () => {
  it("refuses a receipt swapped in from another child order", async () => {
    const parent = parentWithReceipt({
      outcome: "refunded",
      child_order_id: "child-other",
      order_digest: hash("other digest"),
      principal_micro_usdc: "25000000",
      settlement_tx: "0x" + "f".repeat(64),
    });
    await expect(
      parent.receive("child-1", async () => null, async () => new Uint8Array()),
    ).rejects.toThrow(corrupt);
  });

  it("refuses a shapeless or unknown-outcome stored receipt", async () => {
    for (const receipt of [
      {},
      [],
      {
        outcome: "paid_out",
        child_order_id: "child-1",
        order_digest: hash("digest"),
        principal_micro_usdc: "25000000",
        settlement_tx: "0x" + "f".repeat(64),
      },
      {
        outcome: "refunded",
        child_order_id: "child-1",
        order_digest: hash("digest"),
        principal_micro_usdc: "abc",
        settlement_tx: "0x" + "f".repeat(64),
      },
      {
        outcome: "released_unreviewed",
        child_order_id: "child-1",
        order_digest: hash("digest"),
        principal_micro_usdc: "-5",
        settlement_tx: "0x" + "f".repeat(64),
      },
      {
        outcome: "returned",
        child_order_id: "child-1",
        order_digest: hash("digest"),
        job_id: "child-other",
        artifact_hash: hash("artifact"),
        artifact_revision: 1,
        delivery_receipt_id: "delivery-1",
        review_receipt_id: "review-1",
        settlement_tx: "0x" + "f".repeat(64),
      },
    ]) {
      const parent = parentWithReceipt(receipt);
      await expect(
        parent.receive("child-1", async () => null, async () => new Uint8Array()),
      ).rejects.toThrow(corrupt);
    }
  });

  it("still replays this row's own stored receipt", async () => {
    const receipt = {
      outcome: "refunded",
      child_order_id: "child-1",
      order_digest: hash("digest"),
      principal_micro_usdc: "25000000",
      settlement_tx: "0x" + "f".repeat(64),
    };
    const parent = parentWithReceipt(receipt);
    await expect(
      parent.receive("child-1", async () => null, async () => new Uint8Array()),
    ).resolves.toEqual(receipt);
  });
});
