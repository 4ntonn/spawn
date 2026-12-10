import { describe, expect, it } from "vitest";
import { resolveResearchRecords } from "../src/trading/research-resolution";
import {
  RESEARCH_FIXTURE_QUALIFICATION,
  researchDatasetSchema,
  trustedResearchRecordSchema,
  type ResearchCorpusPart,
  type ResearchPartition,
  type TrustedResearchRecord,
} from "../src/trading/trusted-research-contracts";
import {
  TRUSTED_RESEARCH_FIXTURE_SCOPE,
  TRUSTED_RESEARCH_FIXTURE_TIME,
  trustedResearchFixtureCorpus,
} from "../src/trading/trusted-research-fixtures";

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));

function pureFixture(change?: (part: ResearchCorpusPart) => void): {
  dataset: ReturnType<typeof researchDatasetSchema.parse>;
  records: Map<ResearchPartition, TrustedResearchRecord[]>;
} {
  const corpus = trustedResearchFixtureCorpus(TRUSTED_RESEARCH_FIXTURE_SCOPE.owner_id).map((part) => {
    const copy = clone(part);
    change?.(copy);
    return copy;
  });
  const dataset = researchDatasetSchema.parse({
    scope: TRUSTED_RESEARCH_FIXTURE_SCOPE,
    qualification: RESEARCH_FIXTURE_QUALIFICATION,
    assets: corpus[0].records
      .filter((record) => record.payload.kind === "identity")
      .map((record) => {
        if (record.payload.kind !== "identity") throw new Error("expected identity");
        return {
          asset_id: record.payload.asset_id,
          classification: record.payload.classification,
          issuer_id: record.payload.issuer_id,
          instrument_id: record.payload.instrument_id,
          terms_version: record.payload.terms_version,
          market: record.payload.market,
        };
      }),
    intervals: corpus.map((part) => ({
      start_ms: Math.min(...part.records.map((record) => record.event_at_ms)),
      end_ms: Math.max(...part.records.map((record) => record.expires_at_ms)),
    })),
    partitions: corpus.map((part) => ({
      partition: part.partition,
      records: part.records.length,
      record_hashes: part.records.map((record) => record.record_hash),
    })),
  });
  const records = new Map<ResearchPartition, TrustedResearchRecord[]>(
    corpus.map((part) => [part.partition, part.records.map((record) => trustedResearchRecordSchema.parse(record))]),
  );
  return { dataset, records };
}

describe("research resolution for ordinary assets", () => {
  it("refuses an ordinary asset issuer record carrying terms", () => {
    const { dataset, records } = pureFixture((part) => {
      for (const record of part.records) {
        if (record.payload.kind === "issuer" && record.payload.asset_id === "ordinary-base") {
          record.payload.terms_version = "rogue-terms-v1";
        }
      }
    });
    const trainRecords = records.get("train");
    if (!trainRecords) throw new Error("expected train records");
    const result = resolveResearchRecords(dataset, trainRecords, TRUSTED_RESEARCH_FIXTURE_TIME + 30000);
    expect(result.status).toBe("refused");
    expect(result.reason).toBe("RESEARCH_ISSUER_UNAVAILABLE");
  });

  it("resolves the clean fixture", () => {
    const { dataset, records } = pureFixture();
    const trainRecords = records.get("train");
    if (!trainRecords) throw new Error("expected train records");
    const result = resolveResearchRecords(dataset, trainRecords, TRUSTED_RESEARCH_FIXTURE_TIME + 30000);
    expect(result.status).toBe("resolved");
    expect(result.reason).toBeNull();
  });
});
