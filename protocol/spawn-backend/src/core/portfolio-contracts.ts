import { z } from "zod";
import { idSchema } from "../external-work/contracts";

export const portfolioHashSchema = z.string().regex(/^[a-f0-9]{64}$/);

// Portable DTOs from the native delivery portfolio boundary. Canonical source
// facts and authentication are provided by the host, never by a consent packet.
const party = z.strictObject({ owner_id: idSchema, project_id: idSchema });
export type PortfolioOwner = z.infer<typeof party>;
export const portfolioTarget = z.strictObject({ seller: party, job_id: idSchema });
export const portfolioConsent = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("get") }),
  z.strictObject({
    action: z.enum(["grant", "withdraw"]),
    key: z.string().regex(/^[\x21-\x7e]{1,160}$/),
    entry_sha256: portfolioHashSchema,
  }),
]);
