import bs58 from "bs58";
import { z } from "zod";
import { assert, DomainError, hash } from "../common";
import { bullHireChains } from "./bull-hire";

/**
 * Read-only archival provenance for a retained Solana Bull agreement account.
 * The operator supplies an archival execution RPC, not a Bull provider record.
 * Invocation-only and SPL movement observations are separate. Neither proves
 * PDA derivation, deployed Bull program semantics, agreement account lifetime,
 * or admission/settlement authority.
 */
export type BullSolanaArchiveRpc = (
  method: string,
  params: readonly unknown[],
) => Promise<unknown>;

const mainnetGenesis = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const program = bullHireChains.solana.agreement;
function base58Bytes(bytes: number) {
  return z.string().max(bytes * 2).regex(/^[1-9A-HJ-NP-Za-km-z]+$/)
    .refine((value) => {
      try { return bs58.decode(value).length === bytes; } catch { return false; }
    });
}
const key = base58Bytes(32);
const sig = base58Bytes(64);
const slot = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const index = z.number().int().min(0).max(255);
const instruction = z.object({
  programIdIndex: index,
  accounts: z.array(index).max(256),
  data: z.string().max(2048).regex(/^[1-9A-HJ-NP-Za-km-z]*$/),
});
const lookup = z.object({
  accountKey: key,
  writableIndexes: z.array(index).max(256),
  readonlyIndexes: z.array(index).max(256),
});
const loaded = z.object({
  writable: z.array(key).max(256),
  readonly: z.array(key).max(256),
});
const record = z.object({
  slot,
  version: z.union([z.literal("legacy"), z.literal(0)]),
  transaction: z.object({
    signatures: z.array(sig).min(1).max(256),
    message: z.object({
      accountKeys: z.array(key).min(1).max(256),
      recentBlockhash: key,
      header: z.object({
        numRequiredSignatures: index,
        numReadonlySignedAccounts: index,
        numReadonlyUnsignedAccounts: index,
      }),
      instructions: z.array(instruction).max(256),
      addressTableLookups: z.array(lookup).max(256).optional(),
    }),
  }),
  meta: z.object({
    err: z.unknown(),
    loadedAddresses: loaded.optional(),
  }).nullable(),
});
const block = z.object({
  blockhash: key,
  signatures: z.array(sig).max(100_000),
});
const historyRow = z.object({
  signature: sig, slot, err: z.unknown(),
  confirmationStatus: z.literal("finalized"),
});
function check(condition: unknown): asserts condition {
  assert(condition, "BULL_SOLANA_ARCHIVE_EVIDENCE_MISMATCH", 409);
}
function parse<S extends z.ZodType>(schema: S, value: unknown): z.infer<S> {
  const parsed = schema.safeParse(value);
  check(parsed.success);
  return parsed.data;
}
function unavailable(): never {
  throw new DomainError("BULL_SOLANA_ARCHIVE_UNAVAILABLE", 503, true);
}
async function call(rpc: BullSolanaArchiveRpc, method: string, params: readonly unknown[]) {
  try { return await rpc(method, params); } catch { return unavailable(); }
}
async function mainnet(rpc: BullSolanaArchiveRpc) {
  check(await call(rpc, "getGenesisHash", []) === mainnetGenesis);
}
function retainedAccount(value: string) {
  const account = parse(key, value);
  check(account !== program && account !== bullHireChains.solana.token &&
    account !== "11111111111111111111111111111111");
  return account;
}
const finalized = Object.freeze({ commitment: "finalized" as const });

