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
const PIN_A: SourcePin = { releaseDigest: HEX_A, revisionDigest: HEX_A };

test("initialRecipientState snapshots sources before validating so getter-backed pins cannot persist unvalidated digests", () => {
  let reads = 0;
  const mutatingPin = {
    get releaseDigest() {
      reads += 1;
      return reads <= 1 ? HEX_A : "forged-not-hex";
    },
    revisionDigest: HEX_A,
  } as unknown as SourcePin;

  const state = initialRecipientState(HEX_A, [mutatingPin]);
  expect(reads).toBe(1);
  expect(state.initialSources[0]?.releaseDigest).toBe(HEX_A);
  expect(state.known[0]?.releaseDigest).toBe(HEX_A);

  // Non-cloneable / throwing source pin throws INVALID_RECIPIENT_GENESIS instead of raw DataCloneError
  const unclonablePin = {
    releaseDigest: HEX_A,
    revisionDigest: HEX_A,
    extra: () => {},
  } as unknown as SourcePin;
  expect(() => initialRecipientState(HEX_A, [unclonablePin])).toThrow(
    "INVALID_RECIPIENT_GENESIS",
  );
});

test("applyRecipientCommand refuses non-cloneable or throwing-getter scope/command as invalid instead of throwing", async () => {
  let transactions = 0;
  const port: KnowledgeRecipientPort = {
    async transact(_scope, _command, _key, _fingerprint, transition) {
      transactions += 1;
      return transition(initialRecipientState(HEX_A, [PIN_A])).reply;
    },
  };

  const validCommand: RecipientCommand = {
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
  };

  await expect(
    applyRecipientCommand(
      port,
      { ...SCOPE, extra: () => {} } as unknown as RecipientScope,
      validCommand,
    ),
  ).resolves.toEqual({ state: "refused", reason: "invalid" });

  await expect(
    applyRecipientCommand(port, SCOPE, {
      ...validCommand,
      extra: () => {},
    } as unknown as RecipientCommand),
  ).resolves.toEqual({ state: "refused", reason: "invalid" });

  const throwingCommand = {
    get kind() {
      throw new Error("getter-boom");
    },
  } as unknown as RecipientCommand;
  await expect(
    applyRecipientCommand(port, SCOPE, throwingCommand),
  ).resolves.toEqual({ state: "refused", reason: "invalid" });

  expect(transactions).toBe(0);
});

test("recipientLocalReuse fails closed to null on malformed state, invalid revision, empty sources, or sparse blocked arrays", () => {
  expect(recipientLocalReuse(null as unknown as RecipientState)).toBeNull();
  expect(
    recipientLocalReuse({
      initialCandidate: HEX_A,
      initialSources: [PIN_A],
      epoch: 0,
      known: [PIN_A],
      blocked: [],
      pending: null,
      accepted: {
        candidate: HEX_A,
        predecessor: null,
        epoch: 0,
        sources: [],
        reviewReceipt: HEX_B,
        verdict: "supports",
        revision: HEX_C,
        acceptanceReceipt: HEX_B,
        authorityReceipt: HEX_C,
      },
    }),
  ).toBeNull();

  expect(
    recipientLocalReuse({
      initialCandidate: HEX_A,
      initialSources: [PIN_A],
      epoch: 0,
      known: [PIN_A],
      blocked: [],
      pending: null,
      accepted: {
        candidate: HEX_A,
        predecessor: null,
        epoch: 0,
        sources: [PIN_A],
        reviewReceipt: HEX_B,
        verdict: "supports",
        revision: "not-a-hex-revision",
        acceptanceReceipt: HEX_B,
        authorityReceipt: HEX_C,
      },
    }),
  ).toBeNull();

  const sparseBlocked = new Array<SourcePin>(2);
  sparseBlocked[0] = { releaseDigest: HEX_B, revisionDigest: HEX_B };
  expect(
    recipientLocalReuse({
      initialCandidate: HEX_A,
      initialSources: [PIN_A],
      epoch: 0,
      known: [PIN_A],
      blocked: sparseBlocked,
      pending: null,
      accepted: {
        candidate: HEX_A,
        predecessor: null,
        epoch: 0,
        sources: [PIN_A],
        reviewReceipt: HEX_B,
        verdict: "supports",
        revision: HEX_C,
        acceptanceReceipt: HEX_B,
        authorityReceipt: HEX_C,
      },
    }),
  ).toBeNull();
});

test("transition clones command data per invocation so mutating returned next state does not corrupt retried transitions", async () => {
  const initial = initialRecipientState(HEX_A, [PIN_A]);
  let secondResult: RecipientState | null = null;
  const port: KnowledgeRecipientPort = {
    async transact(_scope, _command, _key, _fingerprint, transition) {
      const first = transition(structuredClone(initial));
      // Simulate host mutating returned pending review before retrying after conflict
      (first.next.pending as { candidate: string }).candidate = HEX_B;
      const second = transition(structuredClone(initial));
      secondResult = second.next;
      return second.reply;
    },
  };

  const reply = await applyRecipientCommand(port, SCOPE, {
    kind: "review",
    id: "rev_retry",
    review: {
      candidate: HEX_A,
      predecessor: null,
      epoch: 0,
      sources: [PIN_A],
      reviewReceipt: HEX_C,
      verdict: "supports",
    },
  });
  expect(reply).toEqual({ state: "reviewed", candidate: HEX_A });
  expect(secondResult!.pending?.candidate).toBe(HEX_A);
});

test("recipientLocalReuse reads accepted.revision, accepted.sources, and state.blocked once so getter mutation cannot bypass validation", () => {
  let revisionReads = 0;
  let sourcesReads = 0;
  let blockedReads = 0;
  const state = {
    initialCandidate: HEX_A,
    initialSources: [PIN_A],
    epoch: 0,
    known: [PIN_A],
    get blocked() {
      blockedReads += 1;
      return blockedReads === 1 ? [PIN_A] : [];
    },
    pending: null,
    accepted: {
      candidate: HEX_A,
      predecessor: null,
      epoch: 0,
      get sources() {
        sourcesReads += 1;
        return sourcesReads === 1 ? [PIN_A] : [{ releaseDigest: HEX_B, revisionDigest: HEX_B }];
      },
      reviewReceipt: HEX_B,
      verdict: "supports" as const,
      get revision() {
        revisionReads += 1;
        return revisionReads === 1 ? HEX_C : "unvalidated-revision";
      },
      acceptanceReceipt: HEX_B,
      authorityReceipt: HEX_C,
    },
  } as unknown as RecipientState;

  expect(recipientLocalReuse(state)).toBeNull();
  expect(revisionReads).toBe(1);
  expect(sourcesReads).toBe(1);
  expect(blockedReads).toBe(1);
});
