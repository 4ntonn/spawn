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
export function baseBullV5PoolLayoutAuthority(): BaseBullPoolLayoutAuthority {
  return {
    verify(order, request) {
      const t=order.terms,credit=order.deferred_credit;
      const {request_id,...body}=request;
      if(t.chain!=="base"||t.chain_id!==8453||t.contract!==evidence.address||t.token!==bullHireChains.base.token||
        order.order_digest!==hash(t)||hash(body)!==request_id||request.order_id!==t.order_id||
        request.order_digest!==order.order_digest||request.schema!=="spawn.bull-base-credit-wallet-request.v1"||
        !credit||hash(credit)!==request.credit_digest||credit.receipt.contract!==t.contract||
        request.sender!==credit.receipt.recipient||request.destination!==request.sender||
        request.token!==t.token||request.amount_micro!==t.amount_micro||
        request.settlement_transaction_hash!==credit.receipt.transaction_hash||request.funding_transaction_hash!==order.funding_tx||
        request.agreement_id!==order.lock?.agreement_id||order.status!=="settlement_intent"||
        order.settlement_check!=="credit_unclaimed"||order.terminal)return null;
      return {contract:evidence.address,runtimeCodeHash:evidence.runtimeCodeHash,owedMappingRoot:evidence.owedRoot,
        layoutRef:BULL_BASE_V5_LAYOUT_REF,assetThenBeneficiary:true,onlyBeneficiaryCanDecrease:true,immutableCode:true};
    },
  };
}