async function readInvocationDetails(account: string, signature: string, rpc: BullSolanaArchiveRpc) {
  const raw = await call(rpc, "getTransaction", [
    signature, { ...finalized, encoding: "json", maxSupportedTransactionVersion: 0 },
  ]);
  // Missing or pruned history is UNKNOWN, including when the live account has closed.
  if (raw === null) return null;
  const tx = parse(record, raw);
  if (tx.meta === null) return null;
  check(tx.meta.err === null && tx.transaction.signatures[0] === signature);
  const { message, signatures } = tx.transaction;
  const { header, accountKeys: staticKeys, instructions } = message;
  check(header.numRequiredSignatures === signatures.length &&
    header.numRequiredSignatures <= staticKeys.length &&
    header.numReadonlySignedAccounts < header.numRequiredSignatures &&
    header.numReadonlyUnsignedAccounts <= staticKeys.length - header.numRequiredSignatures);
  const tableLookups = message.addressTableLookups ?? [];
  const addresses = tx.meta.loadedAddresses;
  const writable = tableLookups.reduce((n, entry) => n + entry.writableIndexes.length, 0);
  const readonly = tableLookups.reduce((n, entry) => n + entry.readonlyIndexes.length, 0);
  check(tx.version === 0 || tableLookups.length === 0);
  // Resolve v0 lookup addresses using historical transaction metadata, not the
  // current contents of lookup tables (which can change or be closed).
  if ((writable || readonly) && !addresses) return null;
  check((addresses?.writable.length ?? 0) === writable &&
    (addresses?.readonly.length ?? 0) === readonly);
  const keys = [...staticKeys, ...(addresses?.writable ?? []), ...(addresses?.readonly ?? [])];
  check(keys.length <= 256 && new Set(keys).size === keys.length);
  check(instructions.every(ix => ix.programIdIndex < staticKeys.length &&
    ix.accounts.every(i => i < keys.length)));
  const accountIndex = keys.indexOf(account);
  check(accountIndex >= 0);
  const isWritable = (i:number) => i < header.numRequiredSignatures
    ? i < header.numRequiredSignatures - header.numReadonlySignedAccounts
    : i < staticKeys.length
      ? i < staticKeys.length - header.numReadonlyUnsignedAccounts
      : i < staticKeys.length + writable;
  check(isWritable(accountIndex));
  const matching = instructions.flatMap((ix, instruction_index) =>
    staticKeys[ix.programIdIndex] === program && ix.accounts.includes(accountIndex)
      ? [{ instruction_index, instruction_data: ix.data, accounts: ix.accounts.map(i => keys[i]) }]
      : []);
  // A single explicit top-level invocation is the narrow supported surface.
  // CPI-only and ambiguous multi-invocation transactions need separate proof.
  check(matching.length === 1 && matching[0].instruction_data.length > 0);
  const root = parse(slot, await call(rpc, "getSlot", [finalized]));
  if (tx.slot > root) return null;
  const rawBlock = await call(rpc, "getBlock", [
    tx.slot, { ...finalized, transactionDetails: "signatures", rewards: false },
  ]);
  if (rawBlock === null) return null;
  const canonical = parse(block, rawBlock);
  const position = canonical.signatures.indexOf(signature);
  check(position >= 0 && canonical.signatures.lastIndexOf(signature) === position);
  return {
    invocation:{
      signature, slot: tx.slot, block_hash: canonical.blockhash,
      transaction_index: position, version: tx.version,
      payer: staticKeys[0], signers: staticKeys.slice(0, signatures.length),
      ...matching[0],
    },
    raw, keys, instructions, isWritable,
  };
}

/**
 * Re-observe the original and a later candidate after a restart. A returned
 * observation says both successful transactions invoked the pinned program
 * with the same retained writable account. It does NOT establish instruction
 * semantics, account lifetime, mint/principal, beneficiary or agreement terms.
 */
async function readHistoricalPairDetails(
  input: { agreement_account: string; original_signature: string; candidate_signature: string },
  rpc: BullSolanaArchiveRpc,
) {
  const account = retainedAccount(input.agreement_account);
  const originalSignature = parse(sig, input.original_signature);
  const candidateSignature = parse(sig, input.candidate_signature);
  check(originalSignature !== candidateSignature);
  await mainnet(rpc);
  const originalDetails = await readInvocationDetails(account, originalSignature, rpc);
  if (!originalDetails) return null;
  const candidateDetails = await readInvocationDetails(account, candidateSignature, rpc);
  if (!candidateDetails) return null;
  const original = originalDetails.invocation, candidate = candidateDetails.invocation;
  check(candidate.slot > original.slot ||
    (candidate.slot === original.slot &&
      candidate.block_hash === original.block_hash &&
      candidate.transaction_index > original.transaction_index));
  // Recheck canonical membership after both observations. Retain no claim if
  // an archival node reports a different block or transaction position.
  for (const seen of [original, candidate]) {
    const rawBlock = await call(rpc, "getBlock", [
      seen.slot, { ...finalized, transactionDetails: "signatures", rewards: false },
    ]);
    if (rawBlock === null) return null;
    const canonical = parse(block, rawBlock);
    check(canonical.blockhash === seen.block_hash &&
      canonical.signatures[seen.transaction_index] === seen.signature &&
      canonical.signatures.indexOf(seen.signature) === seen.transaction_index &&
      canonical.signatures.lastIndexOf(seen.signature) === seen.transaction_index);
  }
  return { account, originalDetails, candidateDetails };
}

