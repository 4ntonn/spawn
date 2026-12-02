import { expect, test } from "vitest";
// @ts-expect-error -- untyped ESM module
import { createResearchParticipationAuthority } from "../src/core/research-participation-authority.mjs";

const digest = (n: number) => `sha256:${String(n).padStart(64, "0")}`;

function binding(side: string) {
  return {
    owner_id: `owner_${side}`,
    project_id: `project_${side}`,
    room_id: `room_${side}`,
    endpoint: { room_ref: `room_ref_${side}`, project_ref: `project_ref_${side}` },
    actor: { principal_ref: `principal_${side}`, installation_ref: null, agent_ref: null },
    agent_id: null,
    installation_id: null,
    installation_epoch: null,
  };
}

// The grant, disclosure and envelope all expire at 1_000 ms.
function setup(now: () => number) {
  const sender = binding("a"), recipient = binding("b");
  const assignment = { ref: "assignment_1" }, coordinator = { ref: "coordinator_1" };
  const envelope = {
    grant: { ref: "grant_1", epoch: 1 },
    assignment,
    thread_id: "thread_1",
    source: sender.endpoint,
    target: recipient.endpoint,
    actor: sender.actor,
    disclosure: { purpose: "research", decision_ref: "decision_1", policy_sha256: digest(1) },
    payload: { kind: "clarify", text: "Which source?" },
    payload_sha256: "",
    expires_at_ms: 1_000,
  };
  const wire = { parseEnvelope: (e: unknown) => e, canonicalJson: (v: unknown) => JSON.stringify(v) };
  const hash = (text: string) => digest(text.length);
  envelope.payload_sha256 = hash(wire.canonicalJson(envelope.payload));
  const packet = {
    envelope,
    envelope_sha256: hash(wire.canonicalJson(envelope)),
    delivery_id: digest(2),
    coordinator,
  };
  const grant = {
    ref: "grant_1", epoch: 1, sender, recipient, assignment, thread_id: "thread_1", coordinator,
    purpose: "research", kinds: ["clarify"], state: "active", expires_at_ms: 1_000, funding_mode: "external_self",
  };
  const disclosure = {
    ref: "decision_1", state: "active", grant_ref: "grant_1", grant_epoch: 1, assignment, recipient,
    purpose: "research", policy_sha256: digest(1), payload_sha256: envelope.payload_sha256,
    envelope_sha256: packet.envelope_sha256, expires_at_ms: 1_000,
  };
  const ports = {
    readGrant: () => grant,
    readDisclosure: () => disclosure,
    authenticateService: () => true,
    authorizeRecovery: () => false,
    grantCurrent: () => true,
    disclosureCurrent: () => true,
    specialistCurrent: () => false,
  };
  return { gate: createResearchParticipationAuthority(wire, hash, ports, now), packet };
}

test("the service path refuses a negative clock instead of treating expired records as current", () => {
  for (const action of ["dispatch", "receive"]) {
    const live = setup(() => 500);
    expect(live.gate(action, "service", live.packet)).toBe(true);
    const expired = setup(() => 2_000);
    expect(expired.gate(action, "service", expired.packet)).toBe(false);
    const negative = setup(() => -1);
    expect(negative.gate(action, "service", negative.packet)).toBe(false);
  }
});
