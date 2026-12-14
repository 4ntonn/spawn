import { describe, expect, it } from "vitest";
import {
  makeReleasePreviewRequest,
  readReleaseCatalog,
  readReleasePreview,
  type ReleaseSource,
} from "../../src/features/rooms/knowledgeReleasePreview";

const SOURCE: ReleaseSource = {
  ownerId: "owner-1",
  projectId: "project-1",
  roomId: "room-1",
  roomRevision: 1,
};
const DIGEST_A = "a".repeat(64);
const DIGEST_B = "b".repeat(64);
const MANIFEST = "c".repeat(64);

function makeCatalog(expiresAt = 2_000) {
  return {
    source: SOURCE,
    catalogId: "catalog-1",
    expiresAt,
    offers: [
      {
        offerId: "offer-1",
        recipient: {
          ownerId: "owner-2",
          projectId: "project-2",
          label: "Team B",
        },
        mode: "accepted_knowledge" as const,
        purpose: "derive" as const,
        items: [
          {
            selectionId: "know-1",
            kind: "knowledge" as const,
            label: "Accepted note",
            revision: "rev-1",
            bindingDigest: DIGEST_A,
            dependencies: [],
          },
        ],
      },
    ],
  };
}

describe("knowledgeReleasePreview clock and selection guards", () => {
  it("rejects an offer addressed back to the source owner and project", () => {
    const raw = makeCatalog(2_000);
    raw.offers[0].recipient = {
      ownerId: SOURCE.ownerId,
      projectId: SOURCE.projectId,
      label: "Same project",
    };
    expect(() => readReleaseCatalog(raw, SOURCE, 1_000)).toThrow(
      /Release preview is unavailable/,
    );
    const otherProject = makeCatalog(2_000);
    otherProject.offers[0].recipient = {
      ownerId: SOURCE.ownerId,
      projectId: "project-2",
      label: "Other project",
    };
    expect(readReleaseCatalog(otherProject, SOURCE, 1_000).offers).toHaveLength(1);
  });

  it("rejects NaN, non-positive, non-finite, and fractional now in readReleaseCatalog", () => {
    const raw = makeCatalog(2_000);
    for (const badNow of [Number.NaN, -Infinity, -1, 0, 1.5]) {
      expect(() => readReleaseCatalog(raw, SOURCE, badNow)).toThrow();
    }
  });

  it("rejects invalid now and non-array selected inputs in makeReleasePreviewRequest", () => {
    const catalog = readReleaseCatalog(makeCatalog(2_000), SOURCE, 1_000);
    for (const badNow of [Number.NaN, -Infinity, -1, 0, 1.5]) {
      expect(() =>
        makeReleasePreviewRequest(catalog, "offer-1", ["know-1"], badNow),
      ).toThrow();
    }
    expect(() =>
      makeReleasePreviewRequest(
        catalog,
        "offer-1",
        "know-1" as unknown as string[],
        1_000,
      ),
    ).toThrow(/Release preview is unavailable/);
  });

  it("rejects invalid now/catalogExpiry and empty or duplicate selection in readReleasePreview", () => {
    const catalog = readReleaseCatalog(makeCatalog(2_000), SOURCE, 1_000);
    const req = makeReleasePreviewRequest(catalog, "offer-1", ["know-1"], 1_000);
    const preview = {
      request: req,
      manifestSha256: MANIFEST,
      expiresAt: 1_500,
      state: "preview_only" as const,
      childState: "inactive" as const,
    };
    for (const badNow of [Number.NaN, -Infinity, 0, 1.5]) {
      expect(() => readReleasePreview(preview, req, badNow, 2_000)).toThrow();
    }
    for (const badExpiry of [Number.NaN, Infinity, 0, 1.5]) {
      expect(() => readReleasePreview(preview, req, 1_000, badExpiry)).toThrow();
    }
    const emptyReq = { ...req, selection: [] };
    expect(() =>
      readReleasePreview({ ...preview, request: emptyReq }, emptyReq, 1_000, 2_000),
    ).toThrow();
    const dupReq = {
      ...req,
      selection: [
        { selectionId: "know-1", bindingDigest: DIGEST_A },
        { selectionId: "know-1", bindingDigest: DIGEST_B },
      ],
    };
    expect(() =>
      readReleasePreview({ ...preview, request: dupReq }, dupReq, 1_000, 2_000),
    ).toThrow();
  });
});

