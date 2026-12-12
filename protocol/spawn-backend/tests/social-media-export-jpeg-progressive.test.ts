import { describe, expect, it } from "vitest";
import {
  inspectGeneratedMediaBytes,
  SocialMediaError,
} from "../src/social/media-export";

// A 16x16 three-component progressive JPEG written by libjpeg-turbo's
// `cjpeg -progressive`: one SOF2 frame and its default script of ten scans
// (DC first and refinement scans over all components, AC band scans of one
// component each, and AC refinement scans).
const PROGRESSIVE = Uint8Array.from(
  atob(
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wgARCAAQABADASIAAhEBAxEB/8QAFgABAQEAAAAAAAAAAAAAAAAAAgAE/8QAFQEBAQAAAAAAAAAAAAAAAAAAAgX/2gAMAwEAAhADEAAAAcImLv8A/8QAFhABAQEAAAAAAAAAAAAAAAAAMgAQ/9oACAEBAAEFAlqv/8QAGBEAAgMAAAAAAAAAAAAAAAAAcbExM+H/2gAIAQMBAT8BrCxCP//EABURAQEAAAAAAAAAAAAAAAAAAAAy/9oACAECAQE/AZf/xAAXEAADAQAAAAAAAAAAAAAAAAAAYbEQ/9oACAEBAAY/AnddP//EABcQAQEBAQAAAAAAAAAAAAAAAPAxABD/2gAIAQEAAT8hZesu/9oADAMBAAIAAwAAABCT/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAwEBPxAg/8QAGBEAAgMAAAAAAAAAAAAAAAAAMbFxoeH/2gAIAQIBAT8QosUD/8QAGBAAAwEBAAAAAAAAAAAAAAAAMXHw4RD/2gAIAQEAAT8QmaZ5M0z/AP/Z",
  ),
  (c) => c.charCodeAt(0),
);

/** Rewrite the Ss, Se and Ah/Al bytes of the scan header at `scan`
 * (0-based, in file order). A marker byte pair cannot occur inside
 * entropy-coded data, so the n-th FF DA pair is the n-th scan header. */
function withScan(
  scan: number,
  values: { ss?: number; se?: number; ahal?: number },
): Uint8Array {
  const bytes = PROGRESSIVE.slice();
  let at = -1;
  for (let i = 0, seen = -1; i + 1 < bytes.length; i++) {
    if (bytes[i] === 0xff && bytes[i + 1] === 0xda && ++seen === scan) {
      at = i;
      break;
    }
  }
  expect(at).toBeGreaterThan(0);
  const params = at + 5 + 2 * bytes[at + 4];
  if (values.ss !== undefined) bytes[params] = values.ss;
  if (values.se !== undefined) bytes[params + 1] = values.se;
  if (values.ahal !== undefined) bytes[params + 2] = values.ahal;
  return bytes;
}

const refused = (bytes: Uint8Array) =>
  expect(() => inspectGeneratedMediaBytes(bytes)).toThrow(SocialMediaError);

describe("JPEG progressive scan parameters", () => {
  it("accepts the progressive scans libjpeg-turbo writes", () => {
    expect(inspectGeneratedMediaBytes(PROGRESSIVE)).toMatchObject({
      mime_type: "image/jpeg",
      width: 16,
      height: 16,
    });
  });

  it("rejects a spectral band no progressive decoder can code", () => {
    // Scan 1 is an AC band of component 1 (Ss=1, Se=5, Al=2).
    refused(withScan(1, { se: 0 })); // Ss > Se
    refused(withScan(1, { se: 64 })); // past the 64 coefficients
    // Scan 0 is the DC first scan over all three components: a DC scan
    // must stop at coefficient 0.
    refused(withScan(0, { se: 1 }));
    // Scan 6 is the DC refinement scan over all three components; an AC
    // band may cover only one component.
    refused(withScan(6, { ss: 1, se: 63 }));
  });

  it("rejects successive-approximation bits out of range", () => {
    // Al above 13 in a first scan.
    refused(withScan(1, { ahal: 0x0e }));
    // Scan 5 refines Ah=2 to Al=1; a refinement adds exactly one bit.
    refused(withScan(5, { ahal: 0x23 }));
  });

  it("accepts the same parameters a valid script could use", () => {
    expect(inspectGeneratedMediaBytes(withScan(1, { se: 63 }))).toMatchObject(
      { mime_type: "image/jpeg" },
    );
    expect(inspectGeneratedMediaBytes(withScan(1, { se: 1 }))).toMatchObject(
      { mime_type: "image/jpeg" },
    );
    expect(
      inspectGeneratedMediaBytes(withScan(1, { ahal: 0x0d })),
    ).toMatchObject({ mime_type: "image/jpeg" });
  });
});
