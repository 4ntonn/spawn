import { z } from "zod";
import { assert, hash } from "../common";
import {
  RESEARCH_FIXTURE_QUALIFICATION, researchClock, researchDatasetSchema, trustedResearchRecordSchema,
  type ResearchDataset, type TrustedResearchRecord,
} from "./trusted-research-contracts";

const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value));
function parse<T>(schema: z.ZodType<T>, value: unknown, corruption = false): T {
  const parsed = schema.safeParse(value);
  assert(parsed.success, corruption ? "RESEARCH_RECORD_CORRUPT" : "RESEARCH_INVALID_INPUT", corruption ? 500 : 422);
  return parsed.data;
}
export type ResearchResolution = {
  status: "resolved" | "refused"; reason: string | null; qualification: typeof RESEARCH_FIXTURE_QUALIFICATION;
  at_ms: number; dataset_hash: string; input_hash: string; records: TrustedResearchRecord[];
  legs: { asset_id: string; asset: ResearchDataset["assets"][number];
    multiplier: { numerator: string; denominator: string } | null; constituent_hashes: string[] }[];
  historical_authentication: "unqualified_fixture"; live_execution_available: false;
};

/** Pure fixture resolver. Parsing and arithmetic do not authenticate an external producer. */
export function resolveResearchRecords(dataset: ResearchDataset, records: readonly TrustedResearchRecord[], atMs: number,
  mode: "historical_fixture" | "contemporaneous" = "historical_fixture"): ResearchResolution {
    parse(researchClock, atMs);
    parse(researchDatasetSchema, dataset);
    const { manifest_hash: retainedManifest, ...datasetBody } = dataset;
    assert(retainedManifest === hash(datasetBody), "RESEARCH_MANIFEST_MISMATCH", 422);
    assert(dataset.state === "sealed" && dataset.seal_at_ms !== null && dataset.manifest_hash !== null,
      "RESEARCH_DATASET_UNAVAILABLE", 409);
    const part = dataset.partitions.find(p => p.partition === records[0]?.partition);
    assert(part && hash(part.record_hashes) === hash(records.map(r => r.record_hash)), "RESEARCH_MANIFEST_MISMATCH", 422);
    const lineage = new Map<string, TrustedResearchRecord>();
    for (const record of records) {
      parse(trustedResearchRecordSchema, record);
      const { record_hash, ...body } = record;
      const prior = lineage.get(record.lineage);
      assert(record.dataset_id === dataset.id && hash(record.scope) === hash(dataset.scope) &&
        record.partition === part.partition && record_hash === hash(body) && record.payload_hash === hash(record.payload) &&
        record.revision === (prior?.revision ?? 0) + 1 && record.previous_hash === (prior?.record_hash ?? null) &&
        record.clocks.recorded_at_ms <= dataset.seal_at_ms && record.clocks.locally_usable_at_ms <= dataset.seal_at_ms,
        "RESEARCH_RECORD_SCOPE_MISMATCH", 422);
      lineage.set(record.lineage, record);
    }
    assert(mode === "historical_fixture" || mode === "contemporaneous", "RESEARCH_INVALID_INPUT", 422);
    const partition = records[0]?.partition;
    assert(partition, "RESEARCH_PARTITION_UNAVAILABLE", 409);
    const interval = dataset.intervals[["train", "calibration", "final"].indexOf(partition)];
    assert(interval && atMs >= interval.start_ms && atMs < interval.end_ms, "RESEARCH_CUT_OUTSIDE_PARTITION", 422);
    const selected = new Map<string, TrustedResearchRecord>();
    // An unavailable revision only refuses the cut while it is the latest word
    // on its lineage: a later revision that is selected at the cut supersedes
    // it, so its unknown first availability (or late local usability) no
    // longer taints evidence the selected revision proves on its own. A
    // still-later unavailable revision re-arms the refusal, because the
    // selected revision may no longer have been the latest known one.
    const pendingReasons = new Map<string, string>();
    for (const record of records) {
      const c = record.clocks;
      if (c.event_at_ms > atMs || record.payload.kind === "execution") continue;
      // A revision that is not yet effective at the cut cannot be the
      // applicable evidence there, whatever its first availability was:
      // its unknown availability must not refuse a cut the earlier
      // effective revision already proves, just as a future-effective
      // revision with known availability is skipped below.
      if (c.effective_from_ms > atMs) continue;
      if (c.historical_first_available_at_ms === null || c.available_at_ms === null) { pendingReasons.set(record.lineage, "RESEARCH_FIRST_AVAILABILITY_UNKNOWN"); continue; }
      if (c.available_at_ms > atMs || c.historical_first_available_at_ms > atMs) continue;
      if (mode === "contemporaneous" && c.locally_usable_at_ms > atMs) { pendingReasons.set(record.lineage, "RESEARCH_NOT_LOCALLY_AVAILABLE"); continue; }
      selected.set(record.lineage, record);
      pendingReasons.delete(record.lineage);
    }
    let reason: string | null = pendingReasons.values().next().value ?? null;
    const values = [...selected.values()].filter(record => {
      if (record.clocks.expires_at_ms <= atMs) { reason = "RESEARCH_EVIDENCE_EXPIRED"; return false; }
      if (record.payload.kind === "gap" && record.payload.interval.start_ms <= atMs && atMs < record.payload.interval.end_ms)
        reason = "RESEARCH_REQUIRED_GAP";
      return true;
    });
    const legs: ResearchResolution["legs"] = [];
    for (const asset of dataset.assets) {
      const required = values.filter(r => r.payload.kind === "identity" ? r.payload.asset.asset_id === asset.asset_id :
        "asset_id" in r.payload && r.payload.asset_id === asset.asset_id);
      const one = (kind: string, market?: string) => required.filter(r => r.payload.kind === kind &&
        (market === undefined || (r.payload.kind === "session" && r.payload.market === market)));
      for (const kind of ["identity", "controls", "issuer", "venue", "eligibility", "multiplier"])
        if (one(kind).length !== 1) reason = "RESEARCH_ASSET_EVIDENCE_UNAVAILABLE";
      for (const market of ["issuer_primary", "secondary", "underlying"])
        if (one("session", market).length !== 1) reason = "RESEARCH_ASSET_SESSION_UNAVAILABLE";
      for (const r of required) {
        const p = r.payload;
        if (p.kind === "identity" && hash(p.asset) !== hash(asset)) reason = "RESEARCH_ASSET_IDENTITY_MISMATCH";
        if (p.kind === "controls" && (!p.supported || p.transfer_paused)) reason = "RESEARCH_ASSET_CONTROLS_UNAVAILABLE";
        if (p.kind === "eligibility" && (p.decision !== "allowed" || p.principal_id !== dataset.scope.owner_id)) reason = "RESEARCH_ASSET_INELIGIBLE";
        if (p.kind === "multiplier" && BigInt(p.ratio.numerator) <= 0n) reason = "RESEARCH_MULTIPLIER_UNAVAILABLE";
        if (p.kind === "issuer" && (!p.active || (asset.classification === "ordinary" ?
          p.applicability !== "ordinary_inapplicable" || p.issuer_id !== null || p.instrument_id !== null || p.terms_version !== null :
          p.applicability !== "applicable" || p.issuer_id !== asset.issuer_id || p.instrument_id !== asset.instrument_id || p.terms_version !== asset.terms_version)))
          reason = "RESEARCH_ISSUER_UNAVAILABLE";
        if (p.kind === "session" && (asset.classification === "ordinary" && p.market !== "secondary" ?
          p.state !== "ordinary_inapplicable" : p.state !== "open")) reason = "RESEARCH_ASSET_SESSION_UNAVAILABLE";
      }
      const multiplier = one("multiplier")[0]?.payload;
      legs.push({ asset_id: asset.asset_id, asset, multiplier: multiplier?.kind === "multiplier" ? multiplier.ratio : null, constituent_hashes: required.filter(r =>
        ["identity", "controls", "issuer", "venue", "eligibility", "multiplier", "session"].includes(r.payload.kind)).map(r => r.record_hash) });
    }
    return { status: reason ? "refused" : "resolved", reason, qualification: copy(RESEARCH_FIXTURE_QUALIFICATION),
      at_ms: atMs, dataset_hash: dataset.manifest_hash!, input_hash: hash(values.map(r => r.record_hash)),
      records: values, legs, historical_authentication: "unqualified_fixture", live_execution_available: false };
}
