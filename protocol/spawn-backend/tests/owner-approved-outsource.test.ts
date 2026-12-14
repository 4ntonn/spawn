import { expect, it } from "vitest";
import { hash } from "../src/common";
import {
  authorizeOutsourceHandoff,
  createOutsourceProposal,
} from "../src/core/owner-approved-outsource";

import {
  outsourceAgentCommand,
  outsourceOwnerCommand,
  outsourceStatus,
} from "../src/core/owner-approved-outsource-contracts";
import { route, request, current } from "./owner-approved-outsource-fixture";
function pending() {
  const proposal = createOutsourceProposal(request, current);
  const approve = {
    action: "approve",
    proposal_id: proposal.proposal_id,
    expected_revision: proposal.revision,
    request_hash: proposal.request_hash,
    quote_hash: request.quote_hash,
    max_budget_micro_usd: "50",
    expires_at_ms: 3000,
    idempotency_key: "approval-one",
  };
  return { proposal, approve };
}
it("returns a deterministic review only, with no charge or dispatch", () => {
  const { proposal, approve } = pending();
  expect(
    createOutsourceProposal(request, { ...current, now_ms: 2000 }),
  ).toEqual(proposal);
  expect(proposal).toMatchObject({
    status: "approval_required",
    authorizes_charge: false,
    revision: 1,
  });
  expect(
    authorizeOutsourceHandoff(proposal, approve, current, "owner_a"),
  ).toMatchObject({
    commission_id: "quote_a",
    expected_revision: 1,
    quote_hash: request.quote_hash,
  });
});
it("does not upgrade catalogue estimates, discovery or another native quote into a service", () => {
  for (const altered of [
    { ...current, routes: [] },
    { ...current, routes: [...current.routes, ...current.routes] },
    { ...current, quote: { ...current.quote, service_id: "catalogue" } },
    {
      ...current,
      quote: { ...current.quote, brief_hash: hash("other brief") },
    },
    { ...current, source: { ...current.source, missing: [] } },
    { ...current, receiver: { ...current.receiver, accepts_requests: false } },
    { ...current, quote: { ...current.quote, state: "accepted" } },
  ])
    expect(() => createOutsourceProposal(request, altered)).toThrow();
  expect(() =>
    createOutsourceProposal({ ...request, base_price_micro_usd: "1" }, current),
  ).toThrow();
});
it("rechecks receiver, lease, decision, quote and scope immediately before handoff", () => {
  const { proposal, approve } = pending();
  for (const changed of [
    { ...current, source: { ...current.source, lease_generation: 2 } },
    { ...current, source: { ...current.source, decision_hash: hash("new") } },
    { ...current, receiver: { ...current.receiver, admission_revision: 4 } },
    { ...current, receiver: { ...current.receiver, lease_generation: 2 } },
    { ...current, quote: { ...current.quote, executor_pin_hash: hash("new") } },
    { ...current, quote: { ...current.quote, revision: 2 } },
    { ...current, quote: { ...current.quote, project_id: "other" } },
    { ...current, now_ms: 3000 },
  ])
    expect(() =>
      authorizeOutsourceHandoff(proposal, approve, changed, "owner_a"),
    ).toThrow();
});
it("requires a current and explicitly bounded owner decision, not an agent or a page open", () => {
  const { proposal, approve } = pending();
  for (const changed of [
    undefined,
    { ...approve, action: "open" },
    { ...approve, expected_revision: 2 },
    { ...approve, max_budget_micro_usd: "44" },
    { ...approve, max_budget_micro_usd: "51" },
    { ...approve, expires_at_ms: 4001 },
    { ...approve, request_hash: hash("other") },
    { ...approve, quote_hash: hash("other") },
  ])
    expect(() =>
      authorizeOutsourceHandoff(proposal, changed, current, "owner_a"),
    ).toThrow();
  expect(() =>
    authorizeOutsourceHandoff(proposal, approve, current, "other"),
  ).toThrow();
  expect(() =>
    createOutsourceProposal(request, { ...current, now_ms: 4000 }),
  ).toThrow();
});

it("keeps owner approval out of the external command union and redacts status", () => {
  const { proposal, approve } = pending();
  const room_id = current.source.room_id;
  const owner = { ...approve, room_id };
  expect(outsourceOwnerCommand.parse(owner)).toEqual(owner);
  expect(outsourceAgentCommand.safeParse(owner).success).toBe(false);
  expect(
    outsourceAgentCommand.safeParse({ action: "propose", room_id, request })
      .success,
  ).toBe(true);
  expect(
    outsourceAgentCommand.safeParse({
      action: "propose",
      room_id,
      request,
      owner_id: current.source.owner_id,
    }).success,
  ).toBe(false);
  expect(outsourceStatus.safeParse(proposal).success).toBe(false);
  expect(() =>
    createOutsourceProposal(
      { ...request, origin_goal_id: "goal_other" },
      current,
    ),
  ).toThrow();
});
