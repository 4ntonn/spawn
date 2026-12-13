import { describe, expect, it } from "vitest";
import {
  creatorClipNode,
  creatorDefinition,
} from "../../src/api/creatorPipelineSchemas";

const blanks = ["\u200b", "\u2800", "\u0085", "\uFFF9", "\u{13430}"];

function makeClipNode(text: string) {
  return {
    node_id: "clip-1",
    kind: "render_clip" as const,
    source: { kind: "local" as const, source_id: "src-1" },
    in_ms: 0,
    out_ms: 5000,
    aspect: "9:16" as const,
    crop: { x: 0, y: 0, width: 1, height: 1 },
    captions: [{ from_ms: 0, to_ms: 1000, text }],
    audio: "source" as const,
  };
}

function makeDefinition(name: string) {
  return {
    version: 1 as const,
    name,
    preset_id: null,
    sources: [
      {
        source_id: "src-1",
        name: "Supplied recording",
        fingerprint: null,
        bytes: null,
        duration_ms: null,
        mime_type: null,
      },
    ],
    nodes: [makeClipNode("Hello")],
  };
}

describe("blank-rendering creator caption and definition name", () => {
  it("rejects a caption that renders as nothing at the caption text path", () => {
    for (const bad of blanks) {
      const parsed = creatorClipNode.safeParse(makeClipNode(bad));
      expect(parsed.success, `caption ${JSON.stringify(bad)}`).toBe(false);
      if (!parsed.success)
        expect(parsed.error.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ path: ["captions", 0, "text"] }),
          ]),
        );
    }
  });

  it("rejects a definition name that renders as nothing at the name path", () => {
    for (const bad of blanks) {
      const parsed = creatorDefinition.safeParse(makeDefinition(bad));
      expect(parsed.success, `name ${JSON.stringify(bad)}`).toBe(false);
      if (!parsed.success)
        expect(parsed.error.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ path: ["name"] }),
          ]),
        );
    }
  });

  it("accepts visible text carrying joiners inside it", () => {
    expect(creatorClipNode.safeParse(makeClipNode("a\u200db")).success).toBe(true);
    expect(creatorDefinition.safeParse(makeDefinition("My pipeline")).success).toBe(true);
  });
});
