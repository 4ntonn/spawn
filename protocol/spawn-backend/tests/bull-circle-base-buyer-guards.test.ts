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

it("snapshots connection and result fields once and fails closed on mutating getters, revoked Proxies, and throwing authority.allows", async () => {
  const okAuthority: BullBaseBuyerAuthority = { allows: () => true };

  // Mutating getter on connection.address: passes validation reads, swaps to zeroAddress on .toLowerCase().
  let addressReads = 0;
  const mutatingConn = {
    product: "user-controlled" as const,
    accountType: "EOA" as const,
    blockchain: "EVM",
    get address() {
      return ++addressReads <= 3 ? payer : zeroAddress;
    },
    readOriginal: async (requestId: string) => ({ requestId, signedTransaction: "0x02deadbeef" }),
  };
  await expect(
    qualifyCircleBullBaseBuyerSignature(dummyJournal, "order-1", "fund", mutatingConn, okAuthority, dummyRpc),
  ).rejects.toSatisfy((e: unknown) => e instanceof DomainError && e.code === "BULL_CIRCLE_PAYER_REQUIRED" && e.status === 409);
  expect(addressReads).toBe(0);

  // Mutating getter on result.signedTransaction: passes regex check, swaps bytes on return.
  let signedReads = 0;
  const mutatingResultConn = connectionWith({
    readOriginal: async (requestId) => ({
      requestId,
      get signedTransaction() {
        return ++signedReads <= 3 ? "0x02deadbeef" : "0xbad";
      },
    }),
  });
  await expect(
    qualifyCircleBullBaseBuyerSignature(dummyJournal, "order-1", "fund", mutatingResultConn, okAuthority, dummyRpc),
  ).rejects.toSatisfy((e: unknown) => e instanceof DomainError && e.code === "BULL_CIRCLE_SIGNED_TRANSACTION_REQUIRED" && e.status === 409);
  expect(signedReads).toBe(0);

  // Revoked Proxy connection and authority must fail closed with typed 409 DomainError.
  const revokedConn = Proxy.revocable(connectionWith(), {});
  revokedConn.revoke();
  await expect(
    qualifyCircleBullBaseBuyerSignature(dummyJournal, "order-1", "fund", revokedConn.proxy, okAuthority, dummyRpc),
  ).rejects.toSatisfy((e: unknown) => e instanceof DomainError && e.code === "BULL_CIRCLE_RAW_SIGNING_UNAVAILABLE" && e.status === 409);

  const revokedAuth = Proxy.revocable(okAuthority, {});
  revokedAuth.revoke();
  await expect(
    qualifyCircleBullBaseBuyerSignature(dummyJournal, "order-1", "fund", connectionWith(), revokedAuth.proxy, dummyRpc),
  ).rejects.toSatisfy((e: unknown) => e instanceof DomainError && e.code === "BULL_WALLET_MANDATE_REQUIRED" && e.status === 409);

  // Throwing authority.allows must fail closed with BULL_WALLET_MANDATE_REQUIRED (409).
  const throwingAuth: BullBaseBuyerAuthority = {
    allows: () => {
      throw new Error("authority store offline");
    },
  };
  await expect(
    qualifyCircleBullBaseBuyerSignature(dummyJournal, "order-1", "fund", connectionWith(), throwingAuth, dummyRpc),
  ).rejects.toSatisfy((e: unknown) => e instanceof DomainError && e.code === "BULL_WALLET_MANDATE_REQUIRED" && e.status === 409);

  // Re-reading authority.allows on each check catches mid-flight method replacement or Proxy revocation.
  const midFlightAuth: BullBaseBuyerAuthority = { allows: () => true };
  const recheckJournal = {
    async sign(_orderId: string, _step: unknown, mandate: { allows: (req: any) => boolean; signOnly: (req: any) => Promise<string> }) {
      const req = {
        request_id: "sha256:" + "a".repeat(64),
        sender: payer,
        unsigned_transaction: "0x02deadbeef",
      };
      if (!mandate.allows(req)) throw new DomainError("BULL_WALLET_MANDATE_REQUIRED", 409);
      const raw = await mandate.signOnly(req);
      if (!mandate.allows(req)) throw new DomainError("BULL_WALLET_MANDATE_REQUIRED", 409);
      return raw;
    },
  } as unknown as BullBaseBuyerWalletJournal;
  const revokeOnReadConn = connectionWith({
    readOriginal: async (requestId) => {
      midFlightAuth.allows = () => false;
      return { requestId, signedTransaction: "0x02deadbeef" };
    },
  });
  await expect(
    qualifyCircleBullBaseBuyerSignature(recheckJournal, "order-1", "fund", revokeOnReadConn, midFlightAuth, dummyRpc),
  ).rejects.toSatisfy((e: unknown) => e instanceof DomainError && e.code === "BULL_WALLET_MANDATE_REQUIRED" && e.status === 409);

  const midFlightProxy = Proxy.revocable<BullBaseBuyerAuthority>({ allows: () => true }, {});
  const revokeProxyOnReadConn = connectionWith({
    readOriginal: async (requestId) => {
      midFlightProxy.revoke();
      return { requestId, signedTransaction: "0x02deadbeef" };
    },
  });
  await expect(
    qualifyCircleBullBaseBuyerSignature(recheckJournal, "order-1", "fund", revokeProxyOnReadConn, midFlightProxy.proxy, dummyRpc),
  ).rejects.toSatisfy((e: unknown) => e instanceof DomainError && e.code === "BULL_WALLET_MANDATE_REQUIRED" && e.status === 409);
});

