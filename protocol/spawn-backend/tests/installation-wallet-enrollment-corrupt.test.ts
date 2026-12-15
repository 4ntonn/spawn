import { describe, expect, it } from "vitest";
import { InstallationWalletEnrollments } from "../src/external-work/installation-wallet-enrollment";
import { TestSql } from "./sql";

const intentId = "123e4567-e89b-42d3-a456-426614174000";
const address = "0x1111111111111111111111111111111111111111";

describe("installation wallet enrollment stored rows", () => {
  it("refuses a bound row whose wallet or proof was damaged", () => {
    const sql = new TestSql();
    const authority = {
      resolve: () => ({
        ownerId: "owner-1",
        installationId: "install-1",
        hostId: "host-1",
        epoch: 1,
        accountRef: "account-1",
      }),
      verify: () => ({
        setId: "set-1",
        walletId: "wallet-1",
        address,
        proofRef: `sha256:${"a".repeat(64)}`,
        createIntentId: intentId,
      }),
    };
    const enrollments = new InstallationWalletEnrollments(
      { sql, atomic: (fn: () => unknown) => sql.transaction(fn) } as never,
      authority as never,
    );
    enrollments.reserve("subject", "install-1", {
      intentId,
      network: "eip155:8453",
      mode: "create",
    });
    enrollments.claimCreate("subject", intentId);
    enrollments.complete("subject", intentId, "proof");
    expect(enrollments.receiveAddress("subject", intentId)).toEqual({
      network: "eip155:8453",
      address,
    });
    sql.exec(
      "UPDATE agent_wallet_enrollments_v1 SET address='not-an-address' WHERE intentId=?",
      intentId,
    );
    expect(() => enrollments.receiveAddress("subject", intentId)).toThrow(
      "WALLET_ENROLLMENT_CORRUPT",
    );
    sql.exec(
      "UPDATE agent_wallet_enrollments_v1 SET address=?, proofRef=NULL WHERE intentId=?",
      address,
      intentId,
    );
    expect(() => enrollments.receiveAddress("subject", intentId)).toThrow(
      "WALLET_ENROLLMENT_CORRUPT",
    );
  });
});
