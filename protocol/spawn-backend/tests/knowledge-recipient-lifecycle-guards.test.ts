import { expect, test } from "vitest";
import {
  applyRecipientCommand,
  initialRecipientState,
  recipientLocalReuse,
  type KnowledgeRecipientPort,
  type RecipientCommand,
  type RecipientScope,
  type RecipientState,
  type SourcePin,
} from "../src/backroom-privacy/knowledge-recipient-lifecycle";

const SCOPE: RecipientScope = {
  ownerId: "owner_1",
  projectId: "project_1",
  childId: "child_1",
};
const HEX_A = "a".repeat(64);
const HEX_B = "b".repeat(64);
const HEX_C = "c".repeat(64);
const HEX_D = "d".repeat(64);
const PIN_A: SourcePin = { releaseDigest: HEX_A, revisionDigest: HEX_A };
const PIN_B: SourcePin = { releaseDigest: HEX_B, revisionDigest: HEX_B };
const PIN_C: SourcePin = { releaseDigest: HEX_C, revisionDigest: HEX_C };

function spyPort(initial = initialRecipientState(HEX_A, [PIN_A])) {
  let transactions = 0;
  const port: KnowledgeRecipientPort = {
    async transact(_scope, _command, _key, _fingerprint, transition) {
      transactions++;
      return transition(initial).reply;
    },
  };
  return { port, getTransactions: () => transactions };
}

test("initialRecipientState and applyRecipientCommand reject sparse source pin arrays", async () => {
  // Trailing sparse hole passes Array.prototype.every and crashes inside transition/union
  const trailingHole = new Array<SourcePin>(2);
  trailingHole[0] = PIN_A;
  expect(() => initialRecipientState(HEX_A, trailingHole)).toThrow(
    "INVALID_RECIPIENT_GENESIS",
  );

  // Interior sparse hole crashes validSources when reading pins[i - 1]
  const interiorHole = new Array<SourcePin>(3);
  interiorHole[0] = PIN_A;
  interiorHole[2] = PIN_B;
  expect(() => initialRecipientState(HEX_A, interiorHole)).toThrow(
    "INVALID_RECIPIENT_GENESIS",
  );

  const { port, getTransactions } = spyPort();
  const cmdTrailing: RecipientCommand = {
    kind: "review",
    id: "rev_1",
    review: {
      candidate: HEX_A,
      predecessor: null,
      epoch: 0,
      sources: trailingHole,
      reviewReceipt: HEX_C,
      verdict: "supports",
    },
  };
  await expect(applyRecipientCommand(port, SCOPE, cmdTrailing)).resolves.toEqual({
    state: "refused",
    reason: "invalid",
  });

  const cmdInterior: RecipientCommand = {
    kind: "review",
    id: "rev_2",
    review: {
      candidate: HEX_A,
      predecessor: null,
      epoch: 0,
      sources: interiorHole,
      reviewReceipt: HEX_C,
      verdict: "supports",
    },
  };
  await expect(applyRecipientCommand(port, SCOPE, cmdInterior)).resolves.toEqual({
    state: "refused",
    reason: "invalid",
  });
  expect(getTransactions()).toBe(0);
});

test("applyRecipientCommand refuses malformed null scope, command, or review without throwing", async () => {
  const { port, getTransactions } = spyPort();

  await expect(
    applyRecipientCommand(
      port,
      null as unknown as RecipientScope,
      {
        kind: "review",
        id: "rev_1",
        review: {
          candidate: HEX_A,
          predecessor: null,
          epoch: 0,
          sources: [PIN_A],
          reviewReceipt: HEX_C,
          verdict: "supports",
        },
      },
    ),
  ).resolves.toEqual({ state: "refused", reason: "invalid" });

  await expect(
    applyRecipientCommand(port, SCOPE, null as unknown as RecipientCommand),
  ).resolves.toEqual({ state: "refused", reason: "invalid" });

  await expect(
    applyRecipientCommand(port, SCOPE, {
      kind: "review",
      id: "rev_1",
      review: null,
    } as unknown as RecipientCommand),
  ).resolves.toEqual({ state: "refused", reason: "invalid" });

  expect(getTransactions()).toBe(0);
});

/** A port that keeps the transitioned state, so a sequence of commands can be driven. */
function memoryPort(initial: RecipientState) {
  let current = initial;
  const port: KnowledgeRecipientPort = {
    async transact(_scope, _command, _key, _fingerprint, transition) {
      const { next, reply } = transition(current);
      current = next;
      return reply;
    },
  };
  return { port, read: () => current };
}

const reviewCmd = (
  id: string,
  candidate: string,
  epoch: number,
  sources: SourcePin[],
): RecipientCommand => ({
  kind: "review",
  id,
  review: { candidate, predecessor: null, epoch, sources, reviewReceipt: HEX_C, verdict: "supports" },
});

