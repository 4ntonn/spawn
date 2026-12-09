import { describe, expect, it, vi } from "vitest";
import { coordinateKnowledgeFork } from "../src/backroom-privacy/knowledge-fork-coordinator";

describe("coordinateKnowledgeFork non-cloneable reservation guard", () => {
  it("throws FORK_RESERVATION_INVALID instead of raw DataCloneError when reservation is non-cloneable", async () => {
    const scope = { ownerId: "owner-1", projectId: "proj-1" };
    const request = { releaseId: "rel-1", manifestSha256: "a".repeat(64) };
    const port = {
      reserveOrRead: vi.fn(async () => ({
        state: "reserved",
        reservation: {
          operationId: "op-1",
          recipient: { ...scope },
          releaseId: request.releaseId,
          manifestSha256: request.manifestSha256,
          fence: "fence-1",
          objects: [],
          extra: () => {},
        },
      })),
      readSelected: vi.fn(),
      stageSelected: vi.fn(),
      commitInactive: vi.fn(),
      refuseInvalid: vi.fn(),
    } as any;

    await expect(
      coordinateKnowledgeFork(port, scope, request),
    ).rejects.toThrow("FORK_RESERVATION_INVALID");
    expect(port.readSelected).not.toHaveBeenCalled();
    expect(port.refuseInvalid).not.toHaveBeenCalled();
  });
});
