import { expect, it } from "vitest";
import { DomainError } from "../src/common";
import {
  qualifyCircleBullBaseBuyerSignature,
  type CircleBullBuyerConnection,
} from "../src/external-work/bull-circle-base-buyer";
import type { BullBaseBuyerAuthority, BullBaseBuyerWalletJournal } from "../src/external-work/bull-base-buyer-wallet";
import type { BullBaseRpc } from "../src/external-work/bull-base-funding";

const payer = "0x" + "11".repeat(20);
const zeroAddress = "0x" + "00".repeat(20);
const dummyRpc: BullBaseRpc = async () => null;
const dummyJournal = {
  async sign(_orderId: string, _step: unknown, mandate: { allows: (req: any) => boolean; signOnly: (req: any) => Promise<string> }) {
    const req = {
      request_id: "sha256:" + "a".repeat(64),
      sender: payer,
      unsigned_transaction: "0x02deadbeef",
    };
    if (!mandate.allows(req)) {
      throw new DomainError("BULL_WALLET_MANDATE_REQUIRED", 409);
    }
    return await mandate.signOnly(req);
  },
} as unknown as BullBaseBuyerWalletJournal;

function connectionWith(overrides: Partial<Extract<CircleBullBuyerConnection, { product: "user-controlled" }>> = {}): CircleBullBuyerConnection {
  return {
    product: "user-controlled",
    accountType: "EOA",
    blockchain: "EVM",
    address: payer,
    readOriginal: async () => null,
    ...overrides,
  };
}

it("rejects zero-address payer, null connection, missing readOriginal, and null authority with typed DomainError (409)", async () => {
  const okAuthority: BullBaseBuyerAuthority = { allows: () => true };
  await expect(
    qualifyCircleBullBaseBuyerSignature(dummyJournal, "order-1", "fund", connectionWith({ address: zeroAddress }), okAuthority, dummyRpc),
  ).rejects.toSatisfy((e: unknown) => e instanceof DomainError && e.code === "BULL_CIRCLE_PAYER_REQUIRED" && e.status === 409);

  await expect(
    qualifyCircleBullBaseBuyerSignature(dummyJournal, "order-1", "fund", null as never, okAuthority, dummyRpc),
  ).rejects.toSatisfy((e: unknown) => e instanceof DomainError && e.code === "BULL_CIRCLE_RAW_SIGNING_UNAVAILABLE" && e.status === 409);

  await expect(
    qualifyCircleBullBaseBuyerSignature(dummyJournal, "order-1", "fund", connectionWith({ readOriginal: undefined as never }), okAuthority, dummyRpc),
  ).rejects.toSatisfy((e: unknown) => e instanceof DomainError && e.code === "BULL_CIRCLE_RAW_SIGNING_UNAVAILABLE" && e.status === 409);

  await expect(
    qualifyCircleBullBaseBuyerSignature(dummyJournal, "order-1", "fund", connectionWith(), null as never, dummyRpc),
  ).rejects.toSatisfy((e: unknown) => e instanceof DomainError && e.code === "BULL_WALLET_MANDATE_REQUIRED" && e.status === 409);
});

it("requires strict boolean true from authority.allows and valid EIP-1559 hex bytes for signedTransaction", async () => {
  const truthyAuthority = { allows: () => "yes" as unknown as boolean } as BullBaseBuyerAuthority;
  await expect(
    qualifyCircleBullBaseBuyerSignature(dummyJournal, "order-1", "fund", connectionWith(), truthyAuthority, dummyRpc),
  ).rejects.toSatisfy((e: unknown) => e instanceof DomainError && e.code === "BULL_WALLET_MANDATE_REQUIRED" && e.status === 409);

  const okAuthority: BullBaseBuyerAuthority = { allows: () => true };
  for (const badSigned of ["0x02", "0x02zzzz", "0x02abc"]) {
    const conn = connectionWith({
      readOriginal: async (requestId) => ({ requestId, signedTransaction: badSigned }),
    });
    await expect(
      qualifyCircleBullBaseBuyerSignature(dummyJournal, "order-1", "fund", conn, okAuthority, dummyRpc),
    ).rejects.toSatisfy((e: unknown) => e instanceof DomainError && e.code === "BULL_CIRCLE_SIGNED_TRANSACTION_REQUIRED" && e.status === 409);
  }
});
