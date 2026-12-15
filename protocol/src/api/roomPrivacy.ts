import { z } from "zod";

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const revision = z.string().regex(/^(0|[1-9][0-9]{0,19})$/).pipe(
  z.string().refine(value => BigInt(value) <= 18_446_744_073_709_551_615n),
);

export const privateRoomCheckpointSchema = z.object({
  roomId: digest,
  uniqueAddress: digest,
  stateCommitment: digest,
  revision,
}).strict();

export const privateRoomPhaseSchema = z.enum([
  "local_created",
  "genesis_prepared",
  "submitted_unknown",
  "transaction_expired",
  "confirmed",
  "state_recovered",
  "ready",
  "needs_attention",
]);

const base = {
  version: z.literal("spawn.room-privacy.v1"),
  engine: z.literal("rings"),
  profile: z.literal("spawn.private-text.v1"),
};
const reason = z.string().regex(/^PRIVATE_ROOM_[A-Z0-9_]{1,100}$/);

export const roomPrivacySchema = z.discriminatedUnion("state", [
  z.object({
    ...base,
    state: z.literal("pending"),
    phase: privateRoomPhaseSchema.exclude(["ready", "needs_attention"]).nullable(),
    reason: reason.nullable(),
    retryable: z.boolean(),
    checkpoint: privateRoomCheckpointSchema.nullable(),
  }).strict(),
  z.object({
    ...base,
    state: z.literal("ready"),
    phase: z.literal("ready"),
    reason: z.null(),
    retryable: z.literal(false),
    checkpoint: privateRoomCheckpointSchema,
  }).strict(),
  z.object({
    ...base,
    state: z.literal("needs_attention"),
    phase: privateRoomPhaseSchema.exclude(["ready"]).nullable(),
    reason,
    retryable: z.boolean(),
    checkpoint: privateRoomCheckpointSchema.nullable(),
  }).strict(),
]);

export type RoomPrivacy = z.infer<typeof roomPrivacySchema>;
export type PrivateRoomCheckpoint = z.infer<typeof privateRoomCheckpointSchema>;
