import { assert, hash } from "../common";
import {
  researchCorpusPartSchema, type ResearchCorpusPart, type ResearchPartition, type ResearchPayload,
} from "./trusted-research-contracts";

export const TRUSTED_RESEARCH_FIXTURE_ID = "paired-revision-v1" as const;
export const TRUSTED_RESEARCH_FIXTURE_TIME = 1_799_000_000_000;
export const TRUSTED_RESEARCH_PRODUCER_HASH = hash({
  version: "spawn.closed-research-producer.v1", fixture: TRUSTED_RESEARCH_FIXTURE_ID,
  authorship: "synthetic_fixture", authentication: "unqualified", normalizer: "trusted_fixture_normalizer_v1",
});
const partitions = ["train", "calibration", "final"] as const;
const assets = [
  { asset_id: "ordinary-base", chain: "fixture-chain", genesis: "fixture-genesis", mint: "fixture-base-mint",
    account_owner: "fixture-spl", token_program: "fixture-spl", decimals: 6, classification: "ordinary" as const,
    issuer_id: null, instrument_id: null, terms_version: null },
  { asset_id: "stock-quote", chain: "fixture-chain", genesis: "fixture-genesis", mint: "fixture-quote-mint",
    account_owner: "fixture-token2022", token_program: "fixture-token2022", decimals: 6,
    classification: "stock_backed" as const, issuer_id: "fixture-issuer", instrument_id: "fixture-stock", terms_version: "fixture-terms-v1" },
] as const;
export function trustedResearchFixtureCorpus(principalId: string): ResearchCorpusPart[] {
  return partitions.map((partition, partIndex) => {
    const start = TRUSTED_RESEARCH_FIXTURE_TIME + partIndex * 100_000;
    const records: ResearchCorpusPart["records"] = [];
    const add = (name: string, payload: ResearchPayload, event = start, available: number | null = event,
      lineage = `${partition}-${name}`, revision = 1, parent: string | null = null) => {
      records.push({ id: `${partition}-${name}`, lineage, revision, parent_id: parent,
        source_event_id: `${partition}-${name}`, source_id: "authored-source",
        clocks: { event_at_ms: event, asserted_first_seen_at_ms: event,
          historical_first_available_at_ms: available, available_at_ms: available,
          effective_from_ms: event, expires_at_ms: start + 90_000 }, payload });
    };
    for (const asset of assets) {
      const id = asset.asset_id, ordinary = asset.classification === "ordinary";
      add(`${id}-identity`, { kind: "identity", asset });
      add(`${id}-controls`, { kind: "controls", asset_id: id, profile: "fixture-reviewed-profile",
        mint_authority: null, freeze_authority: null, transfer_paused: false,
        extensions: ordinary ? [] : ["scaled-ui-amount"], supported: true });
      add(`${id}-issuer`, { kind: "issuer", asset_id: id,
        applicability: ordinary ? "ordinary_inapplicable" : "applicable", issuer_id: asset.issuer_id,
        instrument_id: asset.instrument_id, terms_version: asset.terms_version,
        active: true, backing_transfers_to_pair: false });
      add(`${id}-venue`, { kind: "venue", asset_id: id, venue_id: "fixture-venue" });
      add(`${id}-eligibility`, { kind: "eligibility", asset_id: id, principal_id: principalId,
        action: "secondary_trading", decision: "allowed" });
      for (const market of ["issuer_primary", "secondary", "underlying"] as const)
        add(`${id}-${market}`, { kind: "session", asset_id: id, market,
          state: ordinary && market !== "secondary" ? "ordinary_inapplicable" : "open" });
      add(`${id}-multiplier`, { kind: "multiplier", asset_id: id, ratio: { numerator: "1", denominator: "1" } });
      for (let i = 0; i < 4; i++)
        add(`${id}-mark-${i}`, { kind: "mark", asset_id: id, price: { numerator: ordinary ? String(100 + i) : "100", denominator: "1" },
          currency: "fixture-usd", price_basis: "currency_per_scaled_unit" }, start + i * 10_000, start + i * 10_000,
          `${partition}-${id}-marks`, i + 1, i ? `${partition}-${id}-mark-${i - 1}` : null);
    }
    for (let i = 0; i < 4; i++) {
      const at = start + i * 10_000;
      add(`flow-${i}`, { kind: "flow", asset_id: assets[0].asset_id, flow_bps: 3000, liquidity_bps: 8000 }, at, at,
        `${partition}-flow-series`, i + 1, i ? `${partition}-flow-${i - 1}` : null);
      add(`semantic-${i}`, { kind: "semantic", asset_id: assets[0].asset_id, direction: 1,
        cluster_id: `${partition}-cluster-${i}`, origin_id: `${partition}-origin-${i}`,
        independence_group: `${partition}-independent-${i}`, text: "Authored mechanics fixture; no economic evidence." }, at);
      add(`execution-${i}`, { kind: "execution", decision_at_ms: at, fill_at_ms: at + 2000,
        price_basis: "currency_per_scaled_unit", currency: "fixture-usd",
        base_price: { numerator: String(100 + i), denominator: "1" }, quote_price: { numerator: "100", denominator: "1" },
        maximum_base_raw: "100000000", trading_fee_bps: 30, native_fee_raw: "5000",
        native_asset_id: "fixture-native", native_decimals: 9, native_price_basis: "currency_per_raw_unit",
        native_price: { numerator: "1", denominator: "10000000" },
        spread_bps: 10, impact_bps: 5, execution_available: true,
        costs: (["data", "model", "operating", "failed_attempt"] as const).map(kind => ({ kind,
          asset_id: "stock-quote", amount_raw: "0", price_per_raw_unit: { numerator: "1", denominator: "10000" }, currency: "fixture-usd" })),
      }, at + 2000);
    }
    add("semantic-correction", { kind: "semantic", asset_id: assets[0].asset_id, direction: -1,
      cluster_id: `${partition}-cluster-0`, origin_id: `${partition}-origin-0`, independence_group: `${partition}-independent-0`,
      text: "Later authored correction." }, start, start + 35_000, `${partition}-semantic-0`, 2, `${partition}-semantic-0`);
    add("unknown-availability", { kind: "semantic", asset_id: assets[0].asset_id, direction: 0,
      cluster_id: `${partition}-unknown`, origin_id: `${partition}-unknown`, independence_group: `${partition}-unknown`,
      text: "Unknown first availability must refuse causal use." }, start + 40_000, null);
    return researchCorpusPartSchema.parse({ version: "spawn.research-fixture-corpus.v1",
      fixture_id: TRUSTED_RESEARCH_FIXTURE_ID, corpus_id: "authored-paired-corpus-v1", partition, records });
  });
}
