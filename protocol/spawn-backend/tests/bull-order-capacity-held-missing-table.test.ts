import { describe, expect, it } from "vitest";
import { bullOrderCapacityHeld } from "../src/external-work/bull-provider-capacity";
import { TestSql } from "./sql";

describe("bullOrderCapacityHeld without a funded-orders table", () => {
  it("reports no held order instead of leaking a raw SQL error", () => {
    const sql = new TestSql();
    try {
      expect(bullOrderCapacityHeld(sql, "order-1")).toBeNull();
    } finally {
      sql.db.close();
    }
  });

  it("fails closed as unverified when the shared journal exists alone", () => {
    const sql = new TestSql();
    try {
      sql.exec("CREATE TABLE bull_x402_nonce_journal (nonce TEXT)");
      expect(() => bullOrderCapacityHeld(sql, "order-1")).toThrowError(
        expect.objectContaining({ code: "BULL_PROVIDER_CAPACITY_UNVERIFIED" }),
      );
    } finally {
      sql.db.close();
    }
  });
});
