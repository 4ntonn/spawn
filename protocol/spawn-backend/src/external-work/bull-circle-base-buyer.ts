import { assert, DomainError } from "../common";
import type {
  BullBaseBuyerAuthority,
  BullBaseBuyerWalletJournal,
} from "./bull-base-buyer-wallet";
import type { BullBaseRpc } from "./bull-base-funding";
import type { BullBuyerStep } from "./bull-base-signed";
import { idSchema } from "./contracts";

/** A trusted host's enrolled wallet and credential, never a buyer-supplied capability claim. */
export type CircleBullBuyerConnection =
  | { product: "agent-cli" }
  | {
      product: "user-controlled";
      accountType: "EOA" | "SCA";
      blockchain: string;
      address: string;
      /**
       * Read the user-approved result for the original challenge from the trusted host.
       * Return null while pending or ambiguous. This lookup must never create a challenge.
       */
      readOriginal: (requestId: string, body: Readonly<{
        blockchain: "EVM";
        walletAddress: string;
        rawTransaction: string;
      }>) => Promise<{ requestId: string; signedTransaction: string } | null>;
    };

/** A previously journaled hash carries no evidence of which provider signed it. */
export type CircleBullBuyerSignatureResult = {
  transactionHash: string;
  source: "verified_circle_result" | "existing_journal";
};
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  try {
    return !Array.isArray(value);
  } catch {
    return false;
  }
}

function ownData(obj: object, key: string, code: string): unknown {
  let desc: PropertyDescriptor | undefined;
  try {
    desc = Object.getOwnPropertyDescriptor(obj, key);
  } catch (error) {
    if (error instanceof DomainError) throw error;
    throw new DomainError(code, 409);
  }
  assert(desc && desc.enumerable && "value" in desc, code, 409);
  return desc.value;
}

function readMethod<T extends object, K extends keyof T>(obj: T, key: K, code: string): T[K] {
  let fn: unknown;
  try {
    fn = obj[key];
  } catch (error) {
    if (error instanceof DomainError) throw error;
    throw new DomainError(code, 409);
  }
  assert(typeof fn === "function", code, 409);
  return fn as T[K];
}

export async function qualifyCircleBullBaseBuyerSignature(
  journal: BullBaseBuyerWalletJournal,
  orderId: string,
  step: BullBuyerStep,
  connection: CircleBullBuyerConnection,
  authority: BullBaseBuyerAuthority,
  rpc: BullBaseRpc,
): Promise<CircleBullBuyerSignatureResult> {
  assert(isPlainRecord(journal), "BULL_ORIGINAL_WALLET_REQUEST_REQUIRED", 409);
  const journalSign = readMethod(journal, "sign", "BULL_ORIGINAL_WALLET_REQUEST_REQUIRED");
  assert(typeof orderId === "string" && idSchema.safeParse(orderId).success, "BULL_ORIGINAL_WALLET_REQUEST_REQUIRED", 409);
  assert(step === "approve" || step === "fund", "BULL_ORIGINAL_WALLET_REQUEST_REQUIRED", 409);
  assert(typeof rpc === "function", "BULL_CIRCLE_UNEXPECTED_RPC", 409);
  assert(isPlainRecord(connection), "BULL_CIRCLE_RAW_SIGNING_UNAVAILABLE", 409);
  assert(
    ownData(connection, "product", "BULL_CIRCLE_RAW_SIGNING_UNAVAILABLE") === "user-controlled",
    "BULL_CIRCLE_RAW_SIGNING_UNAVAILABLE",
    409,
  );
  assert(
    ownData(connection, "accountType", "BULL_CIRCLE_EVM_EOA_REQUIRED") === "EOA" &&
      ownData(connection, "blockchain", "BULL_CIRCLE_EVM_EOA_REQUIRED") === "EVM",
    "BULL_CIRCLE_EVM_EOA_REQUIRED",
    409,
  );
  const rawAddress = ownData(connection, "address", "BULL_CIRCLE_PAYER_REQUIRED");
  assert(
    typeof rawAddress === "string" &&
      /^0x[0-9a-fA-F]{40}$/.test(rawAddress) &&
      BigInt(rawAddress) !== 0n,
    "BULL_CIRCLE_PAYER_REQUIRED",
    409,
  );
  const readOriginalFn = readMethod(
    connection as Extract<CircleBullBuyerConnection, { product: "user-controlled" }>,
    "readOriginal",
    "BULL_CIRCLE_RAW_SIGNING_UNAVAILABLE",
  );
  assert(isPlainRecord(authority), "BULL_WALLET_MANDATE_REQUIRED", 409);
  readMethod(authority, "allows", "BULL_WALLET_MANDATE_REQUIRED");
  const payer = rawAddress.toLowerCase();
  let readOriginal: Extract<CircleBullBuyerConnection, { product: "user-controlled" }>["readOriginal"];
  try {
    readOriginal = readOriginalFn.bind(connection);
  } catch (error) {
    if (error instanceof DomainError) throw error;
    throw new DomainError("BULL_CIRCLE_RAW_SIGNING_UNAVAILABLE", 409);
  }
  const allows: BullBaseBuyerAuthority["allows"] = request => {
    if (request.sender !== payer) return false;
    try {
      const currentAllows = readMethod(authority, "allows", "BULL_WALLET_MANDATE_REQUIRED");
      return currentAllows.call(authority, request) === true;
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw new DomainError("BULL_WALLET_MANDATE_REQUIRED", 409);
    }
  };

  let verifiedCircleResult = false;
  const transactionHash = await journalSign.call(journal, orderId, step, {
    allows,
    async signOnly(request) {
      assert(allows(request), "BULL_WALLET_MANDATE_REQUIRED", 409);
      const result = await readOriginal(request.request_id, Object.freeze({
        blockchain: "EVM",
        walletAddress: payer,
        rawTransaction: request.unsigned_transaction,
      }));
      assert(isPlainRecord(result), "BULL_CIRCLE_ORIGINAL_SIGNATURE_PENDING", 409);
      const resultRequestId = ownData(result, "requestId", "BULL_ORIGINAL_WALLET_REQUEST_REQUIRED");
      assert(resultRequestId === request.request_id, "BULL_ORIGINAL_WALLET_REQUEST_REQUIRED", 409);
      const signedTransaction = ownData(result, "signedTransaction", "BULL_CIRCLE_SIGNED_TRANSACTION_REQUIRED");
      assert(
        typeof signedTransaction === "string" &&
          signedTransaction.length <= 8194 &&
          /^0x02(?:[0-9a-fA-F]{2})+$/.test(signedTransaction),
        "BULL_CIRCLE_SIGNED_TRANSACTION_REQUIRED",
        409,
      );
      verifiedCircleResult = true;
      return signedTransaction;
    },
  }, rpc);
  return { transactionHash, source: verifiedCircleResult ? "verified_circle_result" : "existing_journal" };
}
