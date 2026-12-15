import { describe, expect, it } from "vitest";
import { publicBackroomRpc } from "../src/public-backroom-reader";

const namespace = (delayMs: number) =>
  ({
    idFromName: (name: string) => name,
    get: () => ({
      fetch: async () => {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        return Response.json({ data: { ok: true }, request_id: "request_1" });
      },
    }),
  }) as never;

describe("publicBackroomRpc timeout", () => {
  it("an Infinity timeout does not collapse to an immediate deadline", async () => {
    await expect(
      publicBackroomRpc(namespace(25), "directory", "room_detail", { id: "r1" }, Number.POSITIVE_INFINITY),
    ).resolves.toEqual({ ok: true });
  });

  it("a NaN timeout falls back to the default deadline", async () => {
    await expect(
      publicBackroomRpc(namespace(25), "directory", "room_detail", { id: "r1" }, Number.NaN),
    ).resolves.toEqual({ ok: true });
  });

  it("a real short deadline still times out", async () => {
    await expect(
      publicBackroomRpc(namespace(50), "directory", "room_detail", { id: "r1" }, 5),
    ).rejects.toMatchObject({ code: "PUBLIC_BACKROOM_UNAVAILABLE", status: 503 });
  });
});