export async function readBullSolanaHistoricalPair(
  input: { agreement_account: string; original_signature: string; candidate_signature: string },
  rpc: BullSolanaArchiveRpc,
) {
  const pair=await readHistoricalPairDetails(input,rpc);
  if(!pair)return null;
  return {
    kind: "historical_program_invocation_candidate" as const,
    chain: "solana" as const, agreement_account: pair.account, program,
    original:pair.originalDetails.invocation, candidate:pair.candidateDetails.invocation,
    funding_verified: false as const, settlement_verified: false as const,
    authorized_to_spend: false as const,
  };
}

// Raw archived RPC metadata, not jsonParsed labels or live account state.
// https://solana.com/docs/rpc/json-structures
// SPL Token instruction tags and exact account layouts:
// https://github.com/solana-program/token/blob/main/interface/src/instruction.rs
const splToken="TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const mint=bullHireChains.solana.token;
const u64=z.string().regex(/^(0|[1-9][0-9]{0,19})$/)
  .refine(v=>BigInt(v)<=(1n<<64n)-1n);
const principalInput=z.object({
  agreement_account:key,original_signature:sig,candidate_signature:sig,
  payer_token_account:key,payer_owner:key,
  escrow_token_account:key,escrow_owner:key,
  recipient_token_account:key,recipient_owner:key,
  amount_micro:u64.refine(v=>v!=="0"),
}).strict();
type PrincipalInput=z.infer<typeof principalInput>;
export type BullSolanaPrincipalPins=z.input<typeof principalInput>;
const tokenBalance=z.object({
  accountIndex:index,mint:key,owner:key.optional(),programId:key.optional(),
  uiTokenAmount:z.object({amount:u64,decimals:z.number().int().min(0).max(255)}),
});
const innerInstruction=instruction.extend({
  stackHeight:z.number().int().min(1).max(64).nullish(),
});
const tokenMetadata=z.object({
  meta:z.object({
    preTokenBalances:z.array(tokenBalance).max(256).nullish(),
    postTokenBalances:z.array(tokenBalance).max(256).nullish(),
    preBalances:z.array(slot).max(256).nullish(),
    postBalances:z.array(slot).max(256).nullish(),
    innerInstructions:z.array(z.object({
      index,instructions:z.array(innerInstruction).max(1024),
    })).max(256).nullish(),
  }),
});
type InvocationDetails=NonNullable<Awaited<ReturnType<typeof readInvocationDetails>>>;
type TokenBalance=z.infer<typeof tokenBalance>;
type MovementPins={
  from:string;to:string;fromOwner:string;toOwner:string;amount:bigint;
  funding:boolean;
};
function tokenAmount(row:TokenBalance|undefined,owner:string) {
  if(!row || row.owner===undefined || row.programId===undefined)return null;
  check(row.owner===owner && row.programId===splToken && row.mint===mint &&
    row.uiTokenAmount.decimals===6);
  return BigInt(row.uiTokenAmount.amount);
}

/** Narrow exact principal observation. Require preexisting token accounts,
 * recorded direct SPL Token CPI, explicit account owners and atomic units.
 * Missing post-source evidence is zero ONLY with an explicit later successful
 * source close and zero post-lamports. Unsupported shapes remain held.
 * This is not a verifier of the Bull instruction's semantic meaning.
 */
