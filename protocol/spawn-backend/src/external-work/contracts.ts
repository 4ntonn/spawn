import { z } from "zod";

export const moneySchema = z.string().regex(/^(0|[1-9][0-9]{0,18})$/);
export const idSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);

/** The host authenticates the installation and supplies its current owner grant. */
export interface ExternalPrincipal {
  owner_id: string;
  project_id: string;
  bot_id: string;
  installation_id: string;
  grant_id: string;
  grant_epoch: number;
  scopes: readonly string[];
  room_ids: string[];
  room_access?: "selected" | "all_owned";
  room_creation_allowed?: boolean;
  home_room_id?: string | null;
  room_policy_revision?: number;
  engineering_assignment_only?: true;
  job_ids: string[];
  expires_at_ms: number;
}

/** Feature flags are host-supplied configuration, not grants from tool input. */
export type EngineeringCoordinatorFlags = {
  EXTERNAL_ENGINEERING_PILOT_JSON?: string;
  EXTERNAL_ENGINEERING_COORDINATOR_ENABLED?: string;
  EXTERNAL_WORK_ENABLED?: string;
  EXTERNAL_OWNER_ASSIGNMENTS_ENABLED?: string;
  EXTERNAL_CONNECTIONS_ENABLED?: string;
  EXTERNAL_OAUTH_ENABLED?: string;
};