const acceptCmd = (id: string, candidate: string, epoch: number, revision: string): RecipientCommand => ({
  kind: "accept",
  id,
  candidate,
  predecessor: null,
  epoch,
  reviewReceipt: HEX_C,
  revision,
  acceptanceReceipt: HEX_B,
  authorityReceipt: HEX_A,
});

const correctionCmd = (
  id: string,
  target: SourcePin,
  correction: "retracted" | "superseded",
  replacement: SourcePin | null,
): RecipientCommand => ({
  kind: "correction",
  id,
  target,
  noticeReceipt: HEX_B,
  authorityReceipt: HEX_A,
  correction,
  replacement,
});

test("a pre-acceptance retraction does not retire the genesis guard", async () => {
  const { port, read } = memoryPort(initialRecipientState(HEX_A, [PIN_A]));
  await expect(
    applyRecipientCommand(port, SCOPE, correctionCmd("notice-1", PIN_A, "retracted", null)),
  ).resolves.toEqual({ state: "correction_recorded", quarantined: true });
  expect(read().epoch).toBe(1);
  expect(read().initialSources).toEqual([]);

  // An arbitrary candidate and pins must not slip in now that the epoch moved.
  await expect(
    applyRecipientCommand(port, SCOPE, reviewCmd("review-1", HEX_D, 1, [PIN_C])),
  ).resolves.toEqual({ state: "refused", reason: "invalid" });
  // The retracted pin itself mismatches the amended (now empty) genesis, so the
  // genesis guard refuses it before the quarantine check is reached.
  await expect(
    applyRecipientCommand(port, SCOPE, reviewCmd("review-2", HEX_A, 1, [PIN_A])),
  ).resolves.toEqual({ state: "refused", reason: "invalid" });
  // Nothing is pending, so there is nothing to accept.
  await expect(
    applyRecipientCommand(port, SCOPE, acceptCmd("accept-1", HEX_A, 1, HEX_B)),
  ).resolves.toEqual({ state: "refused", reason: "stale" });
  expect(recipientLocalReuse(read())).toBeNull();
});

test("a pre-acceptance supersede amends the genesis instead of bricking the recipient", async () => {
  const { port, read } = memoryPort(initialRecipientState(HEX_A, [PIN_A]));
  await expect(
    applyRecipientCommand(port, SCOPE, correctionCmd("notice-1", PIN_A, "superseded", PIN_B)),
  ).resolves.toEqual({ state: "correction_recorded", quarantined: true });
  expect(read().epoch).toBe(1);
  expect(read().initialSources).toEqual([PIN_B]);

  // The authorized replacement is reviewable with a candidate rebuilt from it (HEX_D);
  // the superseded pin mismatches the amended genesis and is refused (the genesis
  // guard runs before the quarantine check). The candidate built from the superseded
  // genesis (HEX_A) is stale and is refused too.
  await expect(
    applyRecipientCommand(port, SCOPE, reviewCmd("review-stale", HEX_A, 1, [PIN_B])),
  ).resolves.toEqual({ state: "refused", reason: "invalid" });
  await expect(
    applyRecipientCommand(port, SCOPE, reviewCmd("review-1", HEX_D, 1, [PIN_B])),
  ).resolves.toEqual({ state: "reviewed", candidate: HEX_D });
  await expect(
    applyRecipientCommand(port, SCOPE, reviewCmd("review-2", HEX_D, 1, [PIN_A])),
  ).resolves.toEqual({ state: "refused", reason: "invalid" });
  await expect(
    applyRecipientCommand(port, SCOPE, acceptCmd("accept-1", HEX_D, 1, HEX_D)),
  ).resolves.toEqual({ state: "accepted", revision: HEX_D });
  expect(recipientLocalReuse(read())).toBe(HEX_D);
});

test("a pre-acceptance supersede followed by a retraction of the replacement blocks the replacement pin", async () => {
  const { port, read } = memoryPort(initialRecipientState(HEX_A, [PIN_A]));
  await expect(
    applyRecipientCommand(port, SCOPE, correctionCmd("notice-1", PIN_A, "superseded", PIN_B)),
  ).resolves.toEqual({ state: "correction_recorded", quarantined: true });
  expect(read().epoch).toBe(1);
  expect(read().initialSources).toEqual([PIN_B]);
  // The replacement is now part of the amended genesis, so it must be known
  // alongside the original pin: otherwise a correction targeting it is
  // refused as unrelated and the pin can never be blocked.
  expect(read().known).toEqual([PIN_A, PIN_B]);

  // Retracting the replacement before any review must succeed and block it.
  await expect(
    applyRecipientCommand(port, SCOPE, correctionCmd("notice-2", PIN_B, "retracted", null)),
  ).resolves.toEqual({ state: "correction_recorded", quarantined: true });
  expect(read().epoch).toBe(2);
  expect(read().initialSources).toEqual([]);
  expect(read().blocked).toEqual([PIN_A, PIN_B]);

  // A review with the retracted pin must not pass the genesis guard.
  await expect(
    applyRecipientCommand(port, SCOPE, reviewCmd("review-1", HEX_A, 2, [PIN_B])),
  ).resolves.toEqual({ state: "refused", reason: "invalid" });
  // Nothing is pending, so there is nothing to accept.
  await expect(
    applyRecipientCommand(port, SCOPE, acceptCmd("accept-1", HEX_A, 2, HEX_D)),
  ).resolves.toEqual({ state: "refused", reason: "stale" });
  expect(recipientLocalReuse(read())).toBeNull();
});

