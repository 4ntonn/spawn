import { AbiCoder, Interface, keccak256, Signature, TypedDataEncoder, verifyTypedData } from "ethers";
import { Transaction } from "ethers/transaction";
import { z } from "zod";
import { assert, DomainError, hash, type SqlLike } from "../common";
import { baseBullQuantity, observeBaseBullExclusiveCreditHistory, type BullBaseRpc } from "./bull-base-funding";
import type { BullOrder } from "./bull-funded-order";
import type { BullBuyerWalletRequest } from "./bull-base-buyer-wallet";
import type { BullBaseAttestationRequest } from "./bull-base-attestation";
import type { BullBaseSettlementRequest } from "./bull-base-settlement-signed";
import type { BullBaseCreditRequest } from "./bull-base-credit-wallet";

/** Base v1.5.0 upstream txpool validity_signing.rs / validity_authorization.rs. */
export const BASE_VALIDITY_REFERENCE = "e0fe7fa0bef1dbeb27d1ccf05df0f8f9fa545832";
const UINT256_MAX = (1n << 256n) - 1n;
const ZERO = "0x" + "0".repeat(40);
const U64_MAX = (1n << 64n) - 1n;
const LOW_S_MAX = BigInt("0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0");
const hex = (v: bigint | number) => "0x" + v.toString(16);
const address = z.string().regex(/^0x[0-9a-f]{40}$/);
const bytes32 = z.string().regex(/^0x[0-9a-f]{64}$/);
const ref = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const uint = z.string().regex(/^(0|[1-9]\d{0,77})$/).transform(v=>BigInt(v)).refine(n=>n<=UINT256_MAX);
const quantity = z.string().regex(/^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/);
const op = z.enum(["<","<=","=","!=",">",">="]);
const field = z.object({op,value:quantity}).strict();
const account = field.extend({address}).strict();
const storage = account.extend({slot:quantity,mask:quantity.optional()}).strict();
const predicate = z.discriminatedUnion("type",[
  z.object({type:z.literal("balance"),params:account}).strict(),
  z.object({type:z.literal("nonce"),params:account}).strict(),
  z.object({type:z.literal("storage"),params:storage}).strict(),
  z.object({type:z.literal("block_number"),params:field}).strict(),
  z.object({type:z.literal("flashblock_index"),params:field}).strict(),
]);
export type BaseValidityPredicate = z.infer<typeof predicate>;
const kinds = {balance:0,storage:1,block_number:2,flashblock_index:3,nonce:4} as const;
const operators = {"<":0,"<=":1,"=":2,"!=":3,">":4,">=":5} as const;
const predicateFields = [
  {name:"kind",type:"uint8"},{name:"operator",type:"uint8"},{name:"account",type:"address"},
  {name:"slot",type:"uint256"},{name:"mask",type:"uint256"},{name:"value",type:"uint256"},
];
const types = {
  ValidityPredicate:predicateFields,
  ValidityAuthorization:[{name:"transactionHash",type:"bytes32"},{name:"validity",type:"ValidityPredicate[]"}],
};
const encoder = TypedDataEncoder.from({ValidityPredicate:predicateFields});
function check(ok: unknown, code = "BULL_BASE_VALIDITY_MISMATCH"): asserts ok { assert(ok,code,409); }
function parseCheck<T>(schema: z.ZodType<T>, value: unknown, code = "BULL_BASE_VALIDITY_MISMATCH"): T {
  const parsed = schema.safeParse(value);
  check(parsed.success, code);
  return parsed.data;
}
function verifyLayout(
  layoutAuthority: BaseBullPoolLayoutAuthority,
  order: BullOrder,
  request: BullBaseCreditRequest,
): BaseBullPoolLayoutProof | null {
  try {
    return layoutAuthority.verify(Object.freeze({...order}), Object.freeze({...request}));
  } catch (error) {
    if (error instanceof DomainError) throw error;
    throw new DomainError("BULL_BASE_POOL_LAYOUT_REQUIRED", 409);
  }
}

/** Canonical EIP-712 values are JSON safe; never export the signed raw tx. */
export function baseValidityTypedData(transactionHash:string, predicates: readonly BaseValidityPredicate[]) {
  parseCheck(bytes32,transactionHash);
  check(Array.isArray(predicates)&&predicates.length>=1&&predicates.length<=64);
  const validity = predicates.map(p=>{
    const item=parseCheck(predicate,p), params=item.params;
    const value=BigInt(params.value);
    const slot=item.type==="storage" ? BigInt(item.params.slot):0n;
    const mask=item.type==="storage" ? BigInt(item.params.mask??hex(UINT256_MAX)):0n;
    if(item.type==="storage") check((value & (UINT256_MAX ^ mask))===0n);
    if(item.type==="block_number"||item.type==="nonce"||item.type==="flashblock_index") check(value<=U64_MAX);
    return {kind:kinds[item.type],operator:operators[params.op],account:"address" in params?params.address:ZERO,
      slot:hex(slot),mask:hex(mask),value:hex(value)};
  }).map(value=>({value,hash:encoder.hashStruct("ValidityPredicate",value)}))
    .sort((a,b)=>a.hash<b.hash?-1:a.hash>b.hash?1:0).map(item=>item.value);
  return {domain:{name:"Base Transaction Validity",version:"1",chainId:8453},types,
    value:{transactionHash,validity}};
}

