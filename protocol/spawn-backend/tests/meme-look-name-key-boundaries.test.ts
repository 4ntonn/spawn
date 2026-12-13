import { describe, expect, it } from "vitest";
import { memeLookCatalogue } from "../../src/api/memeLookSchemas";

function catalogue(secondName: string) {
  const look = {
    look_id: "classic",
    name: "Deep fried",
    prompt: "Make a classic meme.",
    products: ["meme_pack"] as const,
    sample: null,
  };
  return {
    schema: "spawn.meme-looks.v1" as const,
    looks: [look, { ...look, look_id: "classic_two", name: secondName }],
    default_look_ids: ["classic"],
  };
}

describe("memeLookCatalogue name key boundaries", () => {
  it("accepts distinct look names", () => {
    expect(memeLookCatalogue.safeParse(catalogue("Deep-fried")).success).toBe(
      true,
    );
  });

  it("rejects the same name padded with an invisible character at either boundary", () => {
    expect(
      memeLookCatalogue.safeParse(catalogue("Deep fried \u200b")).success,
    ).toBe(false);
    expect(
      memeLookCatalogue.safeParse(catalogue("\u200b Deep fried")).success,
    ).toBe(false);
  });

  it("rejects the same name separated by a tab or newline", () => {
    expect(memeLookCatalogue.safeParse(catalogue("Deep\tfried")).success).toBe(
      false,
    );
    expect(memeLookCatalogue.safeParse(catalogue("Deep\nfried")).success).toBe(
      false,
    );
  });

  it("rejects the same name carrying a control character", () => {
    expect(
      memeLookCatalogue.safeParse(catalogue("Deep fried\u0007")).success,
    ).toBe(false);
  });
});
