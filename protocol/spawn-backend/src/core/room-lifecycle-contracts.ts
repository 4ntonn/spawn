import { z } from "zod";

export const roomLifecyclePath = /^\/api\/v1\/rooms\/([A-Za-z0-9_-]{1,160})\/(lifecycle|power-off|restart)$/;

const id = z.string().regex(/^[A-Za-z0-9_-]{1,160}$/);
const revision = z.number().int().positive();

export const roomLifecycleBody = z.object({ expected_revision: revision }).strict();

// Internal transport only. There is deliberately no browser-supplied principal.
export const roomLifecycleCommand = z.discriminatedUnion("action", [
  z.object({ room_id: id, action: z.literal("lifecycle") }).strict(),
  z
    .object({
      room_id: id,
      action: z.enum(["power-off", "restart"]),
      key: z.string().regex(/^[\x21-\x7E]{1,160}$/),
      expected_revision: revision,
    })
    .strict(),
]);
export type RoomLifecycleCommand = z.infer<typeof roomLifecycleCommand>;

export type RoomPowerState = "running" | "stopping" | "off" | "restarting";
export interface RoomPower {
  state: RoomPowerState;
  power_generation: number;
  lease_generation: number;
  skill_snapshot_hash: string;
}
export interface RoomLifecycleReceipt extends RoomPower {
  room_id: string;
  revision: number;
  wake_eligible: boolean;
}
