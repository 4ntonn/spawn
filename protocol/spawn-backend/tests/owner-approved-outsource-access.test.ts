import { expect, it } from "vitest";
import { current, request } from "./owner-approved-outsource-fixture";
import {
  outsourceActor,
  assertOutsourceInstallation,
  outsourceOwnerInput,
  outsourceOwnerPath,
} from "../src/core/owner-approved-outsource-access";
import { hash } from "../src/common";

const { owner_id, project_id, room_id } = current.source;
const id = "outsource_" + "e".repeat(64);
const root = "/api/v1/rooms/" + room_id + "/outsource";
const agent = {
  owner_id,
  project_id,
  bot_id: "bot_3",
  installation_id: "installation_4",
  grant_id: "installation_4",
  grant_epoch: 7,
  room_policy_revision: 6,
  room_ids: [room_id],
  expires_at_ms: 2500,
  scopes: ["rooms:read_selected", "commissions:request"],
};
const installed = {
  ...agent,
  client_id: "code",
  state: "active",
  expires_at_ms: 9000,
  acceptance_policy: "owner_approval",
};
const bind = (p = agent, i = installed, at = 1000) =>
  outsourceActor(p, i, "code", room_id, at);

it("routes owner requests from the URL and idempotency header only", () => {
  const { idempotency_key, ...body } = request;
  const parse = (suffix: string, method: string, raw: unknown) =>
    outsourceOwnerInput(
      outsourceOwnerPath.exec(root + suffix)!,
      method,
      idempotency_key,
      raw,
    );
  expect(parse("", "POST", body)).toEqual({
    action: "propose",
    room_id,
    request,
  });
  expect(parse("/" + id, "GET", null)).toEqual({
    action: "status",
    room_id,
    proposal_id: id,
  });
  const cancel = { expected_revision: 1, request_hash: hash("proposal") };
  expect(parse("/" + id + "/cancel", "POST", cancel)).toMatchObject({
    action: "cancel",
    room_id,
    proposal_id: id,
    idempotency_key,
  });
  const approve = {
    ...cancel,
    quote_hash: request.quote_hash,
    max_budget_micro_usd: "50",
    expires_at_ms: 2700,
  };
  expect(parse("/" + id + "/approve", "POST", approve)).toEqual({
    ...approve,
    action: "approve",
    room_id,
    proposal_id: id,
    idempotency_key,
  });
  expect(() => parse("/" + id + "/approve", "GET", null)).toThrow();
  expect(() => parse("", "POST", { ...body, action: "approve" })).toThrow();
  expect(() =>
    parse("/" + id + "/cancel", "POST", { ...cancel, room_id: "room_other" }),
  ).toThrow();
  expect(() => parse("/" + id + "/approve", "POST", cancel)).toThrow();
});
it("binds selected and all-owned grants to the same installation, not a rotating bearer", () => {
  const actor = bind();
  expect(bind({ ...agent, expires_at_ms: 3500 })).toEqual(actor);
  expect(actor.grant?.expires_at_ms).toBe(installed.expires_at_ms);
  expect(() =>
    assertOutsourceInstallation(actor, installed, 1500),
  ).not.toThrow();
  const all = { ...agent, room_access: "all_owned" as const, room_ids: [] };
  expect(bind(all, { ...installed, ...all }).grant?.grant_epoch).toBe(7);
  expect(() => bind({ ...agent, room_ids: [] })).toThrow();
  expect(() => bind(agent, { ...installed, room_ids: [] })).toThrow();
  expect(() => bind(agent, installed, 2500)).toThrow();
  expect(() => bind({ ...agent, scopes: ["commissions:request"] })).toThrow();
  expect(() =>
    bind(agent, { ...installed, scopes: ["rooms:read_selected"] }),
  ).toThrow();
  expect(() =>
    outsourceActor(
      { ...agent, engineering_assignment_only: true },
      installed,
      "code",
      room_id,
      1000,
    ),
  ).toThrow();
});
it("holds an original after a revoked, replaced, reassigned or expired installation", () => {
  const actor = bind();
  for (const delta of [
    { state: "revoked" },
    { client_id: "other" },
    { bot_id: "other" },
    { grant_epoch: 8 },
    { room_policy_revision: 7 },
    { expires_at_ms: 10000 },
    { acceptance_policy: "other" },
    { owner_id: "other" },
    { project_id: "other" },
  ])
    expect(() =>
      assertOutsourceInstallation(actor, { ...installed, ...delta }, 1001),
    ).toThrow();
  expect(() => assertOutsourceInstallation(actor, installed, 9000)).toThrow();
});
