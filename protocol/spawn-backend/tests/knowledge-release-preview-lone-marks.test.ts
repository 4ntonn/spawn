import { describe, expect, it } from "vitest";
import {
  readReleaseCatalog,
  type ReleaseSource,
} from "../../src/features/rooms/knowledgeReleasePreview";

const SOURCE: ReleaseSource = {
  ownerId: "owner-1",
  projectId: "project-1",
  roomId: "room-1",
  roomRevision: 1,
};
const DIGEST_A = "a".repeat(64);

function makeCatalog(itemLabel = "Accepted note", recipientLabel = "Team B") {
  return {
    source: SOURCE,
    catalogId: "catalog-1",
    expiresAt: 2_000,
    offers: [
      {
        offerId: "offer-1",
        recipient: {
          ownerId: "owner-2",
          projectId: "project-2",
          label: recipientLabel,
        },
        mode: "accepted_knowledge" as const,
        purpose: "derive" as const,
        items: [
          {
            selectionId: "know-1",
            kind: "knowledge" as const,
            label: itemLabel,
            revision: "rev-1",
            bindingDigest: DIGEST_A,
            dependencies: [],
          },
        ],
      },
    ],
  };
}

describe("knowledgeReleasePreview lone combining mark labels", () => {
  it("rejects a release item label made only of lone combining marks", () => {
    // Mn (U+0301, U+093C) and Me (U+20D0) marks with no base character
    // name nothing in the recipient's review display.
    for (const label of ["\u0301", "\u20d0", "\u0301\u093c", " \u0301 ", "\u0301\u2800"]) {
      expect(() => readReleaseCatalog(makeCatalog(label), SOURCE, 1_000)).toThrow(
        /Release preview is unavailable/,
      );
    }
  });

  it("rejects a recipient label made only of lone combining marks", () => {
    expect(() =>
      readReleaseCatalog(makeCatalog("Accepted note", "\u0301\u20d0"), SOURCE, 1_000),
    ).toThrow(/Release preview is unavailable/);
  });

  it("keeps a combining mark on a visible base, stored unchanged", () => {
    const catalog = readReleaseCatalog(makeCatalog("cafe\u0301 note"), SOURCE, 1_000);
    expect(catalog.offers[0].items[0].label).toBe("cafe\u0301 note");
  });
});
