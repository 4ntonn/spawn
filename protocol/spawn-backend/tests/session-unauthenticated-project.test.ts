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
