import { expect, it } from "vitest";
import { current, request, route } from "./owner-approved-outsource-fixture";
import {
  assertOutsourceReceiver,
  buildOutsourceReceiver,
  outsourceReceiverQuery,
} from "../src/core/owner-approved-outsource-receiver";

const query = {
  selection: { service_id: route.service_id, service_hash: route.service_hash },
  capability: request.capability,
};
const executor = {
  ...route,
  room_revision: 8,
  pin_hash: current.quote.executor_pin_hash,
  agent_id: "private_agent",
  agent_version: 2,
  contact_role_id: "role_1",
  instructions: "private context",
};
const role = {
  role_id: "role_1",
  agent_id: "private_agent",
  agent_version: 2,
  revision: 3,
};
const registration = {
  room_id: route.room_id,
  room_revision: 2,
  roles: [role],
};
const build = () =>
  buildOutsourceReceiver(query, current.routes, [registration], executor, 1);

it("projects only the registered contact, executor digest and live lease, not private receiver data", () => {
  const got = build();
  expect(got).toEqual({
    receiver: current.receiver,
    routes: current.routes,
    executor_pin_hash: executor.pin_hash,
  });
  expect(JSON.stringify(got)).not.toContain("private");
  expect(() => assertOutsourceReceiver(got, current.quote)).not.toThrow();
  expect(
    outsourceReceiverQuery.safeParse({ ...query, brief: "private" }).success,
  ).toBe(false);
});
it("requires one exact eligible native service, not a format-compatible catalogue or T08 record", () => {
  for (const rows of [
    [],
    [...current.routes, ...current.routes],
    [{ ...current.routes[0], service_id: "catalogue_id" }],
    [{ ...current.routes[0], service_hash: "other" }],
    [{ ...current.routes[0], room_id: "room_other" }],
  ])
    expect(() =>
      buildOutsourceReceiver(query, rows, [registration], executor, 1),
    ).toThrow();
  expect(() =>
    buildOutsourceReceiver(query, current.routes, [], executor, 1),
  ).toThrow();
  expect(() =>
    buildOutsourceReceiver(
      query,
      current.routes,
      [registration],
      { ...executor, agent_version: 3 },
      1,
    ),
  ).toThrow();
  expect(() =>
    buildOutsourceReceiver(
      query,
      current.routes,
      [registration],
      { ...executor, contact_role_id: "other" },
      1,
    ),
  ).toThrow();
});
it("matches receiver pin to the native quote and preserves lease differences across restart", () => {
  const receipt = build();
  expect(() =>
    assertOutsourceReceiver(
      { ...receipt, executor_pin_hash: "other" },
      current.quote,
    ),
  ).toThrow();
  expect(() =>
    assertOutsourceReceiver(receipt, {
      ...current.quote,
      receiver_revision: 2,
    }),
  ).toThrow();
  const next = buildOutsourceReceiver(
    query,
    current.routes,
    [registration],
    executor,
    2,
  );
  expect(next.receiver.lease_generation).toBe(2);
  expect(next.receiver).not.toEqual(receipt.receiver);
});

it("snapshots the selected route capabilities instead of aliasing the candidate row", () => {
  const rows = [
    { ...current.routes[0], capabilities: [...current.routes[0].capabilities] },
  ];
  const got = buildOutsourceReceiver(query, rows, [registration], executor, 1);
  rows[0].capabilities.push("art.pixel_grid" as never);
  expect(got.routes[0].capabilities).toEqual([request.capability]);
  got.routes[0].capabilities.push("video.render" as never);
  expect(rows[0].capabilities).toEqual([request.capability, "art.pixel_grid"]);
});
