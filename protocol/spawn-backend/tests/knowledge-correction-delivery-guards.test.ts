import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import {
  correctionFenceAllows,
  deliverCorrection,
  mapCorrection,
  type CorrectionDeliveryPort,
  type CorrectionScope,
  type CurrentCorrectionStatus,
  type LineageRecord,
  type ReuseFence,
} from "../src/backroom-privacy/knowledge-correction-delivery";

const SCOPE: CorrectionScope = {
  ownerId: "owner_1",
  projectId: "project_1",
  childId: "child_1",
};
const DIGEST_A = "a".repeat(64);
const DIGEST_B = "b".repeat(64);
const DIGEST_C = "c".repeat(64);

test("correctionFenceAllows rejects sparse source arrays and non-array inputs", () => {
  const status: CurrentCorrectionStatus = {
    scope: SCOPE,
    candidate: DIGEST_A,
    epoch: 1,
    sources: [DIGEST_A, DIGEST_B],
    state: "current",
  };

  // All-holes sparse array of matching length must never pass Array.prototype.every
  const allHoles = new Array<string>(2);
  const sparseFence: ReuseFence = {
    scope: SCOPE,
    candidate: DIGEST_A,
    epoch: 1,
    sources: allHoles,
  };
  expect(correctionFenceAllows(sparseFence, status)).toBe(false);

  // Trailing hole after a valid prefix must fail closed
  const trailingHole = new Array<string>(2);
  trailingHole[0] = DIGEST_A;
  expect(
    correctionFenceAllows({ ...sparseFence, sources: trailingHole }, status),
  ).toBe(false);

  // Sparse status.sources must also fail closed
  const sparseStatusSources = new Array<string>(2);
  sparseStatusSources[0] = DIGEST_A;
  expect(
    correctionFenceAllows(
      { scope: SCOPE, candidate: DIGEST_A, epoch: 1, sources: [DIGEST_A, DIGEST_B] },
      { ...status, sources: sparseStatusSources },
    ),
  ).toBe(false);

  // Malformed expected/sources types must return false instead of throwing
  expect(
    correctionFenceAllows(null as unknown as ReuseFence, status),
  ).toBe(false);
  expect(
    correctionFenceAllows(
      { ...sparseFence, sources: "not-an-array" as unknown as string[] },
      status,
    ),
  ).toBe(false);
});

test("deliverCorrection routes retained claims with missing or non-object packet to hold", async () => {
  let held = 0;
  let dispatched = 0;
  const port: CorrectionDeliveryPort = {
    async claim() {
      return { fence: "fence_1", packet: null } as unknown as Awaited<
        ReturnType<CorrectionDeliveryPort["claim"]>
      >;
    },
    async dispatch() {
      dispatched++;
      return null;
    },
    async authenticate() {
      return false;
    },
    async complete() {
      return false;
    },
    async retry() {
      return false;
    },
    async hold() {
      held++;
      return true;
    },
  };

  await expect(deliverCorrection(port)).resolves.toBe("held");
  expect(held).toBe(1);
  expect(dispatched).toBe(0);
});

test("mapCorrection fails closed with unknown on sparse or malformed lineage records", () => {
  const sparseRecords = new Array<LineageRecord>(2);
  sparseRecords[0] = { revision: DIGEST_A, aliases: [], dependsOn: [] };
  expect(mapCorrection(sparseRecords, DIGEST_A)).toEqual({ state: "unknown" });

  const sparseAliases = new Array<string>(2);
  sparseAliases[0] = DIGEST_B;
  expect(
    mapCorrection(
      [{ revision: DIGEST_A, aliases: sparseAliases, dependsOn: [] }],
      DIGEST_A,
    ),
  ).toEqual({ state: "unknown" });

  const sparseDepends = new Array<string>(2);
  sparseDepends[0] = DIGEST_A;
  expect(
    mapCorrection(
      [
        { revision: DIGEST_A, aliases: [], dependsOn: [] },
        { revision: DIGEST_C, aliases: [], dependsOn: sparseDepends },
      ],
      DIGEST_A,
    ),
  ).toEqual({ state: "unknown" });

  expect(
    mapCorrection(null as unknown as LineageRecord[], DIGEST_A),
  ).toEqual({ state: "unknown" });
});

