import { expect, test } from "vitest";
// @ts-expect-error -- untyped ESM module
import { authenticateResearchParticipant, researchFundingEvidence } from "../src/core/research-participation-authority.mjs";

const NATIVE_EXPECTED = {
  owner_id: "owner_1",
  project_id: "project_1",
  room_id: "room_1",
  endpoint: { room_ref: "room_ref_1", project_ref: "proj_ref_1" },
  actor: { principal_ref: "prin_1", installation_ref: null, agent_ref: "agent_1" },
  agent_id: "agent_1",
  installation_id: null,
  installation_epoch: null,
};

const EXTERNAL_EXPECTED = {
  owner_id: "owner_1",
  project_id: "project_1",
  room_id: "room_1",
  endpoint: { room_ref: "room_ref_1", project_ref: "proj_ref_1" },
  actor: { principal_ref: "prin_1", installation_ref: "inst_1", agent_ref: "bot_1" },
  agent_id: "bot_1",
  installation_id: "inst_1",
  installation_epoch: 2,
};

function nativePorts(expiresAtMs: unknown) {
  return {
    resolveCaller: () => ({
      kind: "native",
      principal: { owner_id: "owner_1", project_id: "project_1" },
      room_id: "room_1",
      agent_id: "agent_1",
      session: {
        scope: { owner_id: "owner_1", project_id: "project_1" },
        expires_at_ms: expiresAtMs,
      },
    }),
    ownsRoom: () => true,
    sessionFence: () => ({ assertCurrent: () => undefined }),
    nativeAgentCurrent: () => true,
  };
}

function externalPorts(
  principalExpiry: unknown,
  liveExpiry: unknown,
  hasEpochOverride = false,
  grantEpoch?: unknown,
) {
  const epoch = hasEpochOverride ? grantEpoch : 2;
  return {
    resolveCaller: () => ({
      kind: "external",
      principal: {
        owner_id: "owner_1",
        project_id: "project_1",
        installation_id: "inst_1",
        bot_id: "bot_1",
        grant_id: "inst_1",
        grant_epoch: epoch,
        expires_at_ms: principalExpiry,
        room_policy_revision: 1,
        scopes: ["conversations:read", "conversations:write"],
        room_ids: ["room_1"],
      },
      room_id: "room_1",
      agent_id: "bot_1",
    }),
    ownsRoom: () => true,
    externalIdentity: {
      get: () => ({
        owner_id: "owner_1",
        project_id: "project_1",
        installation_id: "inst_1",
        bot_id: "bot_1",
        state: "active",
        grant_epoch: epoch,
        expires_at_ms: liveExpiry,
        room_policy_revision: 1,
        scopes: ["conversations:read", "conversations:write"],
        room_ids: ["room_1"],
      }),
    },
  };
}

test("authenticateResearchParticipant rejects Object.prototype action names for native callers", () => {
  const ports = nativePorts(10_000);
  expect(
    authenticateResearchParticipant("subj", NATIVE_EXPECTED, "append", ports, 5_000),
  ).toBe(true);
  expect(
    authenticateResearchParticipant("subj", NATIVE_EXPECTED, "toString", ports, 5_000),
  ).toBe(false);
  expect(
    authenticateResearchParticipant("subj", NATIVE_EXPECTED, "constructor", ports, 5_000),
  ).toBe(false);
});

test("authenticateResearchParticipant rejects missing, NaN, and non-safe-integer expiry timestamps", () => {
  for (const badExpiry of [undefined, NaN, Infinity, "9999999999"]) {
    expect(
      authenticateResearchParticipant(
        "subj",
        NATIVE_EXPECTED,
        "append",
        nativePorts(badExpiry),
        5_000,
      ),
    ).toBe(false);
    expect(
      authenticateResearchParticipant(
        "subj",
        EXTERNAL_EXPECTED,
        "append",
        externalPorts(badExpiry, 10_000),
        5_000,
      ),
    ).toBe(false);
    expect(
      authenticateResearchParticipant(
        "subj",
        EXTERNAL_EXPECTED,
        "append",
        externalPorts(10_000, badExpiry),
        5_000,
      ),
    ).toBe(false);
  }
  // Historic external action must still require a valid positive integer grant_epoch
  expect(
    authenticateResearchParticipant(
      "subj",
      EXTERNAL_EXPECTED,
      "status",
      externalPorts(10_000, 10_000, true, undefined),
      5_000,
    ),
  ).toBe(false);
  // Negative clock must fail closed
  expect(
    authenticateResearchParticipant("subj", NATIVE_EXPECTED, "append", nativePorts(10_000), -1),
  ).toBe(false);
});

test("researchFundingEvidence returns null instead of throwing on malformed grant", () => {
  expect(
    researchFundingEvidence(
      { mode: "external_self", cap_micro_usd: null, authorization_ref: null, payer_ref: "p1" },
      null,
    ),
  ).toBeNull();
});
