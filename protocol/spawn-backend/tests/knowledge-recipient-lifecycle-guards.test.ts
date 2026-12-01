import { expect, test } from "vitest";
import {
  applyRecipientCommand,
  initialRecipientState,
  type KnowledgeRecipientPort,
  type RecipientCommand,
  type RecipientScope,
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
const PIN_B: SourcePin = { releaseDigest: HEX_B, revisionDigest: HEX_B };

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
