import { describe, expect, it } from "vitest";
import {
  makeReleasePreviewRequest,
  readReleaseCatalog,
  readReleasePreview,
  type ReleaseCatalog,
  type ReleaseSource,
} from "../../src/features/rooms/knowledgeReleasePreview";

const SOURCE: ReleaseSource = {
  ownerId: "owner-1",
  projectId: "project-1",
  roomId: "room-1",
  roomRevision: 1,
};
const DIGEST_A = "a".repeat(64);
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
            dependencies: [] as string[],
          },
        ],
      },
    ],
  };
}

describe("knowledgeReleasePreview snapshot-first and dense-array guards", () => {
  it("rejects sparse offers, items, dependencies, and selection arrays", () => {
    const sparseOffersCatalog = makeCatalog();
    const sparseOffers = [...sparseOffersCatalog.offers];
    sparseOffers.length = 2;
    sparseOffersCatalog.offers = sparseOffers;
    expect(() => readReleaseCatalog(sparseOffersCatalog, SOURCE, 1_000)).toThrow(
      /Release preview is unavailable/,
    );

    const sparseItemsCatalog = makeCatalog();
    const sparseItems = [...sparseItemsCatalog.offers[0].items];
    sparseItems.length = 2;
    sparseItemsCatalog.offers[0].items = sparseItems;
    expect(() => readReleaseCatalog(sparseItemsCatalog, SOURCE, 1_000)).toThrow(
      /Release preview is unavailable/,
    );

    const sparseDepsCatalog = makeCatalog();
    sparseDepsCatalog.offers[0].items.push({
      selectionId: "know-2",
      kind: "knowledge",
      label: "Second note",
      revision: "rev-2",
      bindingDigest: "b".repeat(64),
      dependencies: ["know-1"],
    });
    const sparseDeps: string[] = ["know-1"];
    sparseDeps.length = 2;
    sparseDepsCatalog.offers[0].items[1].dependencies = sparseDeps;
    expect(() => readReleaseCatalog(sparseDepsCatalog, SOURCE, 1_000)).toThrow(
      /Release preview is unavailable/,
    );

    const validCatalog = readReleaseCatalog(makeCatalog(), SOURCE, 1_000);
    const req = makeReleasePreviewRequest(validCatalog, "offer-1", ["know-1"], 1_000);
    const sparseSelection = [...req.selection];
    sparseSelection.length = 2;
    const sparseReq = { ...req, selection: sparseSelection };
    expect(() =>
      readReleasePreview(
        {
          request: sparseReq,
          manifestSha256: MANIFEST,
          expiresAt: 1_500,
          state: "preview_only",
          childState: "inactive",
        },
        sparseReq,
        1_000,
        2_000,
      ),
    ).toThrow(/Release preview is unavailable/);
  });

  it("snapshots raw inputs before validating so getter TOCTOU cannot forge state or expiry", () => {
    const validCatalog = readReleaseCatalog(makeCatalog(), SOURCE, 1_000);
    const req = makeReleasePreviewRequest(validCatalog, "offer-1", ["know-1"], 1_000);

    // Getter on preview.state returns "preview_only" during validation, then "committed" on clone.
    let stateReads = 0;
    const forgedStatePreview = {
      request: req,
      manifestSha256: MANIFEST,
      expiresAt: 1_500,
      childState: "inactive" as const,
      get state() {
        stateReads++;
        return stateReads === 1 ? "preview_only" : "committed";
      },
    };
    const preview = readReleasePreview(forgedStatePreview, req, 1_000, 2_000);
    expect(preview.state).toBe("preview_only");
    expect(stateReads).toBe(1);

    // Getter on catalog.expiresAt returns future value on validation reads, then expired value on clone.
    let expiryReads = 0;
    const base = makeCatalog();
    const forgedExpiryCatalog = {
      source: base.source,
      catalogId: base.catalogId,
      offers: base.offers,
      get expiresAt() {
        expiryReads++;
        return expiryReads <= 2 ? 2_000 : 1;
      },
    };
    const catalog = readReleaseCatalog(forgedExpiryCatalog, SOURCE, 1_000);
    expect(catalog.expiresAt).toBe(2_000);
    expect(expiryReads).toBe(1);
  });

  it("refuses malformed catalog and non-cloneable inputs with contract error instead of TypeError or DataCloneError", () => {
    expect(() =>
      makeReleasePreviewRequest(
        null as unknown as ReleaseCatalog,
        "offer-1",
        ["know-1"],
        1_000,
      ),
    ).toThrow(/Release preview is unavailable/);

    expect(() =>
      makeReleasePreviewRequest(
        { expiresAt: 2_000 } as unknown as ReleaseCatalog,
        "offer-1",
        ["know-1"],
        1_000,
      ),
    ).toThrow(/Release preview is unavailable/);

    expect(() =>
      readReleaseCatalog({ fn: () => {} }, SOURCE, 1_000),
    ).toThrow(/Release preview is unavailable/);
  });

  it("rejects catalogs with duplicate offerIds in makeReleasePreviewRequest", () => {
    const dupCatalog = makeCatalog();
    dupCatalog.offers.push({
      ...structuredClone(dupCatalog.offers[0]!),
      recipient: {
        ...structuredClone(dupCatalog.offers[0]!.recipient),
        ownerId: "owner-other",
        projectId: "project-other",
      },
    });
    expect(() =>
      makeReleasePreviewRequest(
        dupCatalog as unknown as ReleaseCatalog,
        "offer-1",
        ["know-1"],
        1_000,
      ),
    ).toThrow(/Release preview is unavailable/);
  });
});
