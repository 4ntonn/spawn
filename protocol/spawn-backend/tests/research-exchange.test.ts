import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import * as api from "../src/core/research-exchange.mjs";
import { conformanceCases } from "./fixtures/research-exchange-conformance.mjs";
for (const c of conformanceCases(api, text => `sha256:${createHash("sha256").update(text,"utf8").digest("hex")}`)) {
  test(c.name, c.run);
}

test("canonicalJson rejects array subclasses with non-JSON prototypes", () => {
  class SubArray extends Array<number> {}
  const sub = new SubArray();
  sub.push(1, 2);
  expect(() => api.canonicalJson(sub)).toThrow("RESEARCH_INVALID");
  expect(() => api.canonicalJson({ items: sub })).toThrow("RESEARCH_INVALID");
});

test("parseEnvelope rejects unknown initial payload kinds with RESEARCH_KIND", () => {
  const digest = `sha256:${createHash("sha256").update("fixture", "utf8").digest("hex")}`;
  const unknownPayload = { kind: "future_request_v2" };
  const envelope = {
    version: api.VERSION,
    assignment: { agenda_id: "agenda", question_id: "question", assignment_id: "assignment" },
    source: { room_ref: "private_a", project_ref: "project_a" },
    target: { room_ref: "main", project_ref: "project_main" },
    actor: { principal_ref: "owner_project_a", installation_ref: null, agent_ref: "agent_private_a" },
    message_id: "t_1",
    thread_id: "t",
    sequence: 1,
    reply_to: null,
    original_key: "t_1",
    grant: { ref: "grant_private_a_main", epoch: 1 },
    disclosure: {
      decision_ref: "decision_t_1",
      policy_sha256: digest,
      purpose: "research",
      recipient: { room_ref: "main", project_ref: "project_main" },
    },
    expires_at_ms: 1000,
    payload: unknownPayload,
    payload_sha256: `sha256:${createHash("sha256").update(api.canonicalJson(unknownPayload), "utf8").digest("hex")}`,
  };
  expect(() => api.parseEnvelope(envelope)).toThrow("RESEARCH_KIND");
});

test("parseEnvelope rejects self-reply envelopes where reply_to equals message_id", () => {
  const digest = `sha256:${createHash("sha256").update("fixture", "utf8").digest("hex")}`;
  const payload = { kind: "clarify", text: "Need more details." };
  const envelope = {
    version: api.VERSION,
    assignment: { agenda_id: "agenda", question_id: "question", assignment_id: "assignment" },
    source: { room_ref: "private_a", project_ref: "project_a" },
    target: { room_ref: "main", project_ref: "project_main" },
    actor: { principal_ref: "owner_project_a", installation_ref: null, agent_ref: "agent_private_a" },
    message_id: "t_2",
    thread_id: "t",
    sequence: 2,
    reply_to: "t_2",
    original_key: "t_2",
    grant: { ref: "grant_private_a_main", epoch: 1 },
    disclosure: {
      decision_ref: "decision_t_2",
      policy_sha256: digest,
      purpose: "research",
      recipient: { room_ref: "main", project_ref: "project_main" },
    },
    expires_at_ms: 1000,
    payload,
    payload_sha256: `sha256:${createHash("sha256").update(api.canonicalJson(payload), "utf8").digest("hex")}`,
  };
  expect(() => api.parseEnvelope(envelope)).toThrow("RESEARCH_INVALID");
});

test("originalScope validates required scope fields and fails closed with RESEARCH_INVALID", () => {
  for (const bad of [
    null,
    {},
    {
      assignment: { agenda_id: "agenda", question_id: "question", assignment_id: "assignment" },
      source: { room_ref: "private_a", project_ref: "project_a" },
      actor: { principal_ref: "owner_project_a", installation_ref: null, agent_ref: "agent_private_a" },
      original_key: "",
    },
    {
      assignment: { agenda_id: "agenda", question_id: "question", assignment_id: "assignment", extra: "bad" },
      source: { room_ref: "private_a", project_ref: "project_a" },
      actor: { principal_ref: "owner_project_a", installation_ref: null, agent_ref: "agent_private_a" },
      original_key: "k_1",
    },
  ]) {
    expect(() => api.originalScope(bad as never)).toThrow("RESEARCH_INVALID");
  }
});

test("verifyEnvelope rejects non-function sha256 with RESEARCH_INVALID", async () => {
  const digest = `sha256:${createHash("sha256").update("fixture", "utf8").digest("hex")}`;
  const payload = { kind: "clarify", text: "Need more details." };
  const valid = {
    version: api.VERSION,
    assignment: { agenda_id: "agenda", question_id: "question", assignment_id: "assignment" },
    source: { room_ref: "private_a", project_ref: "project_a" },
    target: { room_ref: "main", project_ref: "project_main" },
    actor: { principal_ref: "owner_project_a", installation_ref: null, agent_ref: "agent_private_a" },
    message_id: "t_2",
    thread_id: "t",
    sequence: 2,
    reply_to: "t_1",
    original_key: "t_2",
    grant: { ref: "grant_private_a_main", epoch: 1 },
    disclosure: {
      decision_ref: "decision_t_2",
      policy_sha256: digest,
      purpose: "research",
      recipient: { room_ref: "main", project_ref: "project_main" },
    },
    expires_at_ms: 1000,
    payload,
    payload_sha256: `sha256:${createHash("sha256").update(api.canonicalJson(payload), "utf8").digest("hex")}`,
  };
  await expect(api.verifyEnvelope(valid as never, null as never)).rejects.toThrow("RESEARCH_INVALID");
});
