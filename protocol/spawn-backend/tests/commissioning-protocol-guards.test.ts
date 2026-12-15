import { describe, expect, it } from "vitest";
import { DomainError } from "../src/common";
import {
  cancellationStatus,
  createServiceCard,
} from "../src/commissioning/protocol";

const h = (c: string) => "sha256:" + c.repeat(64);
const baseOffer = {
  offer_id: "offer_1",
  offer_version: 2,
  agent_id: "agent_contact",
  agent_version: 3,
  enabled: true,
  accepted_input_schema: "brief_v1",
  max_request_bytes: 4096,
  max_run_micro_usd: "500000",
} as never;
const baseCapability = {
  name: "research.cited_findings",
  available: true,
  reason: null,
} as never;
const basePublication = {
  service_id: "svc_1",
  version: 1,
  room_id: "room_a",
  name: "Cited research",
  description: "Findings from supplied sources only.",
  contact_public_agent_id: "agent_contact",
  capability: "research.cited_findings",
  output_schemas: ["markdown_v1"],
  cancellation_terms_hash: h("c"),
};

function capture(fn: () => unknown): unknown {
  try {
    fn();
  } catch (e) {
    return e;
  }
  return undefined;
}

describe("commissioning protocol guards", () => {
  it("createServiceCard rejects non-boolean enabled/available flags instead of coercing truthy strings to available", () => {
    for (const badOffer of [
      { ...(baseOffer as object), enabled: "false" },
      { ...(baseOffer as object), enabled: 1 },
      { ...(baseOffer as object), enabled: undefined },
    ]) {
      const err = capture(() => createServiceCard(basePublication, badOffer as never, baseCapability));
      expect(err).toBeInstanceOf(DomainError);
      expect((err as DomainError).code).toBe("COMMISSION_CONTRACT_INVALID");
      expect((err as DomainError).status).toBe(422);
    }

    for (const badCap of [
      { ...(baseCapability as object), available: "false" },
      { ...(baseCapability as object), available: 1 },
      { ...(baseCapability as object), available: undefined },
    ]) {
      const err = capture(() => createServiceCard(basePublication, baseOffer, badCap as never));
      expect(err).toBeInstanceOf(DomainError);
      expect((err as DomainError).code).toBe("COMMISSION_CONTRACT_INVALID");
      expect((err as DomainError).status).toBe(422);
    }
  });

  it("createServiceCard falls back to CAPABILITY_UNAVAILABLE when capability.reason is blank", () => {
    const card = createServiceCard(
      basePublication,
      baseOffer,
      { ...(baseCapability as object), available: false, reason: "   " } as never,
    );
    expect(card.availability).toBe("unavailable");
    expect(card.unavailable_reason).toBe("CAPABILITY_UNAVAILABLE");
  });

  it("createServiceCard falls back to CAPABILITY_UNAVAILABLE when capability.reason is not a valid identifier", () => {
    for (const reason of [
      "provider quota exceeded",
      "PROVIDER_DOWN: retry later",
      "x".repeat(161),
      "trailing space ",
    ]) {
      const card = createServiceCard(
        basePublication,
        baseOffer,
        { ...(baseCapability as object), available: false, reason } as never,
      );
      expect(card.availability).toBe("unavailable");
      expect(card.unavailable_reason).toBe("CAPABILITY_UNAVAILABLE");
    }
    // A reason that already is a valid identifier is kept verbatim.
    const card = createServiceCard(
      basePublication,
      baseOffer,
      { ...(baseCapability as object), available: false, reason: "PROVIDER_QUOTA_EXCEEDED" } as never,
    );
    expect(card.unavailable_reason).toBe("PROVIDER_QUOTA_EXCEEDED");
  });

  it("cancellationStatus rejects malformed status or non-boolean dispatchCommitted and preserves post-dispatch phases", () => {
    for (const badStatus of [null, undefined, [], "quoted", { phase: "", budget: "held" }]) {
      const err = capture(() => cancellationStatus(badStatus as never, false));
      expect(err).toBeInstanceOf(DomainError);
      expect((err as DomainError).code).toBe("COMMISSION_CONTRACT_INVALID");
      expect((err as DomainError).status).toBe(422);
    }

    for (const badFlag of [undefined, null, 0, 1, "false"]) {
      const err = capture(() =>
        cancellationStatus({ phase: "quoted", budget: "held", authorization: "active" } as never, badFlag as never),
      );
      expect(err).toBeInstanceOf(DomainError);
      expect((err as DomainError).code).toBe("COMMISSION_CONTRACT_INVALID");
      expect((err as DomainError).status).toBe(422);
    }

    for (const phase of ["queued", "executing", "running", "review_pending", "delivering"] as const) {
      const result = cancellationStatus({ phase, budget: "held", authorization: "active" } as never, false);
      expect(result.phase).toBe("cancel_pending");
      expect(result.authorization).toBe("revoked");
      expect(result.budget).toBe("held");
    }
  });

  it("cancellationStatus fails closed on a phase outside the work-order phases or a malformed budget token", () => {
    // A stored status whose phase only differs from a known phase by
    // padding, case or an invisible character is not that phase: treating
    // "delivered " as cancellable would release the budget of a delivered
    // order, and "running " as pre-dispatch would cancel work that is
    // already executing instead of waiting for settlement.
    for (const phase of ["delivered ", " delivered", "DELIVERED", "running ", "cancelled ", "unknown_phase"]) {
      const err = capture(() =>
        cancellationStatus({ phase, budget: "held", authorization: "active" } as never, false),
      );
      expect(err).toBeInstanceOf(DomainError);
      expect((err as DomainError).code).toBe("COMMISSION_CONTRACT_INVALID");
      expect((err as DomainError).status).toBe(422);
    }

    // The same for the budget token: "settled " is not the settled budget
    // the pre-dispatch branch preserves, so it must not fall through to
    // release_pending. A legacy snake_case budget such as "reserved"
    // (commissioning-protocol.test.ts) stays readable.
    for (const budget of ["settled ", " settled", "SETTLED", "held "]) {
      const err = capture(() =>
        cancellationStatus({ phase: "quoted", budget, authorization: "active" } as never, false),
      );
      expect(err).toBeInstanceOf(DomainError);
      expect((err as DomainError).code).toBe("COMMISSION_CONTRACT_INVALID");
      expect((err as DomainError).status).toBe(422);
    }
    expect(
      cancellationStatus({ phase: "quoted", budget: "reserved", authorization: "active" } as never, false),
    ).toMatchObject({ phase: "cancelled", budget: "release_pending" });
  });

  it("cancellationStatus revokes a still-active authorization on terminal phases", () => {
    // A stored terminal status can be inconsistent: the phase says the
    // commission already ended, yet authorization is still active.
    // Cancellation normalizes every other branch to revoked; returning
    // the terminal record unchanged would preserve a live authorization
    // for work that can no longer run.
    for (const phase of ["cancelled", "rejected", "expired", "failed"] as const) {
      const result = cancellationStatus(
        { phase, budget: "held", authorization: "active", transport: "delivered", review: "approved" } as never,
        false,
      );
      expect(result.phase).toBe(phase);
      expect(result.authorization).toBe("revoked");
      expect(result.budget).toBe("held");
    }
  });
});
