import { describe, expect, it } from "vitest";
import { session } from "../../src/api/schemas";

const capabilities = {
  list_agents: false,
  list_tasks: false,
  list_chats: false,
  save_user_memory: false,
  publish_projection: false,
  wallet_auth: false,
  token_launch: false,
  live_inference: false,
};

describe("session authentication project", () => {
  it("accepts signed-out without a project and signed-in with one", () => {
    expect(
      session.safeParse({ authenticated: false, project_id: null, capabilities })
        .success,
    ).toBe(true);
    expect(
      session.safeParse({
        authenticated: true,
        project_id: "project-1",
        capabilities,
      }).success,
    ).toBe(true);
  });

  it("refuses a signed-out session naming an owner or wallet", () => {
    for (const [field, extra] of [
      ["owner_id", { owner_id: "owner-1" }],
      ["wallet_public_key", { wallet_public_key: "wallet-1" }],
    ] as const) {
      const parsed = session.safeParse({
        authenticated: false,
        project_id: null,
        capabilities,
        ...extra,
      });
      expect(parsed.success).toBe(false);
      if (!parsed.success)
        expect(parsed.error.issues).toEqual(
          expect.arrayContaining([expect.objectContaining({ path: [field] })]),
        );
    }
    expect(
      session.safeParse({
        authenticated: false,
        project_id: null,
        wallet_public_key: null,
        capabilities,
      }).success,
    ).toBe(true);
    expect(
      session.safeParse({
        authenticated: true,
        project_id: "project-1",
        owner_id: "owner-1",
        wallet_public_key: "wallet-1",
        capabilities,
      }).success,
    ).toBe(true);
  });

  it("refuses a signed-out session naming a project", () => {
    const parsed = session.safeParse({
      authenticated: false,
      project_id: "project-1",
      capabilities,
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success)
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: ["project_id"] }),
        ]),
      );
  });
});