test("deliverCorrection holds claims with extra fields and retries receipts with getters or hidden keys", async () => {
  const noticeBytes = new TextEncoder().encode("correction-payload");
  const noticeDigest = createHash("sha256").update(noticeBytes).digest("hex");
  const basePacket = {
    deliveryId: "del_1",
    recipient: SCOPE,
    noticeDigest,
    noticeBytes,
  };

  for (const badClaim of [
    { fence: "fence_1", packet: basePacket, injected: true },
    { fence: "fence_1", packet: { ...basePacket, injected: true } },
  ]) {
    let held = 0;
    let dispatched = 0;
    const port: CorrectionDeliveryPort = {
      async claim() {
        return badClaim as unknown as Awaited<ReturnType<CorrectionDeliveryPort["claim"]>>;
      },
      async dispatch() {
        dispatched++;
        return null;
      },
      async authenticate() {
        return true;
      },
      async complete() {
        return true;
      },
      async retry() {
        return true;
      },
      async hold() {
        held++;
        return true;
      },
    };
    await expect(deliverCorrection(port)).resolves.toBe("held");
    expect(held).toBe(1);
    expect(dispatched).toBe(0);
  }

  let outcomeReads = 0;
  const getterReceipt = {
    deliveryId: "del_1",
    recipient: SCOPE,
    noticeDigest,
    receiptDigest: DIGEST_A,
    get outcome() {
      outcomeReads++;
      return outcomeReads === 1 ? "recorded" : "tampered";
    },
  };
  const hiddenKeyReceipt = {
    deliveryId: "del_1",
    recipient: SCOPE,
    noticeDigest,
    outcome: "recorded" as const,
    receiptDigest: DIGEST_A,
  };
  Object.defineProperty(hiddenKeyReceipt, "hidden", {
    value: "x",
    enumerable: false,
  });
  const symbolKeyReceipt = {
    deliveryId: "del_1",
    recipient: SCOPE,
    noticeDigest,
    outcome: "recorded" as const,
    receiptDigest: DIGEST_A,
    [Symbol("extra")]: "y",
  };

  for (const badReceipt of [getterReceipt, hiddenKeyReceipt, symbolKeyReceipt]) {
    let authenticated = 0;
    let retried = 0;
    const port: CorrectionDeliveryPort = {
      async claim() {
        return { fence: "fence_1", packet: basePacket };
      },
      async dispatch() {
        return badReceipt;
      },
      async authenticate() {
        authenticated++;
        return true;
      },
      async complete() {
        return true;
      },
      async retry() {
        retried++;
        return true;
      },
      async hold() {
        return true;
      },
    };
    await expect(deliverCorrection(port)).resolves.toBe("retry");
    expect(authenticated).toBe(0);
    expect(retried).toBe(1);
  }
});

test("mapCorrection fails closed on getter TOCTOU or undeclared keys in lineage records", () => {
  let reads = 0;
  const mutatingRecord = {
    revision: DIGEST_B,
    aliases: [],
    get dependsOn() {
      reads++;
      return reads === 1 ? [] : [DIGEST_A];
    },
  } as unknown as LineageRecord;

  expect(
    mapCorrection(
      [{ revision: DIGEST_A, aliases: [], dependsOn: [] }, mutatingRecord],
      DIGEST_A,
    ),
  ).toEqual({ state: "unknown" });

  expect(
    mapCorrection(
      [{ revision: DIGEST_A, aliases: [], dependsOn: [], extra: 1 } as unknown as LineageRecord],
      DIGEST_A,
    ),
  ).toEqual({ state: "unknown" });

  const valid = mapCorrection(
    [
      { revision: DIGEST_A, aliases: [], dependsOn: [] },
      { revision: DIGEST_B, aliases: [DIGEST_C], dependsOn: [DIGEST_A] },
    ],
    DIGEST_A,
  );
  expect(valid).toEqual({
    state: "resolved",
    affected: [DIGEST_A, DIGEST_B, DIGEST_C],
  });
});

test("deliverCorrection dispatches, authenticates, and completes using the validated sanitized claim snapshot", async () => {
  const originalBytes = new TextEncoder().encode("validated-notice-body");
  const noticeDigest = createHash("sha256").update(originalBytes).digest("hex");
  const sharedClaim = {
    fence: "fence_1",
    packet: {
      deliveryId: "del_1",
      recipient: { ...SCOPE },
      noticeDigest,
      noticeBytes: originalBytes,
    },
  };
  const seen: { dispatch?: unknown; authenticate?: unknown; complete?: unknown } = {};
  const origDigest = crypto.subtle.digest.bind(crypto.subtle);
  const digestSpy = async (algorithm: AlgorithmIdentifier, data: BufferSource) => {
    const out = await origDigest(algorithm, data);
    // Mutate retained claim and its buffers during the async sha256 await gap.
    sharedClaim.fence = "tampered_fence";
    sharedClaim.packet.recipient.childId = "tampered_child";
    sharedClaim.packet.noticeBytes[0] ^= 0xff;
    return out;
  };
  crypto.subtle.digest = digestSpy as typeof crypto.subtle.digest;
  try {
    const port: CorrectionDeliveryPort = {
      async claim() {
        return sharedClaim;
      },
      async dispatch(dispatchedClaim) {
        seen.dispatch = structuredClone(dispatchedClaim);
        // Mutating the dispatched copy must not affect authenticate/complete.
        (dispatchedClaim as { fence: string }).fence = "mutated_by_dispatch";
        dispatchedClaim.packet.noticeBytes[0] ^= 0xff;
        return {
          deliveryId: "del_1",
          recipient: SCOPE,
          noticeDigest,
          outcome: "recorded" as const,
          receiptDigest: DIGEST_A,
        };
      },
      async authenticate(authClaim) {
        seen.authenticate = structuredClone(authClaim);
        return true;
      },
      async complete(completeClaim) {
        seen.complete = structuredClone(completeClaim);
        return true;
      },
      async retry() {
        return true;
      },
      async hold() {
        return true;
      },
    };

    await expect(deliverCorrection(port)).resolves.toBe("recorded");
    for (const observed of [seen.dispatch, seen.authenticate, seen.complete]) {
      expect(observed).toMatchObject({
        fence: "fence_1",
        packet: {
          deliveryId: "del_1",
          recipient: SCOPE,
          noticeDigest,
        },
      });
      expect(
        new TextDecoder().decode((observed as { packet: { noticeBytes: Uint8Array } }).packet.noticeBytes),
      ).toBe("validated-notice-body");
    }
  } finally {
    crypto.subtle.digest = origDigest;
  }
});
