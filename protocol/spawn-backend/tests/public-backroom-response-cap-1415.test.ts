import { describe, expect, it } from "vitest";
import { publicBackroomRpc } from "../src/public-backroom-reader";

const namespace = (body: string) => ({
  idFromName: (name: string) => name,
  get: () => ({ fetch: async () => new Response(body, { status: 200 }) }),
}) as never;

describe("public backroom rpc response bound", () => {
  it("returns a small envelope's data", async () => {
    await expect(publicBackroomRpc(namespace(JSON.stringify({ data: { ok: true }, request_id: "req_1" })), "directory", "room_detail", {}))
      .resolves.toEqual({ ok: true });
  });
  it("refuses an oversized envelope instead of buffering it whole", async () => {
    const big = JSON.stringify({ data: { padding: "x".repeat(3 * 1024 * 1024) }, request_id: "req_1" });
    await expect(publicBackroomRpc(namespace(big), "directory", "room_detail", {})).rejects.toThrow();
  });
});