function matchPrincipal(details:InvocationDetails,pins:MovementPins) {
  const {invocation,keys,instructions,isWritable,raw}=details;
  const {meta}=parse(tokenMetadata,raw);
  const {preTokenBalances:pre,postTokenBalances:post,
    preBalances:preLamports,postBalances:postLamports,innerInstructions:groups}=meta;
  if(!pre||!post||!preLamports||!postLamports||!groups)return null;
  const from=keys.indexOf(pins.from),to=keys.indexOf(pins.to),owner=keys.indexOf(pins.fromOwner);
  const mintIndex=keys.indexOf(mint),tokenIndex=keys.indexOf(splToken);
  check(from>=0&&to>=0&&from!==to&&owner>=0&&mintIndex>=0&&tokenIndex>=0&&
    isWritable(from)&&isWritable(to)&&preLamports.length===keys.length&&postLamports.length===keys.length);
  const selected=invocation.instruction_index;
  const outer=instructions[selected];
  check([from,to,owner,mintIndex,tokenIndex].every(i=>outer.accounts.includes(i)));
  if(pins.funding)check(invocation.signers.includes(pins.fromOwner));
  const touches=(ix:z.infer<typeof instruction>)=>ix.accounts.includes(from)||ix.accounts.includes(to);
  check(instructions.every((ix,i)=>i===selected||!touches(ix)));
  const validBalances=(rows:TokenBalance[])=>new Set(rows.map(r=>r.accountIndex)).size===rows.length &&
    rows.every(r=>r.accountIndex<keys.length);
  check(validBalances(pre)&&validBalances(post));
  check(new Set(groups.map(g=>g.index)).size===groups.length &&
    groups.every(g=>g.index<instructions.length) &&
    groups.reduce((n,g)=>n+g.instructions.length,0)<=4096);
  const beforeFrom=tokenAmount(pre.find(r=>r.accountIndex===from),pins.fromOwner);
  const beforeTo=tokenAmount(pre.find(r=>r.accountIndex===to),pins.toOwner);
  const afterTo=tokenAmount(post.find(r=>r.accountIndex===to),pins.toOwner);
  const afterFromRow=post.find(r=>r.accountIndex===from);
  const afterFromValue=tokenAmount(afterFromRow,pins.fromOwner);
  if(beforeFrom===null||beforeTo===null||afterTo===null||
    (afterFromRow&&afterFromValue===null))return null;
  check(preLamports[from]>0&&preLamports[to]>0&&postLamports[to]>0);
  let transferIndex:number|null=null,closeIndex:number|null=null,rentRecipient:string|null=null;
  for(const group of groups){
    for(const [i,ix] of group.instructions.entries()){
      check(ix.programIdIndex<keys.length&&ix.accounts.every(a=>a<keys.length));
      if(!touches(ix))continue;
      // No unrelated top-level/inner token or other program effects touching
      // either pinned token account. Nested/unknown CPI depth is not evidence.
      check(group.index===selected&&ix.stackHeight===2&&ix.programIdIndex===tokenIndex&&
        ix.accounts.every(a=>outer.accounts.includes(a)));
      const data=bs58.decode(ix.data);
      const tag=data[0];
      if(tag===3||tag===12){
        check(transferIndex===null&&closeIndex===null);
        const expected=tag===3?[from,to,owner]:[from,mintIndex,to,owner];
        check(ix.accounts.length===expected.length&&ix.accounts.every((a,j)=>a===expected[j])&&
          data.length===(tag===3?9:10)&&(tag===3||data[9]===6));
        const units=new DataView(data.buffer,data.byteOffset,data.byteLength).getBigUint64(1,true);
        check(units===pins.amount);
        transferIndex=i;
      }else if(tag===9){
        check(!pins.funding&&data.length===1&&transferIndex!==null&&closeIndex===null&&
          ix.accounts.length===3&&ix.accounts[0]===from&&ix.accounts[2]===owner&&
          ix.accounts[1]!==from&&ix.accounts[1]!==to&&isWritable(ix.accounts[1]));
        closeIndex=i;rentRecipient=keys[ix.accounts[1]];
      }else check(false);
    }
  }
  if(transferIndex===null)return null;
  let afterFrom:bigint;
  if(afterFromValue===null){
    if(closeIndex===null)return null;
    check(postLamports[from]===0);
    afterFrom=0n;
  }else{
    check(closeIndex===null&&postLamports[from]>0);
    afterFrom=afterFromValue;
  }
  check(beforeFrom>=pins.amount&&afterFrom===beforeFrom-pins.amount&&
    afterTo===beforeTo+pins.amount&&
    (pins.funding?beforeTo===0n:beforeFrom===pins.amount&&afterFrom===0n));
  return {
    source_token_account:pins.from,destination_token_account:pins.to,
    source_owner:pins.fromOwner,destination_owner:pins.toOwner,
    token_program:splToken,mint,decimals:6,amount_micro:String(pins.amount),
    source_before_micro:String(beforeFrom),source_after_micro:String(afterFrom),
    destination_before_micro:String(beforeTo),destination_after_micro:String(afterTo),
    source_pre_lamports:preLamports[from],source_post_lamports:postLamports[from],
    destination_pre_lamports:preLamports[to],destination_post_lamports:postLamports[to],
    inner_transfer_index:transferIndex,inner_close_index:closeIndex,
    source_closed:closeIndex!==null,rent_recipient:rentRecipient,
  };
}

