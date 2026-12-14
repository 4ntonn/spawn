import { describe, expect, it } from "vitest";
import { parsePixelGridResult } from "../src/external-work/pixel-grid-contract";

function result(palette: string[]) {
  return JSON.stringify({
    schema_version: "spawn.pixel-grid.v1",
    palette,
    frames: [{ id: "tile", kind: "tile", width: 1, height: 1, pixels: [0] }],
  });
}

describe("pixel-grid palette uniqueness", () => {
  it("accepts distinct palette colors", () => {
    expect(parsePixelGridResult(result(["#00000000", "#ff0000ff"])).value.palette).toHaveLength(2);
  });

  it("refuses a repeated palette color in any letter case", () => {
    expect(() => parsePixelGridResult(result(["#ff0000ff", "#ff0000ff"]))).toThrow();
    expect(() => parsePixelGridResult(result(["#FF0000FF", "#ff0000ff"]))).toThrow();
  });
});
