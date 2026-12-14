import { z } from "zod";
import { assert, type SqlLike } from "../common";
import {
  portfolioConsent,
  portfolioTarget,
  portfolioHashSchema as hashSchema,
} from "./portfolio-contracts";
import { idSchema } from "../external-work/contracts";
import type { PortfolioOwner as ExternalOwner } from "./portfolio-contracts";
import { PortfolioLedger, portfolioEntrySchema } from "./portfolio-ledger";
import { deliveryManifest } from "./room-custodian";
import { sessionBinding, WorkspaceSessionFence } from "../session-fence";

const seller = portfolioTarget.shape.seller;
const command = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("check"),
    seller,
    room_id: idSchema,
    manifest_sha256: hashSchema,
    service_id: z.string().max(160),
  }),
  portfolioTarget.extend({ action: z.literal("record") }),
  z.strictObject({
    action: z.literal("owner"),
    seller,
    session: z.unknown(),
    acceptance: hashSchema,
    command: portfolioConsent,
  }),
]);

const original = portfolioEntrySchema.omit({ modality: true }).extend({
  verification_predicate_passed: z.literal(true),
});

export async function workspacePortfolio(
  raw: unknown,
  host: {
    sql: SqlLike;
    transaction: <T>(fn: () => T) => T;
    isSellerWorkspace: (party: ExternalOwner) => boolean;
    authorize: (session: unknown) => Promise<ExternalOwner>;
    source: (target: z.infer<typeof portfolioTarget>) => Promise<unknown>;
    enabled: boolean;
  },
) {
  const packet = command.parse(raw);
  const owner = packet.seller;
  assert(host.isSellerWorkspace(owner), "NOT_FOUND", 404);

  function current(
    item: {
      room_id: string;
      manifest_sha256: string;
      service_id: string;
    },
    requirePublic = false,
  ) {
    const manifest = deliveryManifest(
      host.sql,
      owner,
      item.room_id,
      requirePublic,
    );
    const service = manifest?.services.find(
      (s) => s.service_id === item.service_id,
    );
    // An external submission cannot certify an internal sequence of workflow
    // stages. Stage-dependent predicates require their own native evidence.
    assert(
      manifest &&
        manifest.manifest_sha256 === item.manifest_sha256 &&
        service?.verification_predicate.type === "review_against_evidence" &&
        service.verification_predicate.required_stage_ids.length === 0,
      "PORTFOLIO_SERVICE_MISMATCH",
      409,
    );
    return manifest.archetype;
  }

  if (packet.action === "check") {
    assert(host.enabled, "EXTERNAL_WORK_DISABLED", 404);
    current(packet);
    return true;
  }
  const ledger = new PortfolioLedger(host.sql, owner);
  if (packet.action === "record") {
    // Only a pointer crosses the completion boundary. Resolve the original from
    // the canonical Jobs authority before the Workspace's synchronous commit.
    const facts = original.parse(
      await host.source({ seller: owner, job_id: packet.job_id }),
    );
    return host.transaction(() =>
      ledger.record({ ...facts, modality: current(facts) }),
    );
  }
  const actor = await host.authorize(packet.session);
  const binding = sessionBinding(packet.session);
  return host.transaction(() => {
    assert(
      binding.expires_at_ms > Date.now() &&
        actor.owner_id === binding.scope.owner_id &&
        actor.project_id === binding.scope.project_id,
      "UNAUTHENTICATED",
      401,
    );
    if (actor.owner_id === owner.owner_id)
      new WorkspaceSessionFence(host.sql).assertCurrent(
        binding,
        owner,
        Date.now(),
      );
    return ledger.ownerCommand(
      actor,
      packet.acceptance,
      packet.command,
      (item) => {
        assert(host.enabled, "EXTERNAL_WORK_DISABLED", 404);
        assert(
          current(item, true) === item.modality,
          "PORTFOLIO_SERVICE_MISMATCH",
          409,
        );
      },
    );
  });
}
