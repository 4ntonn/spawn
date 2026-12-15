import { describe, expect, it } from "vitest";
import { friendlyModelName } from "../../src/features/models/modelCatalogue";

describe("friendlyModelName OpenRouter prefix", () => {
  it("strips a leading provider prefix", () => {
    expect(friendlyModelName("OpenRouter: Claude 3.7 Sonnet")).toBe("Claude 3.7 Sonnet");
    expect(friendlyModelName("  openrouter/GPT-5")).toBe("GPT-5");
  });
  it("keeps OpenRouter when it is part of the model name", () => {
    expect(friendlyModelName("Claude via OpenRouter")).toBe("Claude via OpenRouter");
    expect(friendlyModelName("my-openrouter-model")).toBe("my-openrouter-model");
  });
});
