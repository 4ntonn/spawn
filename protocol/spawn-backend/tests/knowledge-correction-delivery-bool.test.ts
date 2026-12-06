import { createHash } from "node:crypto";
import { describe, expect, test, vi } from "vitest";
import {
  deliverCorrection,
  type CorrectionClaim,
  type CorrectionDeliveryPort,
  type CorrectionReceipt,
} from "../src/backroom-privacy/knowledge-correction-delivery";

const noticeBytes = new TextEncoder().encode("correction-notice-v1");
const noticeDigest = createHash("sha256").update(noticeBytes).digest("hex");
const scope = {
  ownerId: "owner_1",
  projectId: "project_1",
  childId: "child_1",
};
const validClaim: CorrectionClaim = {
  fence: "fence_1",
  packet: {
    deliveryId: "del_1",
    recipient: scope,
    noticeDigest,
    noticeBytes,
  },
};
const validReceipt: CorrectionReceipt = {
  deliveryId: "del_1",
  recipient: scope,
  noticeDigest,
  outcome: "recorded",
  receiptDigest: "a".repeat(64),
};

describe("deliverCorrection strict boolean port outcome checks", () => {
  test("treats non-boolean truthy authenticate replies as unauthenticated and retries instead of completing", async () => {
    for (const nonBool of ["false", 1, {}, { ok: false }]) {
      const complete = vi.fn(async () => true);
      const retry = vi.fn(async () => true);
      const port: CorrectionDeliveryPort = {
        async claim() {
          return validClaim;
        },
        async dispatch() {
          return validReceipt;
        },
        async authenticate() {
          return nonBool as unknown as boolean;
        },
        complete,
        retry,
        async hold() {
          return true;
        },
      };

      await expect(deliverCorrection(port)).resolves.toBe("retry");
      expect(complete).not.toHaveBeenCalled();
      expect(retry).toHaveBeenCalledTimes(1);
    }

    // Valid control with strict boolean true records cleanly.
    const complete = vi.fn(async () => true);
    const port: CorrectionDeliveryPort = {
      async claim() {
        return validClaim;
      },
      async dispatch() {
        return validReceipt;
      },
      async authenticate() {
        return true;
      },
      complete,
      async retry() {
        return true;
      },
      async hold() {
        return true;
      },
    };
    await expect(deliverCorrection(port)).resolves.toBe("recorded");
    expect(complete).toHaveBeenCalledTimes(1);
  });

  test("requires strict boolean true from complete, retry, and hold before reporting success", async () => {
    for (const nonBool of ["false", 1, { ok: false }]) {
      const portComplete: CorrectionDeliveryPort = {
        async claim() {
          return validClaim;
        },
        async dispatch() {
          return validReceipt;
        },
        async authenticate() {
          return true;
        },
        async complete() {
          return nonBool as unknown as boolean;
        },
        async retry() {
          return true;
        },
        async hold() {
          return true;
        },
      };
      await expect(deliverCorrection(portComplete)).resolves.toBe("stale");

      const portRetry: CorrectionDeliveryPort = {
        async claim() {
          return validClaim;
        },
        async dispatch() {
          return null;
        },
        async authenticate() {
          return false;
        },
        async complete() {
          return false;
        },
        async retry() {
          return nonBool as unknown as boolean;
        },
        async hold() {
          return true;
        },
      };
      await expect(deliverCorrection(portRetry)).resolves.toBe("stale");

      const portHold: CorrectionDeliveryPort = {
        async claim() {
          return { ...validClaim, fence: "" };
        },
        async dispatch() {
          return validReceipt;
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
          return nonBool as unknown as boolean;
        },
      };
      await expect(deliverCorrection(portHold)).resolves.toBe("stale");
    }
  });
});
