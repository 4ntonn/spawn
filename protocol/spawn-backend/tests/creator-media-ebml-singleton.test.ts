import { describe, expect, it } from "vitest";
import { DomainError } from "../src/common";
import { assertCreatorVideoHeader } from "../src/core/creator-media-policy";

function makeEbmlHeader(body: number[]): Uint8Array {
  if (body.length >= 127) throw new Error("body too large for 1-byte VINT");
  return new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x80 | body.length, ...body]);
}

function docTypeElement(value: string): number[] {
  const bytes = [...value].map((ch) => ch.charCodeAt(0));
  return [0x42, 0x82, 0x80 | bytes.length, ...bytes];
}

function singletonElement(id: number, value: number): number[] {
  return [(id >> 8) & 0xff, id & 0xff, 0x81, value];
}

describe("creator WebM EBML singleton header elements", () => {
  it("accepts each singleton header element once and repeated Void elements", () => {
    const valid = makeEbmlHeader([
      ...singletonElement(0x4286, 1),
      ...singletonElement(0x42f7, 4),
      ...singletonElement(0x42f3, 8),
      ...docTypeElement("webm"),
      ...singletonElement(0x4287, 2),
      ...singletonElement(0x4285, 2),
      0xec, 0x81, 0x00,
      0xec, 0x81, 0x00,
    ]);
    expect(() => assertCreatorVideoHeader(valid, "video/webm")).not.toThrow();
  });

  it("refuses a second EBMLVersion, MaxIDLength, MaxSizeLength, DocTypeVersion or DocTypeReadVersion", () => {
    for (const id of [0x4286, 0x42f7, 0x42f3, 0x4287, 0x4285]) {
      const duplicate = makeEbmlHeader([
        ...docTypeElement("webm"),
        ...singletonElement(id, 1),
        ...singletonElement(id, 2),
      ]);
      expect(() => assertCreatorVideoHeader(duplicate, "video/webm")).toThrow(DomainError);
      try {
        assertCreatorVideoHeader(duplicate, "video/webm");
      } catch (err) {
        expect((err as DomainError).code).toBe("CREATOR_CLIP_CONTAINER_INVALID");
        expect((err as DomainError).status).toBe(422);
      }
    }
  });
});