export function baseValidityDigest(transactionHash:string, predicates: readonly BaseValidityPredicate[]) {
  const data=baseValidityTypedData(transactionHash,predicates);
  return TypedDataEncoder.hash(data.domain,data.types,data.value);
}
export function verifyBaseValidityAuthorization(transactionHash:string,sender:string,predicates: readonly BaseValidityPredicate[],signature:string) {
  try {
    address.parse(sender);
    check(/^0x[0-9a-fA-F]{130}$/.test(signature));
    const sig=Signature.from(signature);
    check(BigInt(sig.s)>0n&&BigInt(sig.s)<=LOW_S_MAX&&BigInt(sig.r)>0n);
    const data=baseValidityTypedData(transactionHash,predicates);
    check(verifyTypedData(data.domain,data.types,data.value,sig).toLowerCase()===sender);
    return {r:hex(BigInt(sig.r)),s:hex(BigInt(sig.s)),yParity:hex(sig.yParity)};
  } catch { throw new DomainError("BULL_BASE_VALIDITY_SIGNATURE_REQUIRED",409); }
}

type Request = BullBuyerWalletRequest | BullBaseAttestationRequest | BullBaseSettlementRequest | BullBaseCreditRequest;
export type OriginalSignedBaseRequest = {request:Request;transaction_hash:string|null};
/** A trusted, independently checked storage-layout proof. This is not a caller
 * claim. Until verified deployed code proves that only this undelegated
 * beneficiary can decrement its pool, a same-value refill is ambiguous. */
export type BaseBullPoolLayoutProof = {
  contract:string; runtimeCodeHash:string; owedMappingRoot:string; layoutRef:string;
  assetThenBeneficiary:true; onlyBeneficiaryCanDecrease:true; immutableCode:true;
};
export interface BaseBullPoolLayoutAuthority {
  verify(order:Readonly<BullOrder>,request:Readonly<BullBaseCreditRequest>): BaseBullPoolLayoutProof|null;
}
export type BaseBullPoolGuardObservation = {
  request_id:string;credit_digest:string;beneficiary:string;asset:string;amount_micro:string;
  contract:string;storage_slot:string;runtime_code_hash:string;layout_ref:string;
  finalized_block_hash:string;finalized_block_number:number;beneficiary_nonce:number;
};
const poolSchema=z.object({
  request_id:ref,credit_digest:ref,beneficiary:address,asset:address,
  amount_micro:z.string().regex(/^[1-9]\d{0,77}$/),contract:address,storage_slot:bytes32,
  runtime_code_hash:bytes32,layout_ref:ref,finalized_block_hash:bytes32,
  finalized_block_number:z.number().int().nonnegative().safe(),beneficiary_nonce:z.number().int().nonnegative().safe(),
}).strict();
const owedAbi=new Interface(["function owed(address,address) view returns (uint256)"]);
const coder=AbiCoder.defaultAbiCoder();
export function baseBullOwedSlot(asset:string,beneficiary:string,mappingRoot:string) {
  parseCheck(address,asset);parseCheck(address,beneficiary);
  const root=parseCheck(baseBullQuantity,mappingRoot);
  return keccak256(coder.encode(["address","bytes32"],[beneficiary,
    keccak256(coder.encode(["address","uint256"],[asset,root]))]));
}

/** Reuse the accepted first-credit history verifier, then independently check
 * code, getter, raw storage and sender nonce at exactly its finalized anchor.
 * The layout authority must pin verified source/bytecode and non-proxy
 * semantics; matching storage and getter alone cannot discover a layout.
 * This is still an observation, not a submit permit. */
