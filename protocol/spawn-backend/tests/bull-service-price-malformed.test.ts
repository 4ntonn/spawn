import { describe, expect, it } from "vitest";
import { DomainError, hash } from "../src/common";
import {
  BullServiceRegistry,
  type BullBuyer,
  type BullProviderSource,
} from "../src/external-work/bull-services";
import { TestSql } from "./sql";

const now = 1_800_000_000_000;
const wallet = (ch: string) => "0x" + ch.repeat(40);
const sellerOwner: BullBuyer = {
  owner_id: "seller-owner",
  project_id: "seller-project",
  installation_id: "seller",
};

function sourceWithPrice(price: string): BullProviderSource {
  return {
    provider: {
      owner_id: "seller-owner",
      project_id: "seller-project",
      installation_id: "seller",
      grant_id: "seller-grant",
      grant_epoch: 1,
      publication_hash: hash("published-owner-service-v1"),
      card: {
        schema_version: "room_service.v1",
        service_id: "service.review",
        room_id: "engineering",
        version: 1,
        name: "Engineering review",
        description: "One accepted compatibility report",
        contact_public_agent_id: "public-engineer",
        offer_id: "offer",
        offer_version: 1,
        agent_version: 1,
        capability: "review",
        input_schema: "brief_v1",
        output_schemas: ["report_v1"],
        max_request_bytes: 1024,
        max_run_micro_usd: "1000",
        cancellation_terms_hash: hash("cancellation"),
        availability: "available",
        unavailable_reason: null,
      },
      payee: wallet("2"),
      arbiter: wallet("3"),
      chain: "base",
      currency: "USDC",
      price_micro_usdc: price,
      turnaround_ms: 3600000,
      reviewer_id: "reviewer-public",
      qualification_evidence_hash: hash("evidence"),
    } as unknown as BullProviderSource["provider"],
    participant: {
      installation_id: "seller",
      bot_name: "Engineer",
      active: true,
      can_read: true,
      can_write: true,
    },
    available_slots: 1,
    grant_expires_at_ms: now + 5000,
  };
}

function registryWithPrice(price: string) {
  const sql = new TestSql();
  const tx = <T>(fn: () => T) => sql.transaction(fn);
  return new BullServiceRegistry(
    sql,
    tx,
    () => sourceWithPrice(price),
    () => ({
      deliverable_digest: hash("deliverable"),
      criteria_digest: hash("criteria"),
    }),
    () => now,
  );
}

describe("BullServiceRegistry malformed provider price", () => {
  it.each(["abc", "1.25", "0", "-5"])(
    "refuses price_micro_usdc %s as DomainError 409 BULL_SERVICE_SOURCE_MISMATCH",
    (price) => {
      let caught: unknown;
      try {
        registryWithPrice(price).ownerView(
          sellerOwner,
          "engineering",
          "service.review",
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DomainError);
      expect((caught as DomainError).code).toBe(
        "BULL_SERVICE_SOURCE_MISMATCH",
      );
      expect((caught as DomainError).status).toBe(409);
    },
  );

  it("still reads a valid positive price", () => {
    const view = registryWithPrice("25000000").ownerView(
      sellerOwner,
      "engineering",
      "service.review",
    );
    expect(view).toBeTruthy();
  });
});
