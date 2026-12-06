import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { canonicalJson } from "../src/core/research-exchange.mjs";
import { OfflineWorkspace } from "../src/core/offline-workbench.mjs";
// @ts-expect-error -- untyped ESM verification module
import { PROFILE as RISC_ZERO_PROFILE } from "../../verification/execution/handoff.mjs";
// @ts-expect-error -- untyped ESM verification module
import { RULE as DELTA_RULE } from "../../verification/execution/delta/verify.mjs";

const { mockVerifyDeliveryBytes } = vi.hoisted(() => ({
  mockVerifyDeliveryBytes: vi.fn(),
}));

vi.mock("../../verification/execution/verify.mjs", async () => {
  const actual = await vi.importActual<Record<string, unknown>>(
    "../../verification/execution/verify.mjs",
  );
  return {
    ...actual,
    verifyDeliveryBytes: (...args: unknown[]) => mockVerifyDeliveryBytes(...args),
  };
});

// @ts-expect-error -- untyped ESM verification module
import { ResearchStageEvidence } from "../../verification/execution/stage-evidence.mjs";
// @ts-expect-error -- untyped ESM verification module
import { DELTA_RISC_ZERO_PROFILE } from "../../verification/execution/verify.mjs";

const sha256 = (data: string | Uint8Array) =>
  "sha256:" + createHash("sha256").update(data).digest("hex");

const SERVICE = Object.freeze({});
const STAGE = "stage-01";
const PROFILE = RISC_ZERO_PROFILE;
const RULE = "spawn.check.count-lf.v1";
const INPUT = new TextEncoder().encode("line1\nline2\n");
const ARTIFACT = new Uint8Array([2, 0, 0, 0]);
const PROOF = new Uint8Array([1, 2, 3, 4]);

function makeWorkspace(resolveRule?: string | (() => string | undefined)) {
  const source = { project_ref: "proj-src", room_ref: "room-src" };
  const target = { project_ref: "proj-dst", room_ref: "room-dst" };
  const assignment = { agenda_id: "ag-1", question_id: "q-1", assignment_id: "as-1" };
  const actor = { principal_ref: "p-1", installation_ref: null, agent_ref: null };
  const authority = {
    research: (_action: string, subject: unknown) => subject === SERVICE,
    conversation: () => false,
    researchObservation: () => false,
  };
  const receiver = new OfflineWorkspace(":memory:", target, authority, { now: () => 1_000 });
  const sender = new OfflineWorkspace(":memory:", source, authority, { now: () => 1_000 });

  const makeEnvelope = (
    seq: number,
    src: typeof source,
    dst: typeof target,
    msgId: string,
    replyTo: string | null,
    purpose: string,
    payload: Record<string, unknown>,
  ) => ({
    version: "spawn.research.exchange.v1",
    assignment,
    source: src,
    target: dst,
    actor,
    message_id: msgId,
    thread_id: "thread-1",
    reply_to: replyTo,
    sequence: seq,
    original_key: msgId,
    grant: { ref: "grant-1", epoch: 1 },
    disclosure: {
      decision_ref: "dec-1",
      policy_sha256: sha256("policy"),
      purpose,
      recipient: dst,
    },
    expires_at_ms: 60_000,
    payload,
    payload_sha256: sha256(canonicalJson(payload)),
  });

  const deliver = (env: Record<string, unknown>, dstWs: OfflineWorkspace<typeof SERVICE>) => {
    receiver.research.transport.append(env, SERVICE);
    const lease = receiver.research.claim(SERVICE);
    if (!lease) throw new Error("expected lease");
    const receipt = dstWs.research.transport.receive(lease.packet, SERVICE);
    receiver.research.transport.acknowledge(receipt, SERVICE);
    return lease;
  };

  deliver(
    makeEnvelope(1, target, source, "req-1", null, "research", {
      kind: "request",
      purpose: "research",
      question_sha256: sha256("q"),
      input: null,
      capability: null,
      parent_thread: null,
      budget: { mode: "external_self", payer_ref: "p-1", cap_micro_usd: null, authorization_ref: null },
    }),
    sender,
  );
  deliver(
    makeEnvelope(2, source, target, "acc-1", "req-1", "research", {
      kind: "accept",
      reason: "ok",
    }),
    receiver,
  );
  const candidatePayload = {
    kind: "candidate",
    candidate: {
      candidate_id: "cand-1",
      revision: 1,
      parent_sha256: null,
      statement_sha256: sha256("stmt"),
      producer_ref: "p-1",
      source: {
        kind: "file",
        manifest_ref: "m-1",
        manifest_sha256: sha256("m"),
        artifact_ref: "a-1",
        sha256: sha256("a"),
        size_bytes: 4,
      },
      checker_policy_sha256: sha256("chk"),
      supporting_evidence: [],
    },
  };
  const candidateEnv = makeEnvelope(3, source, target, "cand-msg-1", "acc-1", "research", candidatePayload);
  const lease = deliver(candidateEnv, receiver);
  const deliveryId = lease.packet.delivery_id as string;

  const original = canonicalJson([
    source,
    target,
    assignment,
    STAGE,
    candidatePayload.candidate.candidate_id,
    candidatePayload.candidate.revision,
  ]);
  const envelopeSha = sha256(canonicalJson(candidateEnv));
  const candidateSha = sha256(canonicalJson(candidatePayload.candidate));
  const validRecord = {
    version: "spawn.research.stage-execution-evidence.v1",
    delivery_id: deliveryId,
    stage: STAGE,
    assignment,
    envelope_sha256: envelopeSha,
    candidate_sha256: candidateSha,
    input_sha256: sha256(INPUT),
    artifact_sha256: sha256(ARTIFACT),
    verification: {
      profile: PROFILE,
      rule: RULE,
      stage: STAGE,
      envelope_sha256: envelopeSha,
      receipt_sha256: sha256(PROOF),
      verdict: "execution_verified",
    },
  };

  const evidence = new ResearchStageEvidence(receiver, (action: string, subject: unknown) => {
    if (subject !== SERVICE) return null;
    if (action === "read") return true;
    const rule = typeof resolveRule === "function" ? resolveRule() : resolveRule;
    return {
      stage: STAGE,
      fence: "epoch-1",
      ...(rule !== undefined ? { rule } : { profile: PROFILE }),
      verifier: "/bin/true",
      input: INPUT,
      artifact: ARTIFACT,
    };
  });

  const insertRow = (recordValue: string, recordSha: string, proofValue: string | Uint8Array = PROOF) => {
    receiver.store.sql.exec("DELETE FROM research_stage_execution_v1");
    receiver.store.sql.exec(
      "INSERT INTO research_stage_execution_v1 VALUES(?,?,?,?,?,?)",
      original,
      deliveryId,
      STAGE,
      recordValue,
      recordSha,
      proofValue,
    );
  };

  return {
    receiver,
    sender,
    evidence,
    deliveryId,
    validRecord,
    insertRow,
    close: () => {
      receiver.close();
      sender.close();
    },
  };
}