it("rejects Array-backed connection/authority/result and malformed journal/orderId/step/rpc with typed 409 DomainError", async () => {
  const okAuthority: BullBaseBuyerAuthority = { allows: () => true };
  const arrConn = Object.assign([], connectionWith()) as unknown as CircleBullBuyerConnection;
  await expect(
    qualifyCircleBullBaseBuyerSignature(dummyJournal, "order-1", "fund", arrConn, okAuthority, dummyRpc),
  ).rejects.toSatisfy((e: unknown) => e instanceof DomainError && e.code === "BULL_CIRCLE_RAW_SIGNING_UNAVAILABLE" && e.status === 409);

  const arrAuth = Object.assign([], okAuthority) as unknown as BullBaseBuyerAuthority;
  await expect(
    qualifyCircleBullBaseBuyerSignature(dummyJournal, "order-1", "fund", connectionWith(), arrAuth, dummyRpc),
  ).rejects.toSatisfy((e: unknown) => e instanceof DomainError && e.code === "BULL_WALLET_MANDATE_REQUIRED" && e.status === 409);

  const arrResultConn = connectionWith({
    readOriginal: async (requestId) =>
      Object.assign([], { requestId, signedTransaction: "0x02deadbeef" }) as unknown as {
        requestId: string;
        signedTransaction: string;
      },
  });
  await expect(
    qualifyCircleBullBaseBuyerSignature(dummyJournal, "order-1", "fund", arrResultConn, okAuthority, dummyRpc),
  ).rejects.toSatisfy((e: unknown) => e instanceof DomainError && e.code === "BULL_CIRCLE_ORIGINAL_SIGNATURE_PENDING" && e.status === 409);

  await expect(
    qualifyCircleBullBaseBuyerSignature(null as never, "order-1", "fund", connectionWith(), okAuthority, dummyRpc),
  ).rejects.toSatisfy((e: unknown) => e instanceof DomainError && e.code === "BULL_ORIGINAL_WALLET_REQUEST_REQUIRED" && e.status === 409);

  await expect(
    qualifyCircleBullBaseBuyerSignature(dummyJournal, "order-1", {} as never, connectionWith(), okAuthority, dummyRpc),
  ).rejects.toSatisfy((e: unknown) => e instanceof DomainError && e.code === "BULL_ORIGINAL_WALLET_REQUEST_REQUIRED" && e.status === 409);

  await expect(
    qualifyCircleBullBaseBuyerSignature(dummyJournal, "order-1", "fund", connectionWith(), okAuthority, null as never),
  ).rejects.toSatisfy((e: unknown) => e instanceof DomainError && e.code === "BULL_CIRCLE_UNEXPECTED_RPC" && e.status === 409);
});
