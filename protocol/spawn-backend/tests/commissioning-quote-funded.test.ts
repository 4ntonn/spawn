import { describe, expect, it } from "vitest";
import { quoteSchema } from "../src/commissioning/contracts";

const HASH = `sha256:${"a".repeat(64)}`;
const quote = (charge: string, cost: string) => ({
  schema_version: "commission_quote.v1" as const,
  quote_id: "quote_1",
  version: 1,
  order_id: "order_1",
  terms_hash: HASH,
  price_revision: "price_1",
  charge_max_micro_usd: charge,
  cost_max_micro_usd: cost,
  issued_at: 1_700_000_000_000,
  expires_at: 1_700_003_600_000,
});

describe("commissioning quote funding", () => {
  it("accepts a quote whose cost fits its charge", () => {
    expect(quoteSchema.safeParse(quote("1000", "1000")).success).toBe(true);
    expect(quoteSchema.safeParse(quote("1000", "800")).success).toBe(true);
  });

  it("refuses a below-cost quote", () => {
    expect(quoteSchema.safeParse(quote("1000", "1001")).success).toBe(false);
    expect(quoteSchema.safeParse(quote("1", "999999999999999999999")).success).toBe(false);
  });
});
