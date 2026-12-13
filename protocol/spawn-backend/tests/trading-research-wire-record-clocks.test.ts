import { describe, expect, it } from "vitest";
import {
  researchWireRecordSchema,
} from "../src/trading/trusted-research-contracts";

const record = () => ({
  id: "record-1", lineage: "lineage-1", revision: 1, parent_id: null,
  source_event_id: "event-1", source_id: "authored-source",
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
const clone = () =>
  JSON.parse(JSON.stringify(record())) as ReturnType<typeof record>;

describe("research wire record clocks", () => {
  it("keeps a causal wire record and an unknown-availability one", () => {
    expect(researchWireRecordSchema.safeParse(record()).success).toBe(true);
    const unknown = clone();
    unknown.clocks.historical_first_available_at_ms = null as never;
    unknown.clocks.available_at_ms = null as never;
    expect(researchWireRecordSchema.safeParse(unknown).success).toBe(true);
  });

  it("refuses lookahead clocks and broken revision parentage", () => {
    const early = clone();
    early.clocks.available_at_ms = 999;
    expect(researchWireRecordSchema.safeParse(early).success).toBe(false);
    const unproven = clone();
    unproven.clocks.historical_first_available_at_ms = null as never;
    expect(researchWireRecordSchema.safeParse(unproven).success).toBe(false);
    const asserted = clone();
    asserted.clocks.asserted_first_seen_at_ms = 999;
    expect(researchWireRecordSchema.safeParse(asserted).success).toBe(false);
    const expired = clone();
    expired.clocks.effective_from_ms = 9000;
    expect(researchWireRecordSchema.safeParse(expired).success).toBe(false);
    const orphan = clone();
    orphan.revision = 2;
    expect(researchWireRecordSchema.safeParse(orphan).success).toBe(false);
    const rooted = clone();
    rooted.parent_id = "record-0" as never;
    expect(researchWireRecordSchema.safeParse(rooted).success).toBe(false);
  });
});