export async function observeBaseBullPoolGuard(order:BullOrder,request:BullBaseCreditRequest,
  layoutAuthority:BaseBullPoolLayoutAuthority,rpc: BullBaseRpc,checkpoints?:SqlLike) {
  const {request_id,...body}=request;
  const credit=order.deferred_credit;
  check(hash(body)===request_id&&order.order_digest===hash(order.terms)&&request.order_digest===order.order_digest&&
    request.order_id===order.terms.order_id&&credit&&hash(credit)===request.credit_digest&&
    request.funding_transaction_hash===order.funding_tx&&request.settlement_transaction_hash===credit.receipt.transaction_hash&&
    request.agreement_id===credit.receipt.agreement_id&&request.sender===credit.receipt.recipient&&
    request.destination===request.sender&&request.token===credit.receipt.token&&request.amount_micro===credit.receipt.amount_micro&&
    request.token===order.terms.token&&request.amount_micro===order.terms.amount_micro&&
    order.status==="settlement_intent"&&order.settlement_check==="credit_unclaimed"&&!order.terminal);
  const original=Transaction.from(request.unsigned_transaction);
  check(original.type===2&&original.chainId===8453n&&!original.isSigned()&&original.value===0n&&
    original.to?.toLowerCase()===order.terms.contract&&original.accessList?.length===0&&
    original.unsignedSerialized===request.unsigned_transaction&&
    original.data===new Interface(["function claim(address)"]).encodeFunctionData("claim",[request.token]));
  const layout=verifyLayout(layoutAuthority,order,request);
  check(layout&&layout.contract===order.terms.contract&&bytes32.safeParse(layout.runtimeCodeHash).success&&
    ref.safeParse(layout.layoutRef).success&&layout.assetThenBeneficiary===true&&layout.onlyBeneficiaryCanDecrease===true&&
    layout.immutableCode===true,"BULL_BASE_POOL_LAYOUT_REQUIRED");
  const pinned={...layout};
  const history=await observeBaseBullExclusiveCreditHistory(order.terms,credit,rpc,checkpoints);
  if(!history)return null;
  check(history.credit_transaction_hash===request.settlement_transaction_hash&&history.beneficiary===request.sender&&
    history.asset===request.token&&history.amount_micro===request.amount_micro&&history.agreement_id===request.agreement_id);
  const at={blockHash:history.finalized_block_hash,requireCanonical:true};
  const slot=baseBullOwedSlot(request.token,request.sender,pinned.owedMappingRoot);
  const [code,beneficiaryCode,nonce,stored,getter]=await Promise.all([
    rpc("eth_getCode",[pinned.contract,at]),rpc("eth_getCode",[request.sender,at]),
    rpc("eth_getTransactionCount",[request.sender,at]),rpc("eth_getStorageAt",[pinned.contract,slot,at]),
    rpc("eth_call",[{to:pinned.contract,data:owedAbi.encodeFunctionData("owed",[request.token,request.sender])},at]),
  ]);
  const amount=parseCheck(uint,request.amount_micro,"BULL_BASE_POOL_GUARD_MISMATCH");
  check(typeof code==="string"&&/^0x(?:[0-9a-fA-F]{2})+$/.test(code)&&keccak256(code)===pinned.runtimeCodeHash&&
    beneficiaryCode==="0x"&&parseCheck(baseBullQuantity,nonce,"BULL_BASE_POOL_GUARD_MISMATCH")===BigInt(original.nonce)&&
    typeof stored==="string"&&/^0x[0-9a-fA-F]{64}$/.test(stored)&&BigInt(stored)===amount&&
    typeof getter==="string"&&/^0x[0-9a-fA-F]{64}$/.test(getter)&&BigInt(getter)===amount,
    "BULL_BASE_POOL_GUARD_MISMATCH");
  const canonical=await rpc("eth_getBlockByNumber",[hex(history.finalized_block_number),false]) as {hash?:unknown;number?:unknown};
  check(canonical&&canonical.hash===history.finalized_block_hash&&
    parseCheck(baseBullQuantity,canonical.number,"BULL_BASE_POOL_GUARD_MISMATCH")===BigInt(history.finalized_block_number)&&
    hash(verifyLayout(layoutAuthority,order,request))===hash(pinned));
  return parseCheck(poolSchema,{request_id,credit_digest:request.credit_digest,beneficiary:request.sender,
    asset:request.token,amount_micro:request.amount_micro,contract:pinned.contract,storage_slot:slot,runtime_code_hash:pinned.runtimeCodeHash,
    layout_ref:pinned.layoutRef,finalized_block_hash:history.finalized_block_hash,finalized_block_number:history.finalized_block_number,
    beneficiary_nonce:original.nonce},"BULL_BASE_POOL_GUARD_MISMATCH");
}

/** Build an offline conditional inclusion candidate from an exact signed,
 * trusted original journal entry. No broadcaster, capability attestation,
 * live signature request or automatic renewal exists here.
 *
 * Under a separately qualified pre-execution rule which requires
 * balance >= gasLimit * maxFee + value + all additional worst-case fees,
 * a balance ceiling of that original reservation plus value also bounds
 * additional fees. This property MUST be independently proved for the actual
 * deployed Base execution/builder path. Ordinary RPC cannot enforce the guard.
 */