async function principalPair(input:PrincipalInput,rpc:BullSolanaArchiveRpc) {
  const pair=await readHistoricalPairDetails(input,rpc);
  if(!pair)return null;
  const amount=BigInt(input.amount_micro);
  const funding=matchPrincipal(pair.originalDetails,{
    from:input.payer_token_account,to:input.escrow_token_account,
    fromOwner:input.payer_owner,toOwner:input.escrow_owner,amount,funding:true,
  });
  const disposition=matchPrincipal(pair.candidateDetails,{
    from:input.escrow_token_account,to:input.recipient_token_account,
    fromOwner:input.escrow_owner,toOwner:input.recipient_owner,amount,funding:false,
  });
  if(!funding||!disposition)return null;
  return {
    original:{...pair.originalDetails.invocation,movement:funding},
    candidate:{...pair.candidateDetails.invocation,movement:disposition},
  };
}

/** Host-pinned original and later SPL USDC movement candidates. Both selected
 * archival readers must agree, and each is re-read after the first observation.
 * Two function identities alone do NOT prove independent administration.
 * No account-lifetime proof, verified deployed Bull semantics, or economic
 * authority is inferred. New-account initialization and delegated/multisig
 * token movement are intentionally outside this conservative profile.
 */
export async function readBullSolanaHistoricalPrincipalPair(
  value:BullSolanaPrincipalPins,primary:BullSolanaArchiveRpc,secondary:BullSolanaArchiveRpc,
) {
  const input=parse(principalInput,value);
  check(primary!==secondary&&input.original_signature!==input.candidate_signature);
  const accounts=[input.payer_token_account,input.escrow_token_account,input.recipient_token_account];
  const owners=[input.payer_owner,input.escrow_owner,input.recipient_owner];
  for(const account of [...accounts,...owners,input.agreement_account]){
    retainedAccount(account);check(account!==splToken);
  }
  check(input.escrow_token_account!==input.payer_token_account&&
    input.escrow_token_account!==input.recipient_token_account&&
    input.escrow_owner!==input.payer_owner&&input.escrow_owner!==input.recipient_owner&&
    accounts.every(a=>!owners.includes(a)&&a!==input.agreement_account)&&
    (input.payer_token_account!==input.recipient_token_account||input.payer_owner===input.recipient_owner));
  const first=await principalPair(input,primary);
  if(!first)return null;
  const second=await principalPair(input,secondary);
  if(!second)return null;
  check(hash(first)===hash(second));
  for(const rpc of [primary,secondary]){
    const again=await principalPair(input,rpc);
    if(!again)return null;
    check(hash(first)===hash(again));
  }
  const evidence={
    kind:"historical_spl_principal_movement_candidate" as const,
    chain:"solana" as const,agreement_account:input.agreement_account,program,
    ...first,matching_archive_observations:true as const,
    independent_rpc_administration_verified:false as const,
    program_semantics_verified:false as const,account_lifetime_verified:false as const,
    funding_verified:false as const,settlement_verified:false as const,
    authorized_to_spend:false as const,authorized_to_serve:false as const,
    replacement_authorized:false as const,
  };
  return {...evidence,evidence_digest:hash(evidence)};
}

/**
 * One bounded discovery page, scoped to the retained account. Cursors are
 * original RPC signature identities; a page may contain irrelevant or failed
 * transactions. No page (including empty) proves absence of a financial effect.
 * The caller persists the cursor and verifies individual candidates separately.
 */
export async function listBullSolanaHistoryPage(
  input: { agreement_account: string; before?: string; limit?: number },
  rpc: BullSolanaArchiveRpc,
) {
  const account = retainedAccount(input.agreement_account);
  const before = input.before === undefined ? undefined : parse(sig, input.before);
  const limit = parse(z.number().int().min(1).max(100), input.limit ?? 100);
  await mainnet(rpc);
  const raw = await call(rpc, "getSignaturesForAddress", [
    account, { ...finalized, limit, ...(before ? { before } : {}) },
  ]);
  const rows = parse(z.array(historyRow).max(limit), raw);
  const root = parse(slot, await call(rpc, "getSlot", [finalized]));
  check(new Set(rows.map(row => row.signature)).size === rows.length &&
    rows.every((row, i) => row.signature !== before && row.slot <= root &&
      row.err !== undefined && (i === 0 || row.slot <= rows[i - 1].slot)));
  return {
    kind: "archive_candidate_page" as const,
    agreement_account: account,
    candidates: rows.map(row => ({
      signature: row.signature, slot: row.slot, succeeded: row.err === null,
    })),
    next_before: rows.at(-1)?.signature ?? null,
    history_complete: false as const, authorized_to_spend: false as const,
  };
}
