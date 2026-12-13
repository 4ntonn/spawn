import { describe, expect, it } from "vitest";
import {
  researchCorpusPartSchema,
} from "../src/trading/trusted-research-contracts";

const record = (id: string, lineage: string, revision: number,
  parent_id: string | null) => ({
  id, lineage, revision, parent_id,
  source_event_id: id, source_id: "authored-source",
  clocks: {
    event_at_ms: 1000, asserted_first_seen_at_ms: 1000,
    historical_first_available_at_ms: 1000, available_at_ms: 1000,
    effective_from_ms: 1000, expires_at_ms: 9000,
  },
  payload: {
    kind: "semantic" as const, asset_id: "ordinary-base", direction: 1 as const,
    cluster_id: "cluster-1", origin_id: "origin-1",
    independence_group: "independent-1", text: "Authored fixture text.",
  },
});
const part = () => ({
  version: "spawn.research-fixture-corpus.v1" as const,
  fixture_id: "paired-revision-v1" as const,
  corpus_id: "authored-paired-corpus-v1" as const,
  partition: "train" as const,
  records: [
    record("record-1", "lineage-1", 1, null),
    record("record-2", "lineage-1", 2, "record-1"),
    record("record-3", "lineage-2", 1, null),
  ],
});
const clone = () =>
  JSON.parse(JSON.stringify(part())) as ReturnType<typeof part>;

describe("research corpus revision chains", () => {
  it("keeps one chain per lineage with parents in the part", () => {
    expect(researchCorpusPartSchema.safeParse(part()).success).toBe(true);
  });

  it("refuses repeated ids, repeated revisions, and broken parents", () => {
    const duplicated = clone();
    duplicated.records.push(record("record-1", "lineage-3", 1, null));
    expect(researchCorpusPartSchema.safeParse(duplicated).success).toBe(false);
    const repeated = clone();
    repeated.records.push(record("record-4", "lineage-1", 2, "record-1"));
    expect(researchCorpusPartSchema.safeParse(repeated).success).toBe(false);
    const missing = clone();
    missing.records[1].parent_id = "record-absent";
    expect(researchCorpusPartSchema.safeParse(missing).success).toBe(false);
    const foreign = clone();
    foreign.records[1].parent_id = "record-3";
    expect(researchCorpusPartSchema.safeParse(foreign).success).toBe(false);
    const skipped = clone();
    skipped.records[1].revision = 3;
    expect(researchCorpusPartSchema.safeParse(skipped).success).toBe(false);
    // A null parent is only the first revision: a lone later revision,
    // or a later revision beside its root, still has no chain link.
    const loneLater = clone();
    loneLater.records = [record("record-2", "lineage-1", 2, null)];
    expect(researchCorpusPartSchema.safeParse(loneLater).success).toBe(false);
    const unlinkedLater = clone();
    unlinkedLater.records[1].parent_id = null;
    expect(researchCorpusPartSchema.safeParse(unlinkedLater).success).toBe(false);
  });
});
