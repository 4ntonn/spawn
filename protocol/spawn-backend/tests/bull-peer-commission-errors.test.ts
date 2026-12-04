import { describe, expect, it } from "vitest";
import { DomainError, hash } from "../src/common";
import { BullPeerCommissions } from "../src/external-work/bull-peer-commission";
import { TestSql } from "./sql";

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
});
