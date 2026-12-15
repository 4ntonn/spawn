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

  it("rejects a corrupt enrolment row in ownerView with DomainError 500 BULL_ENROLLMENT_CORRUPT", () => {
    const sql = new TestSql();
    const tx = <T>(fn: () => T) => sql.transaction(fn);
    const registry = new BullServiceRegistry(
      sql,
      tx,
      () => validSource(),
      () => ({
        deliverable_digest: "sha256:" + "0".repeat(64),
        criteria_digest: "sha256:" + "1".repeat(64),
      }),
      () => now,
    );
    sql.exec(
      "INSERT INTO bull_service_enrollments VALUES(?,?,?,?,?,?)",
      "engineering",
      "service.review",
      "corrupt",
      null,
      "seller-owner",
      "seller-project",
    );
    let caught: unknown;
    try {
      registry.ownerView(sellerOwner, "engineering", "service.review");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(DomainError);
    expect((caught as DomainError).code).toBe("BULL_ENROLLMENT_CORRUPT");
    expect((caught as DomainError).status).toBe(500);
  });

  it("fails closed on non-positive, non-integer, or throwing clocks in BullServiceRegistry", () => {
    const sql = new TestSql();
    const tx = <T>(fn: () => T) => sql.transaction(fn);
    const expiredSource: BullProviderSource = {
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
        price_micro_usdc: "25000000",
        turnaround_ms: 3600000,
        reviewer_id: "reviewer-public",
        qualification_evidence_hash: hash("evidence"),
      },
      participant: {
        installation_id: "seller",
        bot_name: "Engineer",
        active: true,
        can_read: true,
        can_write: true,
      },
      grant_expires_at_ms: now - 1_000,
      available_slots: 1,
    };
    let currentNow = now;
    const registry = new BullServiceRegistry(
      sql,
      tx,
      () => expiredSource,
      () => ({ deliverable_digest: hash("d"), criteria_digest: hash("c") }),
      () => currentNow,
    );

    // Sanity: at valid current time, the expired grant is unavailable (not live).
    expect(() =>
      registry.ownerView(sellerOwner, "engineering", "service.review"),
    ).toThrow("BULL_SERVICE_NOT_FOUND");

    for (const badNow of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
      currentNow = badNow;
      expect(() =>
        registry.ownerView(sellerOwner, "engineering", "service.review"),
      ).toThrow(
        expect.objectContaining({
          code: "BULL_SERVICE_SOURCE_MISMATCH",
          status: 409,
        }),
      );
    }

    const throwingRegistry = new BullServiceRegistry(
      sql,
      tx,
      () => expiredSource,
      () => ({ deliverable_digest: hash("d"), criteria_digest: hash("c") }),
      () => {
        throw new Error("clock unavailable");
      },
    );
    expect(() =>
      throwingRegistry.ownerView(sellerOwner, "engineering", "service.review"),
    ).toThrow(
      expect.objectContaining({
        code: "BULL_SERVICE_SOURCE_MISMATCH",
        status: 409,
      }),
    );
  });
});

describe("BullServiceRegistry enrollment retry", () => {
  it("replays an installed enable after the provider changes or withdraws", () => {
    const sql = new TestSql();
    const tx = <T>(fn: () => T) => sql.transaction(fn);
    let source: BullProviderSource | null = {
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
        price_micro_usdc: "25000000",
        turnaround_ms: 3600000,
        reviewer_id: "reviewer-public",
        qualification_evidence_hash: hash("evidence"),
      },
      participant: {
        installation_id: "seller",
        bot_name: "Engineer",
        active: true,
        can_read: true,
        can_write: true,
      },
      available_slots: 1,
      grant_expires_at_ms: now + 60_000,
    } as unknown as BullProviderSource;
    const registry = new BullServiceRegistry(
      sql,
      tx,
      () => source,
      () => ({ deliverable_digest: hash("d"), criteria_digest: hash("c") }),
      () => now,
    );
    const digest = registry.ownerView(
      sellerOwner,
      "engineering",
      "service.review",
    ).provider_digest!;
    const enable = {
      enabled: true as const,
      expected_generation: 0,
      provider_digest: digest,
    };
    expect(
      registry.setEnrollment(sellerOwner, "engineering", "service.review", enable),
    ).toMatchObject({ generation: 1, enrolled: true });

    // The provider republishes at a new price before the lost response is
    // retried: the exact replay must return the installed state (now not
    // enrolled against the live digest), not BULL_SERVICE_CHANGED.
    source = {
      ...source,
      provider: { ...source.provider, price_micro_usdc: "26000000" },
    } as BullProviderSource;
    expect(
      registry.setEnrollment(sellerOwner, "engineering", "service.review", enable),
    ).toMatchObject({ generation: 1, enrolled: false });

    // Same for a withdrawn provider.
    source = null;
    expect(
      registry.setEnrollment(sellerOwner, "engineering", "service.review", enable),
    ).toMatchObject({ generation: 1, enrolled: false, provider_digest: null });
  });
});
