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
  job_ids: string[];
  expires_at_ms: number;
}