export function prepareBaseBullValidityCandidate(original:OriginalSignedBaseRequest,signedRaw:string,
  window:{firstBlock:number;lastBlock:number},pool?:BaseBullPoolGuardObservation) {
  const {request_id,...request}=original.request;
  check(ref.safeParse(request_id).success&&hash(request)===request_id&&ref.safeParse(request.order_digest).success&&
    bytes32.safeParse(original.transaction_hash).success&&address.safeParse(request.sender).success);
  check(typeof signedRaw==="string"&&signedRaw.length<=4098&&/^0x02(?:[0-9a-fA-F]{2})+$/.test(signedRaw));
  // Hex-shaped bytes can still be undecodable (or carry an unrecoverable
  // signature); that is a typed mismatch, not a raw ethers decode error.
  let tx:Transaction;
  try{tx=Transaction.from(signedRaw);void tx.from;}catch{check(false);}
  check(tx.isSigned()&&tx.serialized===signedRaw.toLowerCase()&&tx.hash===original.transaction_hash&&
    tx.from?.toLowerCase()===request.sender&&tx.chainId===8453n&&tx.type===2&&tx.to&&
    tx.unsignedSerialized===request.unsigned_transaction&&tx.accessList?.length===0&&
    tx.maxFeePerGas!==null&&tx.maxPriorityFeePerGas!==null&&tx.maxFeePerGas>0n&&
    tx.maxPriorityFeePerGas<=tx.maxFeePerGas&&tx.gasLimit>=21000n);
  const additional=parseCheck(uint,request.additional_fee_bound_wei),execution=tx.gasLimit*tx.maxFeePerGas;
  const ceiling=execution+additional+tx.value;
  check(execution+additional<=parseCheck(uint,request.max_gas_cost_wei)&&ceiling<=UINT256_MAX);
  check(Number.isSafeInteger(window.firstBlock)&&Number.isSafeInteger(window.lastBlock)&&window.firstBlock>0&&
    window.lastBlock>=window.firstBlock&&window.lastBlock-window.firstBlock<=8);
  const predicates:BaseValidityPredicate[]=[
    {type:"block_number",params:{op:">=",value:hex(window.firstBlock)}},
    {type:"block_number",params:{op:"<=",value:hex(window.lastBlock)}},
    {type:"nonce",params:{address:request.sender,op:"=",value:hex(tx.nonce)}},
    {type:"balance",params:{address:request.sender,op:">=",value:hex(execution+tx.value)}},
    {type:"balance",params:{address:request.sender,op:"<=",value:hex(ceiling)}},
  ];
  let poolEvidence:string|null=null;
  if("schema" in request&&request.schema==="spawn.bull-base-credit-wallet-request.v1"){
    check(pool,"BULL_BASE_POOL_GUARD_REQUIRED");
    const observation=parseCheck(poolSchema,pool,"BULL_BASE_POOL_GUARD_MISMATCH");
    check(observation.request_id===request_id&&observation.credit_digest===request.credit_digest&&
      observation.beneficiary===request.sender&&observation.beneficiary_nonce===tx.nonce&&observation.asset===request.token&&
      observation.amount_micro===request.amount_micro&&observation.contract===tx.to.toLowerCase()&&
      window.firstBlock>observation.finalized_block_number,"BULL_BASE_POOL_GUARD_MISMATCH");
    predicates.push({type:"storage",params:{address:observation.contract,
      slot:hex(BigInt(observation.storage_slot)),mask:hex(UINT256_MAX),op:"=",value:hex(parseCheck(uint,observation.amount_micro,"BULL_BASE_POOL_GUARD_MISMATCH"))}});
    poolEvidence=hash(observation);
  } else check(pool===undefined,"BULL_BASE_POOL_GUARD_MISMATCH");
  const body={schema:"spawn.bull-base-validity-candidate.v1" as const,reference:BASE_VALIDITY_REFERENCE,
    request_id,order_id:request.order_id,order_digest:request.order_digest,transaction_hash:tx.hash!,
    sender:request.sender,nonce:tx.nonce,execution_fee_bound_wei:execution.toString(),
    additional_fee_bound_wei:additional.toString(),protocol_value_wei:tx.value.toString(),
    candidate_balance_ceiling_wei:ceiling.toString(),predicates,pool_evidence_digest:poolEvidence,
    typed_data_digest:baseValidityDigest(tx.hash!,predicates),
    admission:"held_pending_inclusion_and_transport_qualification" as const,submission_authorized:false as const};
  return {...body,candidate_digest:hash(body)};
}
