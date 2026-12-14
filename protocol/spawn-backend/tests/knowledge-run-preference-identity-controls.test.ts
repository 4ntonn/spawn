import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type {
  RecipientScope,
  RecipientState,
} from "../src/backroom-privacy/knowledge-recipient-lifecycle.ts";
import {
  buildAcceptedPreferencePin,
  type RetrievedWorkPreference,
} from "../src/backroom-privacy/knowledge-run-preference.ts";

const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");

function fixture() {
  const scope: RecipientScope = {
    ownerId: "recipient",
    projectId: "project",
    childId: "local-child",
  };
  const text = "Number each handoff item.";
  const view: RetrievedWorkPreference = {
    selectionId: "sel",
    operationId: "op",
    releaseId: "release",
    mediaType: "text/plain",
    purpose: "retrieve",
    text,
    source: { ownerId: "donor", projectId: "donor-project", roomId: hash("room") },
    recipient: {
      ownerId: scope.ownerId,
      projectId: scope.projectId,
      audienceId: "team",
    },
    manifestSha256: hash("manifest"),
    revisionBindingDigest: hash("signed blinded revision"),
    objectSha256: hash(text),
  };
  const source = {
    releaseDigest: view.manifestSha256,
    revisionDigest: view.revisionBindingDigest,
  };
  const state = {
    initialCandidate: view.objectSha256,
    initialSources: [source],
    epoch: 0,
    known: [source],
    blocked: [],
    pending: null,
    accepted: {
      candidate: view.objectSha256,
      predecessor: null,
      epoch: 0,
      sources: [source],
      reviewReceipt: hash("review"),
      verdict: "supports",
      revision: hash("local revision"),
      acceptanceReceipt: hash("accept"),
      authorityReceipt: hash("authority"),
    },
  } as unknown as RecipientState;
  return { scope, state, view };
}

describe("buildAcceptedPreferencePin identity controls", () => {
  it("still builds a pin for well-formed identity fields", () => {
    const { scope, state, view } = fixture();
    const pin = buildAcceptedPreferencePin(scope, state, {
      ...view,
      recipient: { ...view.recipient, audienceId: "team.v1:local-group_1" },
    });
    expect(pin.selectionId).toBe("sel");
    expect(pin.recipient.audienceId).toBe("team.v1:local-group_1");
  });

  it("refuses identity fields embedding controls, bidi overrides, separators or lone surrogates", () => {
    const { scope, state, view } = fixture();
    for (const bad of [
      { ...view, recipient: { ...view.recipient, audienceId: "team\u200d1" } },
      { ...view, selectionId: "sel\u202eevil" },
      { ...view, releaseId: "rel\u0007ease" },
      { ...view, operationId: "op\ud800" },
      { ...view, source: { ...view.source, roomId: "room\n1" } },
      { ...view, recipient: { ...view.recipient, audienceId: "team\u2066x" } },
    ]) {
      expect(() =>
        buildAcceptedPreferencePin(
          scope,
          state,
          bad as unknown as RetrievedWorkPreference,
        ),
      ).toThrowError("WORK_PREFERENCE_NOT_ACCEPTED");
    }
    expect(() =>
      buildAcceptedPreferencePin(
        { ...scope, childId: "child\u2028x" },
        state,
        view,
      ),
    ).toThrowError("WORK_PREFERENCE_NOT_ACCEPTED");
  });
});