test("a pre-acceptance retraction of one genesis source leaves the rest reviewable", async () => {
  const { port, read } = memoryPort(initialRecipientState(HEX_A, [PIN_A, PIN_B]));
  await expect(
    applyRecipientCommand(port, SCOPE, correctionCmd("notice-1", PIN_A, "retracted", null)),
  ).resolves.toEqual({ state: "correction_recorded", quarantined: true });
  expect(read().initialSources).toEqual([PIN_B]);
  await expect(
    applyRecipientCommand(port, SCOPE, reviewCmd("review-1", HEX_A, 1, [PIN_B])),
  ).resolves.toEqual({ state: "refused", reason: "invalid" });
  // The candidate built from [PIN_A, PIN_B] is stale; one rebuilt from [PIN_B] is reviewable.
  await expect(
    applyRecipientCommand(port, SCOPE, reviewCmd("review-2", HEX_D, 1, [PIN_B])),
  ).resolves.toEqual({ state: "reviewed", candidate: HEX_D });
});

test("a candidate fenced by a second pre-acceptance supersede stays refused", async () => {
  const { port, read } = memoryPort(initialRecipientState(HEX_A, [PIN_A]));
  await applyRecipientCommand(port, SCOPE, correctionCmd("notice-1", PIN_A, "superseded", PIN_B));
  await expect(
    applyRecipientCommand(port, SCOPE, reviewCmd("review-1", HEX_D, 1, [PIN_B])),
  ).resolves.toEqual({ state: "reviewed", candidate: HEX_D });
  await expect(
    applyRecipientCommand(port, SCOPE, correctionCmd("notice-2", PIN_B, "superseded", PIN_C)),
  ).resolves.toEqual({ state: "correction_recorded", quarantined: true });
  expect(read().retiredCandidates).toEqual([HEX_A, HEX_D]);
  for (const [id, stale] of [["review-a", HEX_A], ["review-d", HEX_D]] as const) {
    await expect(
      applyRecipientCommand(port, SCOPE, reviewCmd(id, stale, 2, [PIN_C])),
    ).resolves.toEqual({ state: "refused", reason: "invalid" });
  }
  await expect(
    applyRecipientCommand(port, SCOPE, reviewCmd("review-c", HEX_C, 2, [PIN_C])),
  ).resolves.toEqual({ state: "reviewed", candidate: HEX_C });
});

test("a post-acceptance supersede followed by a retraction of the replacement blocks the replacement pin", async () => {
  const { port, read } = memoryPort(initialRecipientState(HEX_A, [PIN_A]));
  await applyRecipientCommand(port, SCOPE, reviewCmd("review-1", HEX_A, 0, [PIN_A]));
  await expect(
    applyRecipientCommand(port, SCOPE, acceptCmd("accept-1", HEX_A, 0, HEX_D)),
  ).resolves.toEqual({ state: "accepted", revision: HEX_D });
  expect(recipientLocalReuse(read())).toBe(HEX_D);

  await expect(
    applyRecipientCommand(port, SCOPE, correctionCmd("notice-1", PIN_A, "superseded", PIN_B)),
  ).resolves.toEqual({ state: "correction_recorded", quarantined: true });
  expect(read().epoch).toBe(1);
  // The replacement does not amend the genesis post-acceptance, but it must
  // still be known: otherwise a correction targeting it is refused as
  // unrelated and the pin can never be blocked.
  expect(read().known).toEqual([PIN_A, PIN_B]);

  // Retracting the replacement before any new review must succeed and block it.
  await expect(
    applyRecipientCommand(port, SCOPE, correctionCmd("notice-2", PIN_B, "retracted", null)),
  ).resolves.toEqual({ state: "correction_recorded", quarantined: true });
  expect(read().blocked).toEqual([PIN_A, PIN_B]);

  // A review built on the retracted replacement is quarantined, not reviewed.
  await expect(
    applyRecipientCommand(port, SCOPE, {
      kind: "review",
      id: "review-2",
      review: {
        candidate: HEX_C,
        predecessor: HEX_D,
        epoch: 1,
        sources: [PIN_B],
        reviewReceipt: HEX_C,
        verdict: "supports",
      },
    }),
  ).resolves.toEqual({ state: "refused", reason: "quarantined" });
  expect(recipientLocalReuse(read())).toBeNull();
});
