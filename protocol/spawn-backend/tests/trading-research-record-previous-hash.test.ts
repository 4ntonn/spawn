import { describe, expect, it } from "vitest";
import {
  RESEARCH_FIXTURE_QUALIFICATION, trustedResearchRecordSchema,
} from "../src/trading/trusted-research-contracts";

const HASH = `sha256:${"a".repeat(64)}`;
const record = (overrides: Record<string, unknown> = {}) => ({
  version: "spawn.trusted-research-record.v1" as const,
  scope: { owner_id: "owner", project_id: "project", room_id: "room" },
  dataset_id: "dataset-1", partition: "final" as const,
  qualification: RESEARCH_FIXTURE_QUALIFICATION,
  original: { store_id: "store-1", original_id: "original-1",
    original_hash: HASH, raw_byte_hash: HASH, raw_byte_count: 128,
    capture_fact_hash: HASH },
  source: { provider_id: "authored_observation_fixture" as const,
    account_ref: "fixture_account" as const,
    account_authentication: "unqualified_fixture" as const,
    destination_profile_id: "fixture_local_observation_v1" as const,
    operation_id: "read_authored_observation_v1" as const,
    producer_policy_hash: HASH, request_hash: HASH, receipt_id: null,
    rights_hash: HASH, rights_version: 1, source_universe: ["asset-1"],
    source_universe_hash: HASH, gaps: [], exclusions: [] },
  normalizer_version: "trusted_fixture_normalizer_v1" as const,
  dataset_version: "trusted_fixture_dataset_v1" as const,
  id: "record-1", lineage: "lineage-1", revision: 1, previous_hash: null,
  source_event_id: "event-1", source_id: "source-1",
  clocks: { event_at_ms: 1000, asserted_first_seen_at_ms: 1100,
    historical_first_available_at_ms: 1200, available_at_ms: 1300,
    received_at_ms: 1400, recorded_at_ms: 1500, locally_usable_at_ms: 1600,
    effective_from_ms: 1000, expires_at_ms: 9000 },
  payload: { kind: "venue" as const, asset_id: "asset-1", venue_id: "venue-1" },
  payload_hash: HASH, record_hash: HASH,
  ...overrides,
});

describe("trusted research record revision chain", () => {
  it("keeps a first revision and a linked later revision", () => {
    expect(trustedResearchRecordSchema.safeParse(record()).success).toBe(true);
    expect(trustedResearchRecordSchema.safeParse(record({
      revision: 2, previous_hash: HASH,
    })).success).toBe(true);
  });

  it("refuses a first revision naming a predecessor", () => {
    expect(trustedResearchRecordSchema.safeParse(record({
      previous_hash: HASH,
    })).success).toBe(false);
  });

  it("refuses a later revision with no predecessor hash", () => {
    expect(trustedResearchRecordSchema.safeParse(record({
      revision: 2,
    })).success).toBe(false);
  });
});
