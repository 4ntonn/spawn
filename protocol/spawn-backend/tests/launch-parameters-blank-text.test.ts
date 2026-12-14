import { describe, expect, it } from "vitest";
import { launchParameters } from "../../src/api/schemas";

const blanks = ["", "  ", "\u200b", "\u2800", "\u0085", "\u0000", "\u0007"];
const base = {
  name: "Token",
  symbol: "TKN",
  description: "A token",
  metadata_uri: "https://example.com/meta.json",
  mode: "creation_only" as const,
};

describe("retained launch parameter compatibility", () => {
  it("keeps metadata admitted by the retained token writer unchanged", () => {
    for (const field of ["name", "symbol", "description"] as const) {
      for (const value of ["\u200b", "\u2800", "Cafe\u0301", "می\u200cروم"]) {
        const parsed = launchParameters.parse({ ...base, [field]: value });
        expect(parsed[field]).toBe(value);
      }
    }
    const oldUri = "https://assets.example/old.json";
    expect(launchParameters.parse({ ...base, metadata_uri: oldUri }).metadata_uri).toBe(oldUri);
  });

  it("rejects a blank-rendering mint_public_key when present", () => {
    for (const value of blanks) {
      const parsed = launchParameters.safeParse({ ...base, mint_public_key: value });
      expect(parsed.success, `mint_public_key=${JSON.stringify(value)}`).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              path: ["mint_public_key"],
              message:
                "launch.parameters.mint_public_key must contain visible text when present",
            }),
          ]),
        );
      }
    }
  });

  it("accepts visible parameters and an omitted mint_public_key", () => {
    expect(launchParameters.safeParse(base).success).toBe(true);
    expect(
      launchParameters.safeParse({ ...base, name: "My Token!", mint_public_key: "mint-1" })
        .success,
    ).toBe(true);
  });
});
