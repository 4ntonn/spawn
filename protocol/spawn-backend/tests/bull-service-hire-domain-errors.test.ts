import { describe, expect, it } from "vitest";
import { DomainError } from "../src/common";
import {
  BullServiceRegistry,
  type BullBuyer,
  type BullProviderSource,
} from "../src/external-work/bull-services";
import { TestSql } from "./sql";

const now = 1_800_000_000_000;
const wallet = (ch: string) => "0x" + ch.repeat(40);

function validSource(): BullProviderSource {
  return {
    provider: {
      owner_id: "seller-owner",
      project_id: "seller-project",
      installation_id: "seller",
      payee: wallet("a"),
      arbiter: wallet("b"),
      card: {
        schema_version: "room_service.v1",
        service_id: "service.review",
        version: 1,
        room_id: "engineering",
        name: "Review",
        description: "Summary",
        contact_public_agent_id: "agent-1",
        offer_id: "offer-1",
        offer_version: 1,
        availability: "available",
        supported_templates: ["review"],
        supported_chains: ["base"],
        min_micro_usdc: "1000000",
        max_micro_usdc: "100000000",
        max_duration_seconds: 3600,
        unavailable_reason: null,
      } as unknown as BullProviderSource["provider"]["card"],
    } as unknown as BullProviderSource["provider"],
    participant: {
      installation_id: "seller",
      bot_name: "seller-bot",
      active: true,
      can_read: true,
      can_write: true,
    },
    grant_expires_at_ms: now + 60_000,
    available_slots: 2,
  };
}

const buyer: BullBuyer = {
  owner_id: "buyer-owner",
  project_id: "buyer-project",
  installation_id: "buyer",
};

const sellerOwner: BullBuyer = {
  owner_id: "seller-owner",
  project_id: "seller-project",
  installation_id: "seller",
};

describe("BullServiceRegistry DomainError normalization", () => {
  it("normalizes malformed source.provider to DomainError 409 BULL_SERVICE_SOURCE_MISMATCH", () => {
    const sql = new TestSql();
    const tx = <T>(fn: () => T) => sql.transaction(fn);
    const badSource = validSource();
    (badSource.provider as { payee: string }).payee = "not-an-address";

    const registry = new BullServiceRegistry(
      sql,
      tx,
      () => badSource,
      () => ({ deliverable_digest: "sha256:" + "0".repeat(64), criteria_digest: "sha256:" + "1".repeat(64) }),
      () => now,
    );

    let caught: unknown;
    try {
      registry.ownerView(sellerOwner, "engineering", "service.review");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(DomainError);
    expect((caught as DomainError).code).toBe("BULL_SERVICE_SOURCE_MISMATCH");
    expect((caught as DomainError).status).toBe(409);
  });

  it("normalizes malformed origin requirements to DomainError 403 BULL_HIRE_ORIGIN_DENIED", () => {
    const sql = new TestSql();
    const tx = <T>(fn: () => T) => sql.transaction(fn);
    const goodSource = validSource();

    const registry = new BullServiceRegistry(
      sql,
      tx,
      () => goodSource,
      () => ({ deliverable_digest: "bad", criteria_digest: "bad" }),
      () => now,
    );

    let caught: unknown;
    try {
      registry.select(buyer, {
        origin_room_id: "origin",
        work_order_id: "wo-1",
        room_id: "engineering",
        service_id: "service.review",
        service_revision: "rev-1",
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(DomainError);
    expect((caught as DomainError).code).toBe("BULL_HIRE_ORIGIN_DENIED");
    expect((caught as DomainError).status).toBe(403);
  });
});
