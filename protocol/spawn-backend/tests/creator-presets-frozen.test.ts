import { describe, expect, it } from "vitest";
import {
  CREATOR_PRESETS,
  creatorPreset,
} from "../../src/features/rooms/creatorPresets";

describe("creator presets", () => {
  it("cannot be rewritten through the exported table", () => {
    const first = CREATOR_PRESETS[0]!;
    expect(() => {
      (CREATOR_PRESETS as unknown as unknown[]).push(first);
    }).toThrow();
    expect(() => {
      (first.definition.sources[0] as { name: string }).name = "caller edited";
    }).toThrow();
    expect(creatorPreset("clip-one").sources[0]?.name).toBe("Supplied recording");
    // The shared source object must not leak one preset's edit into another.
    expect(creatorPreset("three-clips").sources[0]?.name).toBe("Supplied recording");
  });

  it("still hands out an editable clone per caller", () => {
    const definition = creatorPreset("clip-one");
    definition.name = "My edit";
    expect(creatorPreset("clip-one").name).toBe("Clip one");
  });
});
