import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import * as api from "../src/core/research-exchange.mjs";

const sha = (text: string) =>
  `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;

// A payload reason/text is the human-readable message the other room reads:
// str() only requires a non-empty, lone-surrogate-free string, so a reason
// or text made only of blank-rendering characters passed fresh admission
// while rendering as nothing. The same visible-text rule
// conversation-negotiation applies to its body.
const BLANKS = [
  "\u2800",
  "\u200B",
  "\u115F",
  "\uFFF9",
  "\u{13430}",
  "   ",
  "\u0301",
  "\u00AD\u2060",
  "\uFE0F",
];

function envelopeWith(payload: unknown) {
  const digest = sha("fixture");
  return {
    version: api.VERSION,
    assignment: {
      agenda_id: "agenda",
      question_id: "question",
      assignment_id: "assignment",
    },
    source: { room_ref: "private_a", project_ref: "project_a" },
    target: { room_ref: "main", project_ref: "project_main" },
    actor: {
      principal_ref: "owner_project_a",
      installation_ref: null,
      agent_ref: "agent_private_a",
    },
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
    payload_sha256: sha(api.canonicalJson(payload)),
  };
}

describe("research exchange payload visible text", () => {
  it.each(["accept", "decline", "cancel", "withdraw"])(
    "refuses a %s whose reason renders as nothing",
    (kind) => {
      for (const reason of BLANKS) {
        expect(() => api.parseEnvelope(envelopeWith({ kind, reason }))).toThrow(
          "RESEARCH_INVALID",
        );
      }
      expect(
        api.parseEnvelope(
          envelopeWith({ kind, reason: "No capacity right now" }),
        ).payload,
      ).toEqual({ kind, reason: "No capacity right now" });
    },
  );

  it.each(["clarify", "progress"])(
    "refuses a %s whose text renders as nothing",
    (kind) => {
      for (const text of BLANKS) {
        expect(() => api.parseEnvelope(envelopeWith({ kind, text }))).toThrow(
          "RESEARCH_INVALID",
        );
      }
      expect(
        api.parseEnvelope(envelopeWith({ kind, text: "Need more details." }))
          .payload,
      ).toEqual({ kind, text: "Need more details." });
    },
  );

  it("still accepts visible prose carrying joiners or combining marks", () => {
    for (const text of [
      "No\u200B capacity",
      "e\u0301",
      "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}",
    ]) {
      expect(
        api.parseEnvelope(envelopeWith({ kind: "decline", reason: text }))
          .payload,
      ).toEqual({ kind: "decline", reason: text });
      expect(
        api.parseEnvelope(envelopeWith({ kind: "clarify", text })).payload,
      ).toEqual({ kind: "clarify", text });
    }
  });

  it("still admits a retained envelope under the previous grammar", () => {
    // Retained reads keep the previous grammar: a stored original with a
    // blank-rendering reason stays readable instead of being stranded by
    // the fresh-admission rule.
    expect(
      api.parseRetainedEnvelope(
        envelopeWith({ kind: "decline", reason: "\u2800" }),
      ).payload,
    ).toEqual({ kind: "decline", reason: "\u2800" });
  });
});
