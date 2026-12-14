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

describe("buildAcceptedPreferencePin identity fields", () => {
  it("builds a pin for a well-formed accepted preference", () => {
    const { scope, state, view } = fixture();
    const pin = buildAcceptedPreferencePin(scope, state, view);
    expect(pin.selectionId).toBe("sel");
    expect(pin.source).toEqual(view.source);
    expect(pin.recipient).toEqual(view.recipient);
  });

  it("keeps valid boundary identifiers and the exact Unicode preference bytes", () => {
    const { scope, state, view } = fixture();
    const text = "دستور می\u200cدهد — handoff ✍";
    const objectSha256 = hash(text);
    const unicodeState = { ...state, accepted: { ...state.accepted!, candidate: objectSha256 } };
    const unicodeView = { ...view, text, objectSha256, selectionId: "s".repeat(200),
      recipient: { ...view.recipient, audienceId: "team.v1:local-group_1" } };
    const before = JSON.stringify({ scope, state: unicodeState, view: unicodeView });
    const pin = buildAcceptedPreferencePin(scope, unicodeState, unicodeView);
    expect(pin.selectionId).toBe(unicodeView.selectionId);
    expect(pin.recipient.audienceId).toBe(unicodeView.recipient.audienceId);
    expect(pin.objectSha256).toBe(objectSha256);
    expect(JSON.stringify({ scope, state: unicodeState, view: unicodeView })).toBe(before);
  });

  it("refuses blank or non-string identity fields instead of sealing them into the pin", () => {
    const { scope, state, view } = fixture();
    for (const bad of [
      { ...view, selectionId: "" },
      { ...view, releaseId: "   " },
      { ...view, operationId: 42 },
      { ...view, source: { ...view.source, roomId: "" } },
      { ...view, recipient: { ...view.recipient, audienceId: "" } },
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
      buildAcceptedPreferencePin({ ...scope, childId: "" }, state, view),
    ).toThrowError("WORK_PREFERENCE_NOT_ACCEPTED");
  });

  it("refuses whitespace-only scope/recipient owner or project even when both sides match", () => {
    const { scope, state, view } = fixture();
    for (const field of ["ownerId", "projectId"] as const) {
      for (const blank of ["   ", "\u2800", "\u200b", "\u3164", "\u0085", "\u0000", "\u0007", "\uFFF9", "\u{13430}"]) {
        expect(() =>
          buildAcceptedPreferencePin(
            { ...scope, [field]: blank },
            state,
            { ...view, recipient: { ...view.recipient, [field]: blank } },
          ),
        ).toThrowError("WORK_PREFERENCE_NOT_ACCEPTED");
      }
    }
  });

  it("refuses blank-rendering and control-only identity fields in view and scope", () => {
    const { scope, state, view } = fixture();
    for (const blank of ["\u2800", "\u200b", "\u3164", "\u0085", "\u0000", "\u0007", "\uFFF9", "\u{13430}"]) {
      for (const bad of [
        { ...view, selectionId: blank },
        { ...view, releaseId: blank },
        { ...view, operationId: blank },
        { ...view, source: { ...view.source, roomId: blank } },
        { ...view, recipient: { ...view.recipient, audienceId: blank } },
      ]) {
        expect(() => buildAcceptedPreferencePin(scope, state, bad)).toThrowError(
          "WORK_PREFERENCE_NOT_ACCEPTED",
        );
      }
      expect(() =>
        buildAcceptedPreferencePin({ ...scope, childId: blank }, state, view),
      ).toThrowError("WORK_PREFERENCE_NOT_ACCEPTED");
    }
  });

  it("refuses pin fields that the native work-preference schema cannot carry", () => {
    const { scope, state, view } = fixture();
    for (const bad of [
      { ...view, selectionId: "sel id" },
      { ...view, selectionId: "s".repeat(201) },
      { ...view, releaseId: "release/id" },
      { ...view, operationId: "-op" },
      { ...view, source: { ...view.source, ownerId: "donor owner" } },
      { ...view, source: { ...view.source, roomId: "room" } },
      { ...view, recipient: { ...view.recipient, audienceId: "team audience" } },
    ]) {
      expect(() => buildAcceptedPreferencePin(scope, state, bad)).toThrowError(
        "WORK_PREFERENCE_NOT_ACCEPTED",
      );
    }
    expect(() =>
      buildAcceptedPreferencePin({ ...scope, childId: "local child" }, state, view),
    ).toThrowError("WORK_PREFERENCE_NOT_ACCEPTED");
    expect(() =>
      buildAcceptedPreferencePin(
        { ...scope, ownerId: "recipient owner" },
        state,
        { ...view, recipient: { ...view.recipient, ownerId: "recipient owner" } },
      ),
    ).toThrowError("WORK_PREFERENCE_NOT_ACCEPTED");

    for (const field of ["manifestSha256", "revisionBindingDigest"] as const) {
      const badView = { ...view, [field]: "not-a-digest" };
      const source = {
        releaseDigest: badView.manifestSha256,
        revisionDigest: badView.revisionBindingDigest,
      };
      const badState = {
        ...state,
        initialSources: [source],
        known: [source],
        accepted: { ...state.accepted!, sources: [source] },
      } as unknown as RecipientState;
      expect(() => buildAcceptedPreferencePin(scope, badState, badView)).toThrowError(
        "WORK_PREFERENCE_NOT_ACCEPTED",
      );
    }

    for (const receipts of [
      { reviewReceipt: "review" },
      { acceptanceReceipt: "" },
      { authorityReceipt: "authority" },
      { acceptanceReceipt: state.accepted!.reviewReceipt },
      { authorityReceipt: state.accepted!.reviewReceipt },
      { authorityReceipt: state.accepted!.acceptanceReceipt },
    ]) {
      const badState = {
        ...state,
        accepted: { ...state.accepted!, ...receipts },
      } as unknown as RecipientState;
      expect(() => buildAcceptedPreferencePin(scope, badState, view)).toThrowError(
        "WORK_PREFERENCE_NOT_ACCEPTED",
      );
    }
  });

  it("does not copy undeclared fields from source or recipient into the pin", () => {
    const { scope, state, view } = fixture();
    const pin = buildAcceptedPreferencePin(scope, state, {
      ...view,
      source: { ...view.source, injected: "x" },
      recipient: { ...view.recipient, injected: "y" },
    } as unknown as RetrievedWorkPreference);
    expect(pin.source).toEqual(view.source);
    expect(pin.recipient).toEqual(view.recipient);
    expect(pin.source).not.toHaveProperty("injected");
    expect(pin.recipient).not.toHaveProperty("injected");
  });
});
