import { hash } from "../common";
import type { BaseBullPoolLayoutAuthority } from "./bull-base-validity";
import { bullHireChains } from "./bull-hire";

const evidence = {
  "schema": "spawn.bull-base-v5-layout-evidence.v1",
  "chainId": 8453,
  "address": "0x6d2497add067d06490b6d9ed2a1f80710b4ec404",
  "matchId": "60386460",
  "verifiedAt": "2026-12-01T11:41:07Z",
  "compiler": "0.8.34+commit.80d5c536",
  "contract": "BullAgreement.sol:BullAgreement",
  "optimizerEnabled": false,
  "optimizerRuns": 200,
  "runtimeMatch": "match",
  "creationMatch": "match",
  "runtimeCodeHash": "0x61a5cef2dceca11326052efac781d7931596ca60ebb5b6cbd0bb8645a43ae212",
  "recompiledCodeHash": "0x0ec6d81b569bd78efcbfbce62b47c1b5286812428b4734bd8f1efab641d707ef",
  "runtimeBytes": 22902,
  "owedRoot": "0x7",
  "owedKeyOrder": [
    "asset",
    "beneficiary"
  ],
  "owedValueType": "uint256",
  "sourceAudit": {
    "onlyDebit": "private claim helper clears caller's credit",
    "creditWrite": "failed payout increments recipient's pool",
    "privilegedStorageMutation": "no delegatecall, callcode, selfdestruct or sstore in retrieved source",
    "sourceExtraction": "normalized web text; not a byte-exact Solidity build"
  }
} as const;
/** Fixed read-only profile of the public Sourcify match. The bytecode
 * observation and all first-credit history/nonce checks remain mandatory.
 * This is source/metadata evidence, not local recompilation or production
 * submission qualification. Do not substitute another deployment. */
export function baseBullV5LayoutEvidence() { return structuredClone(evidence); }
export const BULL_BASE_V5_LAYOUT_REF = hash(evidence);
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function snapshotPlain(value: unknown): unknown {
  if (
    value === null ||
    value === undefined ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (let i = 0; i < value.length; i += 1) {
      const desc = Object.getOwnPropertyDescriptor(value, i);
      if (!desc || !("value" in desc)) throw new Error("INVALID_ARRAY_ELEMENT");
      out.push(snapshotPlain(desc.value));
    }
    return out;
  }
  if (!isRecord(value)) throw new Error("INVALID_VALUE");
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc || desc.enumerable !== true || !("value" in desc)) {
      throw new Error("INVALID_DESCRIPTOR");
    }
    out[key] = snapshotPlain(desc.value);
  }
  return out;
}

export function baseBullV5PoolLayoutAuthority(): BaseBullPoolLayoutAuthority {
  return {
    verify(order, request) {
      try {
        const snapOrder = snapshotPlain(order);
        const snapRequest = snapshotPlain(request);
        if (!isRecord(snapOrder) || !isRecord(snapRequest)) return null;
        const t = snapOrder.terms;
        const credit = snapOrder.deferred_credit;
        if (!isRecord(t) || !isRecord(credit) || !isRecord(credit.receipt)) return null;
        const lock = isRecord(snapOrder.lock) ? snapOrder.lock : null;
        const { request_id, ...body } = snapRequest;
        if (
          t.chain !== "base" ||
          t.chain_id !== 8453 ||
          t.contract !== evidence.address ||
          t.token !== bullHireChains.base.token ||
          snapOrder.order_digest !== hash(t) ||
          hash(body) !== request_id ||
          body.order_id !== t.order_id ||
          body.order_digest !== snapOrder.order_digest ||
          body.schema !== "spawn.bull-base-credit-wallet-request.v1" ||
          hash(credit) !== body.credit_digest ||
          credit.receipt.contract !== t.contract ||
          body.sender !== credit.receipt.recipient ||
          body.destination !== body.sender ||
          body.token !== t.token ||
          body.amount_micro !== t.amount_micro ||
          body.settlement_transaction_hash !== credit.receipt.transaction_hash ||
          body.funding_transaction_hash !== snapOrder.funding_tx ||
          body.agreement_id !== lock?.agreement_id ||
          snapOrder.status !== "settlement_intent" ||
          snapOrder.settlement_check !== "credit_unclaimed" ||
          Boolean(snapOrder.terminal)
        ) {
          return null;
        }
        return {
          contract: evidence.address,
          runtimeCodeHash: evidence.runtimeCodeHash,
          owedMappingRoot: evidence.owedRoot,
          layoutRef: BULL_BASE_V5_LAYOUT_REF,
          assetThenBeneficiary: true,
          onlyBeneficiaryCanDecrease: true,
          immutableCode: true,
        };
      } catch {
        return null;
      }
    },
  };
}