describe("knowledgeReleasePreview joiner-only labels", () => {
  it("rejects a release item label made only of ZWNJ/ZWJ (invisible in review)", () => {
    expect(() =>
      readReleaseCatalog(
        {
          ...makeCatalog(),
          offers: [
            {
              ...makeCatalog().offers[0],
              items: [
                { ...makeCatalog().offers[0].items[0], label: "‌‍" },
              ],
            },
          ],
        },
        SOURCE,
        1_000,
      ),
    ).toThrow();
  });

  it("rejects a recipient label made only of ZWNJ/ZWJ", () => {
    expect(() =>
      readReleaseCatalog(
        {
          ...makeCatalog(),
          offers: [
            {
              ...makeCatalog().offers[0],
              recipient: { ownerId: "owner-2", projectId: "project-2", label: "‍" },
            },
          ],
        },
        SOURCE,
        1_000,
      ),
    ).toThrow();
  });

  it("still accepts a Persian label that uses ZWNJ inside visible text", () => {
    expect(() =>
      readReleaseCatalog(
        {
          ...makeCatalog(),
          offers: [
            {
              ...makeCatalog().offers[0],
              items: [
                { ...makeCatalog().offers[0].items[0], label: "گزارش پژوهش‌گران" },
              ],
            },
          ],
        },
        SOURCE,
        1_000,
      ),
    ).not.toThrow();
  });

  it("rejects a release item label made only of blank filler characters", () => {
    // U+2800, U+115F, U+3164 and U+FFA0 are not format characters, so the
    // forbidden-text check lets them through, and trim() does not strip
    // them — yet each renders as nothing in the recipient's review display.
    for (const blank of ["\u2800", "\u115F", "\u3164", "\uFFA0"]) {
      expect(() =>
        readReleaseCatalog(
          {
            ...makeCatalog(),
            offers: [
              {
                ...makeCatalog().offers[0],
                items: [
                  { ...makeCatalog().offers[0].items[0], label: blank },
                ],
              },
            ],
          },
          SOURCE,
          1_000,
        ),
      ).toThrow();
    }
  });
});

describe("knowledgeReleasePreview label line separators", () => {
  it("rejects U+2028/U+2029 inside item and recipient labels", () => {
    // A label is a single-line display string: the C0 range is refused
    // whole so a label cannot fake an extra line in the recipient's
    // review display. U+2028/U+2029 are neither Cf nor Cc, so they
    // slipped past that check while breaking the line the same way.
    for (const separator of ["\u2028", "\u2029"]) {
      expect(() =>
        readReleaseCatalog(
          {
            ...makeCatalog(),
            offers: [
              {
                ...makeCatalog().offers[0],
                items: [
                  {
                    ...makeCatalog().offers[0].items[0],
                    label: `Accepted${separator}note`,
                  },
                ],
              },
            ],
          },
          SOURCE,
          1_000,
        ),
      ).toThrow();
      expect(() =>
        readReleaseCatalog(
          {
            ...makeCatalog(),
            offers: [
              {
                ...makeCatalog().offers[0],
                recipient: {
                  ownerId: "owner-2",
                  projectId: "project-2",
                  label: `Team${separator}B`,
                },
              },
            ],
          },
          SOURCE,
          1_000,
        ),
      ).toThrow();
    }
    expect(() => readReleaseCatalog(makeCatalog(), SOURCE, 1_000)).not.toThrow();
  });
});
