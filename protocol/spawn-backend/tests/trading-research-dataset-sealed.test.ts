import { describe, expect, it } from "vitest";
import {
  RESEARCH_FIXTURE_QUALIFICATION, researchDatasetSchema,
} from "../src/trading/trusted-research-contracts";

const hash = "sha256:" + "a".repeat(64);
const asset = (asset_id: string) => ({
  asset_id, chain: "fixture-chain", genesis: "fixture-genesis",
  mint: `mint-${asset_id}`, account_owner: "fixture-owner",
  token_program: "fixture-program", decimals: 6,
  classification: "ordinary" as const,
  issuer_id: null, instrument_id: null, terms_version: null,
});
const partition = (name: "train" | "calibration" | "final") => ({
  partition: name, plan_id: `plan-${name}`, original_id: `original-${name}`,
  raw_hash: hash, record_hashes: [hash],
});
const dataset = () => ({
  version: "spawn.trusted-research-dataset.v1" as const,
  id: "dataset-1",
  scope: { owner_id: "owner", project_id: "project", room_id: "room" },
  qualification: RESEARCH_FIXTURE_QUALIFICATION,
  allocation_id: hash, producer_policy_hash: hash,
  corpus_id: "authored-paired-corpus-v1" as const, grant_hash: hash,
  state: "sealed" as const, reason: null, seal_at_ms: 4000,
  manifest_hash: hash,
  partitions: [partition("train"), partition("calibration"),
    partition("final")],
  assets: [asset("base"), asset("quote")],
  intervals: [
    { start_ms: 0, end_ms: 1000 },
    { start_ms: 1000, end_ms: 2000 },
    { start_ms: 2000, end_ms: 3000 },
  ],
  source_event_ids: ["event-1", "event-2"],
  untouched_scope: "native_sql_owner_only" as const,
  live_execution_available: false as const,
});
const clone = () =>
  JSON.parse(JSON.stringify(dataset())) as ReturnType<typeof dataset>;

describe("research dataset sealing", () => {
  it("keeps a sealed dataset and a still-collecting one", () => {
    expect(researchDatasetSchema.safeParse(dataset()).success).toBe(true);
    const collecting = clone();
    collecting.state = "collecting" as never;
    collecting.seal_at_ms = null as never;
    collecting.manifest_hash = null as never;
    expect(researchDatasetSchema.safeParse(collecting).success).toBe(true);
  });

  it("refuses a sealed claim without its seal, overlapping intervals, or a repeated source event", () => {
    const unsealed = clone();
    unsealed.seal_at_ms = null as never;
    expect(researchDatasetSchema.safeParse(unsealed).success).toBe(false);
    const unmanifested = clone();
    unmanifested.manifest_hash = null as never;
    expect(researchDatasetSchema.safeParse(unmanifested).success).toBe(false);
    const overlapping = clone();
    overlapping.intervals[1].start_ms = 999;
    expect(researchDatasetSchema.safeParse(overlapping).success).toBe(false);
    const repeated = clone();
    repeated.source_event_ids = ["event-1", "event-1"];
    expect(researchDatasetSchema.safeParse(repeated).success).toBe(false);
  });
});
