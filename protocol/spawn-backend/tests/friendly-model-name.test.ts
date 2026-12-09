import { describe, expect, it } from "vitest";
import { friendlyModelName } from "../../src/features/models/modelCatalogue";

describe("friendlyModelName runtime input guard", () => {
  it("strips OpenRouter prefixes and falls back on blank strings", () => {
    expect(friendlyModelName("OpenRouter: Claude 3.7 Sonnet")).toBe(
      "Claude 3.7 Sonnet",
    );
    expect(friendlyModelName("   ")).toBe("Model name unavailable");
  });

  it("returns fallback label instead of throwing TypeError on non-string runtime inputs", () => {
    for (const invalid of [null, undefined, 123, {}, []]) {
      expect(friendlyModelName(invalid)).toBe("Model name unavailable");
    }
  });
});
