import { describe, expect, it } from "vitest";
import { session } from "../../src/api/schemas";

const blanks = ["", "  ", "\u200b", "\u2800", "\u0085"];

describe("blank-rendering session identifiers", () => {
  it("rejects present identifiers that render as nothing", () => {
    for (const field of ["project_id", "owner_id", "wallet_public_key"] as const) {
      for (const value of blanks) {
        const parsed = session.safeParse({
          authenticated: true,
          project_id: "project-1",
          [field]: value,
        });
        expect(parsed.success, `${field}=${JSON.stringify(value)}`).toBe(false);
        if (!parsed.success) {
          expect(parsed.error.issues).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                path: [field],
                message: `session.${field} must contain visible text when present`,
              }),
            ]),
          );
        }
      }
    }
  });

  it("accepts real identifiers, null, and omission", () => {
    expect(
      session.safeParse({
        authenticated: true,
        project_id: "project-1",
        owner_id: "owner-1",
        wallet_public_key: "Wallet111111111111111111111111111111111111",
      }).success,
    ).toBe(true);
    expect(
      session.safeParse({ authenticated: false, project_id: null }).success,
    ).toBe(true);
    expect(
      session.safeParse({
        authenticated: true,
        project_id: null,
        wallet_public_key: null,
      }).success,
    ).toBe(true);
  });
});
