import {
  stockCandidateSchema,
  type StockCandidate,
} from "./contracts.js";

export const STOCK_TOKEN_2022_PROGRAM =
  "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

function candidate(
  mint: string,
  symbol: string,
  name: string,
): Readonly<StockCandidate> {
  const value = stockCandidateSchema.parse({
    identity: {
      chain: "solana:mainnet-beta",
      mint,
      issuer_id: "xstocks",
      instrument_id: symbol,
    },
    symbol,
    name,
    admission: "disabled",
    reason: "CURRENT_EVIDENCE_REQUIRED",
  });
  Object.freeze(value.identity);
  return Object.freeze(value);
}

/** Catalogue candidates only. These addresses confer no live admission, terms acceptance, or token ownership. */
export const SPYX_CANDIDATE = candidate(
  "XsoCS1TfEyfFhfvj8EtZ528L3CaKBDBRqRapnBbDF2W",
  "SPYx",
  "SPY xStock",
);
export const NVDAX_CANDIDATE = candidate(
  "Xsc9qvGR1efVDFGLrVsmkzv3qi45LTBjeUKSPmx9qEh",
  "NVDAx",
  "NVIDIA xStock",
);
export const XSTOCK_CANDIDATES = Object.freeze([
  SPYX_CANDIDATE,
  NVDAX_CANDIDATE,
]);
