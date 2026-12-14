import { describe, expect, it } from "vitest";
import { createOutsourceProposal } from "../src/core/owner-approved-outsource";

const hash = `sha256:${"a".repeat(64)}`;
const capability = "research.cited_findings" as const;
const request = {
  room_id: "receiver-room",
  service_id: "svc-1",
  service_hash: hash,
  origin_goal_id: "goal-1",
  capability,
  commission_id: "comm-1",
  quote_hash: hash,
  brief_hash: hash,
  idempotency_key: "key-1",
};
function authority(missing: string[], capabilities: string[]) {
  return {
    now_ms: 1000,
    source: {
      owner_id: "owner-1",
      project_id: "project-1",
      room_id: "source-room",
      revision: 1,
      lease_generation: 1,
      origin_goal_id: "goal-1",
      decision_hash: hash,
      missing,
    },
    receiver: {
      room_id: "receiver-room",
      revision: 1,
      lease_generation: 1,
      admission_revision: 1,
      accepts_requests: true,
    },
    routes: [
      {
        room_id: "receiver-room",
        service_id: "svc-1",
        service_hash: hash,
        quote_required: true as const,
        capabilities,
      },
    ],
    quote: {
      room_id: "receiver-room",
      service_id: "svc-1",
      service_hash: hash,
      owner_id: "owner-1",
      project_id: "project-1",
      commission_id: "comm-1",
      revision: 1,
      state: "quoted",
      source_room_id: "source-room",
      source_room_revision: 1,
      receiver_revision: 1,
      executor_pin_hash: hash,
      brief_hash: hash,
      quote_hash: hash,
      cost_max_micro_usd: "100",
      max_budget_micro_usd: "200",
      expires_at_ms: 2000,
    },
  };
}

describe("owner-approved outsource capability lists", () => {
  it("accepts distinct missing and route capabilities", () => {
    const proposal = createOutsourceProposal(
      request,
      authority([capability], [capability]) as never,
    );
    expect(proposal.status).toBe("approval_required");
  });

  it("refuses the same capability twice in missing or a route", () => {
    expect(() =>
      createOutsourceProposal(
        request,
        authority([capability, capability], [capability]) as never,
      ),
    ).toThrow("OUTSOURCE_AUTHORITY_UNAVAILABLE");
    expect(() =>
      createOutsourceProposal(
        request,
        authority([capability], [capability, capability]) as never,
      ),
    ).toThrow("OUTSOURCE_AUTHORITY_UNAVAILABLE");
  });
});
