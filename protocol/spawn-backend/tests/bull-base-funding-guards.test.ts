import { expect, it } from "vitest";
import { DomainError } from "../src/common";
import {
  baseBullBlockAt,
  observeBaseBullAttestedOpen,
  verifyBaseBullFunding,
  type BaseBullFundingTerms,
} from "../src/external-work/bull-base-funding";

const tx = "0x" + "ab".repeat(32);
const validTerms: BaseBullFundingTerms = {
  chain: "base",
  contract: "0x6d2497add067d06490b6d9ed2a1f80710b4ec404",
  token: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  payer: "0x" + "11".repeat(20),
  payee: "0x" + "22".repeat(20),
  arbiter: "0x" + "33".repeat(20),
  amount_micro: "1000000",
  terms_hash: "0x" + "cd".repeat(32),
  expires_at_seconds: Math.floor(Date.now() / 1000) + 3600,
};

it("fails closed with 409 DomainError on revoked Proxy terms, throwing getters, and revoked Proxy RPC replies", async () => {
  const revokedTerms = Proxy.revocable({}, {});
  revokedTerms.revoke();
  await expect(verifyBaseBullFunding(revokedTerms.proxy as never, tx, async () => null)).rejects.toSatisfy(
    (e: unknown) => e instanceof DomainError && e.code === "BULL_BASE_FUNDING_EVIDENCE_MISMATCH" && e.status === 409,
  );

  const throwingTerms = {
    ...validTerms,
    get payer(): string {
      throw new Error("getter exploded");
    },
  };
  await expect(verifyBaseBullFunding(throwingTerms as never, tx, async () => null)).rejects.toSatisfy(
    (e: unknown) => e instanceof DomainError && e.code === "BULL_BASE_FUNDING_EVIDENCE_MISMATCH" && e.status === 409,
  );

  const revokedReply = Proxy.revocable({}, {});
  revokedReply.revoke();
  await expect(
    verifyBaseBullFunding(validTerms, tx, async (method) =>
      method === "eth_chainId" ? "0x2105" : { transactionHash: tx, logs: revokedReply.proxy },
    ),
  ).rejects.toSatisfy(
    (e: unknown) => e instanceof DomainError && e.code === "BULL_BASE_FUNDING_EVIDENCE_MISMATCH" && e.status === 409,
  );
});

it("rejects non-callable rpc with 409 DomainError across funding, attested-open, and blockAt observers", async () => {
  await expect(verifyBaseBullFunding(validTerms, tx, null as never)).rejects.toSatisfy(
    (e: unknown) => e instanceof DomainError && e.code === "BULL_BASE_FUNDING_EVIDENCE_MISMATCH" && e.status === 409,
  );

  await expect(observeBaseBullAttestedOpen(validTerms, tx, undefined as never)).rejects.toSatisfy(
    (e: unknown) => e instanceof DomainError && e.code === "BULL_BASE_FUNDING_EVIDENCE_MISMATCH" && e.status === 409,
  );

  await expect(baseBullBlockAt(1n, null as never)).rejects.toSatisfy(
    (e: unknown) => e instanceof DomainError && e.code === "BULL_BASE_FUNDING_EVIDENCE_MISMATCH" && e.status === 409,
  );
});
