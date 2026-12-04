import bs58 from "bs58";
import { z } from "zod";
import { assert, DomainError } from "../common";
import { bullHireChains } from "./bull-hire";

/**
 * Read-only archival provenance for a retained Solana Bull agreement account.
 * The operator supplies an archival execution RPC, not a Bull provider record.
 * No PDA derivation, program binary/IDL verification, SPL transfer verification,
 * or admission/settlement authority is implied by a successful observation.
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

async function readInvocation(account: string, signature: string, rpc: BullSolanaArchiveRpc) {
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
  const accountWritable = accountIndex < header.numRequiredSignatures
    ? accountIndex < header.numRequiredSignatures - header.numReadonlySignedAccounts
    : accountIndex < staticKeys.length
      ? accountIndex < staticKeys.length - header.numReadonlyUnsignedAccounts
      : accountIndex < staticKeys.length + writable;
  check(accountWritable);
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
    signature, slot: tx.slot, block_hash: canonical.blockhash,
    transaction_index: position, version: tx.version,
    payer: staticKeys[0], signers: staticKeys.slice(0, signatures.length),
    ...matching[0],
  };
}

/**
 * Re-observe the original and a later candidate after a restart. A returned
 * observation says both successful transactions invoked the pinned program
 * with the same retained writable account. It does NOT establish instruction
 * semantics, account lifetime, mint/principal, beneficiary or agreement terms.
 */
export async function readBullSolanaHistoricalPair(
  input: { agreement_account: string; original_signature: string; candidate_signature: string },
  rpc: BullSolanaArchiveRpc,
) {
  const account = retainedAccount(input.agreement_account);
  const originalSignature = parse(sig, input.original_signature);
  const candidateSignature = parse(sig, input.candidate_signature);
  check(originalSignature !== candidateSignature);
  await mainnet(rpc);
  const original = await readInvocation(account, originalSignature, rpc);
  if (!original) return null;
  const candidate = await readInvocation(account, candidateSignature, rpc);
  if (!candidate) return null;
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
  return {
    kind: "historical_program_invocation_candidate" as const,
    chain: "solana" as const, agreement_account: account, program,
    original, candidate, funding_verified: false as const,
    settlement_verified: false as const, authorized_to_spend: false as const,
  };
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
