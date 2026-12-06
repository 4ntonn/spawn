import { assert } from "../common";
import type {
  BullBaseBuyerAuthority,
  BullBaseBuyerWalletJournal,
} from "./bull-base-buyer-wallet";
import type { BullBaseRpc } from "./bull-base-funding";
import type { BullBuyerStep } from "./bull-base-signed";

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
export async function qualifyCircleBullBaseBuyerSignature(
  journal: BullBaseBuyerWalletJournal,
  orderId: string,
  step: BullBuyerStep,
  connection: CircleBullBuyerConnection,
  authority: BullBaseBuyerAuthority,
  rpc: BullBaseRpc,
): Promise<CircleBullBuyerSignatureResult> {
  assert(
    connection !== null && typeof connection === "object" && connection.product === "user-controlled",
    "BULL_CIRCLE_RAW_SIGNING_UNAVAILABLE",
    409,
  );
  assert(connection.accountType === "EOA" && connection.blockchain === "EVM",
    "BULL_CIRCLE_EVM_EOA_REQUIRED", 409);
  assert(
    typeof connection.address === "string" &&
      /^0x[0-9a-fA-F]{40}$/.test(connection.address) &&
      BigInt(connection.address) !== 0n,
    "BULL_CIRCLE_PAYER_REQUIRED",
    409,
  );
  assert(typeof connection.readOriginal === "function", "BULL_CIRCLE_RAW_SIGNING_UNAVAILABLE", 409);
  assert(
    authority !== null && typeof authority === "object" && typeof authority.allows === "function",
    "BULL_WALLET_MANDATE_REQUIRED",
    409,
  );
  const payer = connection.address.toLowerCase();
  const readOriginal = connection.readOriginal.bind(connection);
  const allows: BullBaseBuyerAuthority["allows"] = request =>
    request.sender === payer && authority.allows(request) === true;

  let verifiedCircleResult = false;
  const transactionHash = await journal.sign(orderId, step, {
    allows,
    async signOnly(request) {
      assert(allows(request), "BULL_WALLET_MANDATE_REQUIRED", 409);
      const result = await readOriginal(request.request_id, Object.freeze({
        blockchain: "EVM",
        walletAddress: payer,
        rawTransaction: request.unsigned_transaction,
      }));
      assert(result !== null && typeof result === "object", "BULL_CIRCLE_ORIGINAL_SIGNATURE_PENDING", 409);
      assert(result.requestId === request.request_id, "BULL_ORIGINAL_WALLET_REQUEST_REQUIRED", 409);
      assert(
        typeof result.signedTransaction === "string" &&
          result.signedTransaction.length <= 8194 &&
          /^0x02(?:[0-9a-fA-F]{2})+$/.test(result.signedTransaction),
        "BULL_CIRCLE_SIGNED_TRANSACTION_REQUIRED",
        409,
      );
      verifiedCircleResult = true;
      return result.signedTransaction;
    },
  }, rpc);
  return { transactionHash, source: verifiedCircleResult ? "verified_circle_result" : "existing_journal" };
}