describe("ResearchStageEvidence corrupt row and historical rule guards", () => {
  it("reports stored records with missing or non-canonical assignment as corrupt stage evidence instead of RESEARCH_INVALID", () => {
    const h = makeWorkspace();
    try {
      for (const rawRecord of [
        "{}",
        JSON.stringify({ ...h.validRecord, assignment: { bad: 1.5 } }),
        JSON.stringify({ ...h.validRecord, extra_float: 1.5 }),
      ]) {
        h.insertRow(rawRecord, sha256(rawRecord), PROOF);
        expect(() => h.evidence.read(SERVICE, h.deliveryId, STAGE)).toThrow(
          "corrupt stage evidence",
        );
      }
    } finally {
      h.close();
    }
  });

  it("reports corrupt non-binary stored proof rows as corrupt stage evidence instead of invalid stage evidence bytes", () => {
    const h = makeWorkspace();
    try {
      const encoded = canonicalJson(h.validRecord);
      h.insertRow(encoded, sha256(encoded), "not-binary-bytes");
      expect(() => h.evidence.read(SERVICE, h.deliveryId, STAGE)).toThrow(
        "corrupt stage evidence",
      );
    } finally {
      h.close();
    }
  });

  it("refuses historicalFence when the host resolves a different rule than the retained verification record", () => {
    const h = makeWorkspace(DELTA_RULE);
    try {
      // Seed a retained record whose verification.rule is count-lf while verification.profile matches
      // the delta profile resolved from DELTA_RULE.
      const mismatchedRecord = {
        ...h.validRecord,
        verification: {
          ...h.validRecord.verification,
          profile: DELTA_RISC_ZERO_PROFILE,
          rule: RULE,
        },
      };
      const encoded = canonicalJson(mismatchedRecord);
      h.insertRow(encoded, sha256(encoded), PROOF);
      expect(() => h.evidence.historicalFence(SERVICE, h.deliveryId, STAGE)).toThrow(
        "historical stage selection mismatch",
      );
    } finally {
      h.close();
    }
  });

  it("rejects reverify when the host's resolved rule drifts after awaiting verification", async () => {
    let resolvedRule: string | undefined = RULE;
    const h = makeWorkspace(() => resolvedRule);
    try {
      const encoded = canonicalJson(h.validRecord);
      h.insertRow(encoded, sha256(encoded), PROOF);
      mockVerifyDeliveryBytes.mockImplementationOnce(async () => {
        // Simulate host rule policy drifting while async verification is in flight,
        // while keeping profile, fence, verifier, input, and artifact identical.
        resolvedRule = undefined;
        return h.validRecord.verification;
      });
      await expect(h.evidence.reverify(SERVICE, h.deliveryId, STAGE)).rejects.toThrow(
        "historical stage changed",
      );
    } finally {
      mockVerifyDeliveryBytes.mockReset();
      h.close();
    }
  });
});
