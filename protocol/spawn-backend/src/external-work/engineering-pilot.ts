import { z } from "zod";
import { idSchema, type EngineeringCoordinatorFlags, type ExternalPrincipal } from "./contracts";

type ExternalOwner = Pick<ExternalPrincipal, "owner_id" | "project_id">;

const seatSchema = z.strictObject({
  owner_id: idSchema,
  project_id: idSchema,
  room_id: idSchema,
  client_id: idSchema,
  installation_id: idSchema.optional(),
});
const policy = z
  .strictObject({
    expires_at_ms: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    coordinator: seatSchema.required(),
    executor: seatSchema,
    reviewer: seatSchema,
    grant_id: z
      .string()
      .regex(/^sha256:[a-f0-9]{64}$/)
      .optional(),
  })
  .refine((p) => {
    const roles = [p.coordinator, p.executor, p.reviewer];
    const ids = roles.flatMap((r) =>
      r.installation_id ? [r.installation_id] : [],
    );
    return (
      samePilotOwner(p.coordinator, p.reviewer) &&
      p.coordinator.owner_id !== p.executor.owner_id &&
      new Set(roles.map((r) => r.client_id)).size === 3 &&
      new Set(ids).size === ids.length &&
      (!p.grant_id || ids.length === 3)
    );
  });
export function samePilotOwner(a: ExternalOwner, b: ExternalOwner) {
  return a.owner_id === b.owner_id && a.project_id === b.project_id;
}
/** Missing, expired or malformed operator configuration admits nobody. */
export function engineeringPilot(env: EngineeringCoordinatorFlags) {
  if (
    !env.EXTERNAL_ENGINEERING_PILOT_JSON ||
    env.EXTERNAL_WORK_ENABLED !== "true" ||
    env.EXTERNAL_CONNECTIONS_ENABLED !== "true" ||
    env.EXTERNAL_OAUTH_ENABLED !== "true"
  )
    return undefined;
  try {
    const p = policy.parse(JSON.parse(env.EXTERNAL_ENGINEERING_PILOT_JSON));
    return p.expires_at_ms > Date.now() ? p : undefined;
  } catch {
    return undefined;
  }
}
export function matchesPilotSeat(
  seat: z.infer<typeof seatSchema> | undefined,
  person: ExternalOwner & { installation_id?: string },
) {
  return (
    !!seat?.installation_id &&
    seat.installation_id === person.installation_id &&
    samePilotOwner(seat, person)
  );
}
export const pilotExecutorScopes = Object.freeze([
  "rooms:read_selected",
  "jobs:read_assigned",
  "jobs:accept",
  "jobs:progress",
  "jobs:submit",
  "artifacts:write_job",
] as const);
