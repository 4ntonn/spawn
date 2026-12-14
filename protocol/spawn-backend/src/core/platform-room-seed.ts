import { assert, hash, iso, rows, type SqlLike } from "../common";
import constellation from "../../../catalogue/backroom-manifests.v1.json";
import { discoveryDefinitionVersion } from "../../../src/features/backrooms/discovery/catalog";
import { provisionDiscoveryRoom } from "./discovery-room-provisioning";
import {
  campusIdSchema,
  parseBackroomCatalogue,
  sha256Hex,
} from "./platform-room-seed-manifest";
import type { PlatformSeedWorkspacePort as WorkspaceStore, PlatformSeedRoomPort as RoomStore, PlatformSeedServicePort } from "./platform-room-seed-ports";
import type { AgentProfile } from "../contracts";
import type { RoomWorkspace } from "../room-contracts";
import {
  beginCreationStep,
  recordCreationStepSuccess,
} from "../../../src/features/creation/creationProgress";
import {
  completedPlatformSeedBindings,
  initialPlatformSeedProgress,
} from "../../../src/features/platformRooms/platformRoomSeedPlan";
import {
  parsePlatformSeedConfiguration,
  platformSeedRequestSchema,
  platformSeedScope,
  type PlatformRoomSeedConfiguration,
  type PlatformRoomSeedProjection,
  type PlatformRoomSeedReceipt,
} from "./platform-room-seed-contracts";
interface SeedRow {
  manifest_hash: string;
  operator_hash: string;
  body: string;
}
export interface PlatformSeedPublication {
  publication_id: string;
  projection_hash: string;
  projection: PlatformRoomSeedProjection;
}
let validatedCatalogue: ReturnType<typeof parseBackroomCatalogue> | undefined;

/** Actual managed WorkspaceStore SQL fence. The registered S5 operation, all
 * 26 original step keys/DTOs and final receipts commit atomically. There are no
 * task, scheduler, provider, financial or external-directory effects here. */
export class CorePlatformRoomSeeder {
  private readonly configuration: PlatformRoomSeedConfiguration | null;
  constructor(
    private readonly sql: SqlLike,
    private readonly workspace: WorkspaceStore,
    private readonly rooms: RoomStore,
    configured: unknown = null,
    private readonly services?: PlatformSeedServicePort,
  ) {
    workspace.assertSqlAuthority(sql);
    rooms.assertSqlAuthority(sql);
    assert(
      hash(rooms.principal) === hash(workspace.principal),
      "PLATFORM_SEED_SCOPE_MISMATCH",
      403,
    );
    this.configuration =
      configured === null ? null : parsePlatformSeedConfiguration(configured);
    sql.exec(
      "CREATE TABLE IF NOT EXISTS platform_room_seed_receipts(owner TEXT NOT NULL,project TEXT NOT NULL,namespace TEXT NOT NULL,manifest_version TEXT NOT NULL,manifest_hash TEXT NOT NULL,operator_hash TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(owner,project,namespace,manifest_version))",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS platform_room_seed_registrations(owner TEXT NOT NULL,project TEXT NOT NULL,namespace TEXT NOT NULL,manifest_version TEXT NOT NULL,configuration_hash TEXT NOT NULL,packet TEXT NOT NULL,progress TEXT NOT NULL,PRIMARY KEY(owner,project,namespace,manifest_version))",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS platform_room_seed_identities(owner TEXT NOT NULL,project TEXT NOT NULL,namespace TEXT NOT NULL,identity_key TEXT NOT NULL,template_hash TEXT NOT NULL,agent_id TEXT NOT NULL,room_id TEXT NOT NULL,PRIMARY KEY(owner,project,namespace,identity_key))",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS platform_room_seed_step_receipts(owner TEXT NOT NULL,project TEXT NOT NULL,namespace TEXT NOT NULL,manifest_version TEXT NOT NULL,step_id TEXT NOT NULL,original_key TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(owner,project,namespace,manifest_version,step_id))",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS platform_room_seed_publications(publication_id TEXT PRIMARY KEY,owner TEXT NOT NULL,project TEXT NOT NULL,manifest_version TEXT NOT NULL,projection_hash TEXT NOT NULL,body TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('pending','delivered')))",
    );
  }
  private currentConfiguration(): PlatformRoomSeedConfiguration {
    const c = this.configuration;
    assert(c, "PLATFORM_SEED_NOT_CONFIGURED", 503);
    assert(
      hash(c.operator) === hash(this.workspace.principal) &&
        hash(this.rooms.principal) === hash(c.operator),
      "PLATFORM_SEED_OPERATOR_REQUIRED",
      403,
    );
    assert(
      c.packet.plan.scope === platformSeedScope(c.operator),
      "PLATFORM_SEED_SCOPE_MISMATCH",
      403,
    );
    // Cached root-command replay must also pass the immutable configuration
    // fence. Packet digests alone omit publication/provenance composition.
    const registration = rows<{ configuration_hash: string }>(
      this.sql,
      "SELECT configuration_hash FROM platform_room_seed_registrations WHERE owner=? AND project=? AND namespace=? AND manifest_version=?",
      c.operator.owner_id,
      c.operator.project_id,
      c.packet.catalogue_id,
      String(c.packet.catalogue_version),
    )[0];
    assert(
      !registration || registration.configuration_hash === hash(c),
      "PLATFORM_SEED_VERSION_CONFLICT",
      409,
    );
    return c;
  }
  previewWithSession(session: unknown) {
    return this.workspace.readWithSession(session, () => {
      if (!this.configuration)
        return {
          configured: false as const,
          manifest: null,
          activation: "none" as const,
          offers_enabled: false as const,
        };
      const c = this.currentConfiguration(),
        packet = c.packet;
      return {
        configured: true as const,
        manifest: {
          catalogue_id: packet.catalogue_id,
          catalogue_version: packet.catalogue_version,
          manifest_digest: packet.manifest_digest,
          plan_digest: packet.plan.digest,
          source_artifact_sha256: c.source_artifact_sha256,
          identities: packet.templates.map((entry) => ({
            identity_key: entry.seed_id,
            name: entry.name,
            kind: entry.kind,
            contact_role: entry.contact_role,
            roles: entry.roles.map((role) => role.role),
          })),
        },
        activation: "none" as const,
        offers_enabled: false as const,
      };
    });
  }
  seedWithSession(
    session: unknown,
    key: string,
    input: unknown,
  ): PlatformRoomSeedReceipt {
    return this.workspace.readWithSession(session, () => {
      const c = this.currentConfiguration(),
        parsed = platformSeedRequestSchema.safeParse(input);
      assert(parsed.success, "INVALID_BODY", 422);
      const request = parsed.data;
      assert(
        request.catalogue_id === c.packet.catalogue_id &&
          request.catalogue_version === c.packet.catalogue_version &&
          request.manifest_digest === c.packet.manifest_digest &&
          request.plan_digest === c.packet.plan.digest,
        "PLATFORM_SEED_MANIFEST_CHANGED",
        409,
      );
      const result = this.workspace.command(
        "POST /platform-room-seeds",
        key,
        request,
        () => this.seed(c),
      );
      this.currentConfiguration();
      return structuredClone(result);
    });
  }
  /** Trusted composition only. RoomStore caps a project at 50 rooms. Bind
   * each campus in an authorized project, never impersonate another scope.
   * The v1 command key stays fixed across retries and content changes. */
  seedCampusWithSession(session: unknown, campusId: string) {
    return this.workspace.readWithSession(session, () => {
      const c = this.currentConfiguration();
      assert(
        campusIdSchema.safeParse(campusId).success,
        "INVALID_SEED_CAMPUS",
        422,
      );
      const catalogue = (validatedCatalogue ??=
        parseBackroomCatalogue(constellation));
      const manifests = catalogue.manifests.filter(
        (m) => m.campus_id === campusId,
      );
      assert(manifests.length, "INVALID_SEED_CAMPUS", 422);
      const scope = {
        scope: platformSeedScope(c.operator),
        campus_id: campusId,
      };
      return this.workspace.command(
        "PLATFORM SEED CONSTELLATION v1",
        hash(scope),
        {
          ...scope,
          configuration_hash: hash(c),
          registry_sha256: catalogue.registry_sha256,
          manifests: manifests.map((m) => m.manifest_sha256),
        },
        () => ({
          campus_id: campusId,
          registry_sha256: catalogue.registry_sha256,
          automatic_runs: catalogue.automatic_runs,
          offers_enabled: catalogue.offers_enabled,
          identities: manifests.map((m) => {
            const service = m.services[0];
            const input = {
              name: m.room_id,
              description: service.title,
              brief:
                service.required_inputs_schema.properties.brief.description,
            };
            const template = c.packet.templates.find(
              (t) => t.name === m.room_id,
            );
            if (m.source_kind !== "blueprint")
              assert(
                (template ? sha256Hex(template) : null) === m.definition_sha256,
                "PLATFORM_SEED_MANIFEST_CHANGED",
                409,
              );
            // The native target is provenance only. Never edit a live room.
            const room =
              m.source_kind === "blueprint"
                ? provisionDiscoveryRoom(this.workspace, this.rooms, {
                    ...input,
                    discovery: {
                      id: m.room_id,
                      version: discoveryDefinitionVersion,
                      definition_hash: "sha256:" + m.definition_sha256,
                    },
                  })
                : this.rooms.createOwned(
                    {
                      ...input,
                      kind: m.archetype,
                      visibility: m.visibility_default,
                      config: m.video_tool
                        ? {
                            kind: "video",
                            tool: m.video_tool,
                            shots: [],
                            storyboard: "",
                          }
                        : template?.config,
                    },
                    this.workspace,
                  );
            assert(
              room.visibility === "private" &&
                room.kind === m.archetype &&
                !room.linked_tasks.length &&
                !room.artifacts.length &&
                room.session === null &&
                !this.rooms.listWorkflows(room.room_id).length,
              "PLATFORM_SEED_NOT_IDLE",
              500,
            );
            return {
              room_id: m.room_id,
              site: m.site,
              manifest_sha256: m.manifest_sha256,
              workspace_room_id: room.room_id,
            };
          }),
        }),
      );
    });
  }
  private seed(c: PlatformRoomSeedConfiguration): PlatformRoomSeedReceipt {
    const p = this.workspace.principal,
      packet = c.packet,
      version = String(packet.catalogue_version);
    const previous = rows<SeedRow>(
      this.sql,
      "SELECT manifest_hash,operator_hash,body FROM platform_room_seed_receipts WHERE owner=? AND project=? AND namespace=? AND manifest_version=?",
      p.owner_id,
      p.project_id,
      packet.catalogue_id,
      version,
    );
    if (previous.length) {
      assert(
        previous[0].manifest_hash === hash(c) &&
          previous[0].operator_hash === hash(c.operator),
        "PLATFORM_SEED_VERSION_CONFLICT",
        409,
      );
      return JSON.parse(previous[0].body) as PlatformRoomSeedReceipt;
    }
    for (const entry of packet.templates)
      assert(
        !rows(
          this.sql,
          "SELECT identity_key FROM platform_room_seed_identities WHERE owner=? AND project=? AND namespace=? AND identity_key=?",
          p.owner_id,
          p.project_id,
          packet.catalogue_id,
          entry.seed_id,
        ).length,
        "PLATFORM_SEED_IDENTITY_EXISTS",
        409,
      );
    let progress = initialPlatformSeedProgress(packet);
    // Register original draft/plan/scope/keys BEFORE any resource writer. All
    // writes remain in the caller's actual same-SQL outer session transaction.
    this.sql.exec(
      "INSERT INTO platform_room_seed_registrations(owner,project,namespace,manifest_version,configuration_hash,packet,progress) VALUES(?,?,?,?,?,?,?)",
      p.owner_id,
      p.project_id,
      packet.catalogue_id,
      version,
      hash(c),
      JSON.stringify(packet),
      JSON.stringify(progress),
    );
    const agents = new Map<string, AgentProfile>(),
      rooms = new Map<string, RoomWorkspace>();
    for (const step of packet.plan.steps) {
      const original = progress.steps.find(
        (entry) => entry.step_id === step.step_id,
      )!;
      progress = beginCreationStep(packet.plan, progress, step.step_id);
      this.sql.exec(
        "UPDATE platform_room_seed_registrations SET progress=? WHERE owner=? AND project=? AND namespace=? AND manifest_version=?",
        JSON.stringify(progress),
        p.owner_id,
        p.project_id,
        packet.catalogue_id,
        version,
      );
      let response: AgentProfile | RoomWorkspace;
      const route = "PLATFORM SEED STEP " + step.step_id;
      if (step.kind === "agent") {
        response = this.workspace.command(
          route,
          original.idempotency_key,
          step.input,
          () => this.workspace.createAgent(step.input),
        );
        agents.set(step.key, response);
      } else if (step.kind === "room") {
        response = this.workspace.command(
          route,
          original.idempotency_key,
          step.input,
          () => this.rooms.create(step.input),
        );
        rooms.set(step.key, response);
      } else {
        const room = rooms.get(step.room_key),
          agent = agents.get(step.agent_key);
        assert(room && agent, "PLATFORM_SEED_DEPENDENCY_REQUIRED", 409);
        const body = {
          expected_revision: room.revision,
          role: step.role,
          agent_id: agent.agent_id,
          expected_agent_version: agent.version,
        };
        response = this.workspace.command(
          route,
          original.idempotency_key,
          body,
          () =>
            this.rooms.assignRole(
              room.room_id,
              body,
              this.workspace.getAgent(agent.agent_id),
            ),
        );
        rooms.set(step.room_key, response);
      }
      progress = recordCreationStepSuccess(
        packet.plan,
        progress,
        step.step_id,
        response,
      );
      this.sql.exec(
        "INSERT INTO platform_room_seed_step_receipts(owner,project,namespace,manifest_version,step_id,original_key,body) VALUES(?,?,?,?,?,?,?)",
        p.owner_id,
        p.project_id,
        packet.catalogue_id,
        version,
        step.step_id,
        original.idempotency_key,
        JSON.stringify(response),
      );
      this.sql.exec(
        "UPDATE platform_room_seed_registrations SET progress=? WHERE owner=? AND project=? AND namespace=? AND manifest_version=?",
        JSON.stringify(progress),
        p.owner_id,
        p.project_id,
        packet.catalogue_id,
        version,
      );
    }
    const registration = {
      catalogue_id: packet.catalogue_id,
      catalogue_version: packet.catalogue_version,
      manifest_digest: packet.manifest_digest,
      plan: packet.plan,
      progress,
    };
    const bindings = completedPlatformSeedBindings(packet, registration),
      createdAt = iso(this.workspace.nowTimestamp());
    const receipt: PlatformRoomSeedReceipt = {
      schema_version: "spawn.platform-room-seed-receipt.v1",
      catalogue_id: packet.catalogue_id,
      catalogue_version: packet.catalogue_version,
      manifest_digest: packet.manifest_digest,
      plan_digest: packet.plan.digest,
      source_artifact_sha256: c.source_artifact_sha256,
      created_at: createdAt,
      identities: [],
      registration,
      activation: "none",
      offers_enabled: false,
    };
    for (const binding of bindings) {
      const template = packet.templates.find(
          (entry) => entry.seed_id === binding.seed_id,
        )!,
        room = this.rooms.get(binding.room_id);
      assert(
        room.linked_tasks.length === 0 &&
          room.artifacts.length === 0 &&
          room.context.length === 0 &&
          room.session === null &&
          this.rooms.listWorkflows(room.room_id).length === 0,
        "PLATFORM_SEED_NOT_IDLE",
        500,
      );
      receipt.identities.push({
        identity_key: binding.seed_id,
        agent_id: binding.private_agent_id,
        agent_version: binding.agent_version,
        room_id: binding.room_id,
        room_revision: binding.room_revision,
        role_id: binding.role_id,
        role: binding.role,
        public_contact_identity: null,
      });
      this.sql.exec(
        "INSERT INTO platform_room_seed_identities(owner,project,namespace,identity_key,template_hash,agent_id,room_id) VALUES(?,?,?,?,?,?,?)",
        p.owner_id,
        p.project_id,
        packet.catalogue_id,
        template.seed_id,
        hash(template),
        binding.private_agent_id,
        binding.room_id,
      );
      if (c.publish_catalogue) {
        const projection: PlatformRoomSeedProjection = {
          room_id: room.room_id,
          name: room.name,
          description: room.description,
          kind: room.kind,
          owned_by: "platform",
          seed_state: "idle",
          state_observed_at: createdAt,
          agents: [],
          tasks: [],
          public_contact: null,
          service: { availability: "unconfigured", customer_price: null },
          provenance: {
            catalogue_id: packet.catalogue_id,
            catalogue_version: packet.catalogue_version,
            seed_id: template.seed_id,
            template_version: template.template_version,
            manifest_digest: packet.manifest_digest,
            plan_digest: packet.plan.digest,
            source_artifact_sha256: c.source_artifact_sha256,
          },
        };
        const publicationId = hash({
          domain: "spawn.platform-room-seed-publication.v1",
          owner: p.owner_id,
          project: p.project_id,
          plan_digest: packet.plan.digest,
          seed_id: template.seed_id,
        });
        this.sql.exec(
          "INSERT INTO platform_room_seed_publications(publication_id,owner,project,manifest_version,projection_hash,body,state) VALUES(?,?,?,?,?,?,'pending')",
          publicationId,
          p.owner_id,
          p.project_id,
          version,
          hash(projection),
          JSON.stringify(projection),
        );
      }
    }
    this.sql.exec(
      "INSERT INTO platform_room_seed_receipts(owner,project,namespace,manifest_version,manifest_hash,operator_hash,body) VALUES(?,?,?,?,?,?,?)",
      p.owner_id,
      p.project_id,
      packet.catalogue_id,
      version,
      hash(c),
      hash(c.operator),
      JSON.stringify(receipt),
    );
    return receipt;
  }
  registeredWithSession(session: unknown) {
    return this.workspace.readWithSession(session, () => {
      const c = this.currentConfiguration();
      const row = rows<{
        configuration_hash: string;
        packet: string;
        progress: string;
      }>(
        this.sql,
        "SELECT configuration_hash,packet,progress FROM platform_room_seed_registrations WHERE owner=? AND project=? AND namespace=? AND manifest_version=?",
        c.operator.owner_id,
        c.operator.project_id,
        c.packet.catalogue_id,
        String(c.packet.catalogue_version),
      )[0];
      if (!row) return null;
      assert(
        row.configuration_hash === hash(c) &&
          hash(JSON.parse(row.packet)) === hash(c.packet),
        "PLATFORM_SEED_VERSION_CONFLICT",
        409,
      );
      return {
        catalogue_id: c.packet.catalogue_id,
        catalogue_version: c.packet.catalogue_version,
        manifest_digest: c.packet.manifest_digest,
        plan: structuredClone(c.packet.plan),
        progress: JSON.parse(
          row.progress,
        ) as PlatformRoomSeedReceipt["registration"]["progress"],
      };
    });
  }
  originalResponseWithSession(
    session: unknown,
    stepId: string,
    key: string,
  ): unknown {
    return this.workspace.readWithSession(session, () => {
      const c = this.currentConfiguration();
      const row = rows<{ original_key: string; body: string }>(
        this.sql,
        "SELECT original_key,body FROM platform_room_seed_step_receipts WHERE owner=? AND project=? AND namespace=? AND manifest_version=? AND step_id=?",
        c.operator.owner_id,
        c.operator.project_id,
        c.packet.catalogue_id,
        String(c.packet.catalogue_version),
        stepId,
      )[0];
      assert(
        row && row.original_key === key,
        "PLATFORM_SEED_ORIGINAL_RECEIPT_REQUIRED",
        404,
      );
      return JSON.parse(row.body);
    });
  }
  /** Private S2 composition input from the actual original registry. Seed
   * completion does not publish contact agents, authorize offers or prices. */
  serviceDefinitionsWithSession(session: unknown) {
    const registered = this.registeredWithSession(session);
    assert(registered, "PLATFORM_SEED_REGISTRATION_REQUIRED", 404);
    return this.workspace.readWithSession(session, () => {
      const c = this.currentConfiguration();
      assert(this.services, "PLATFORM_SERVICE_BINDING_REQUIRED", 503);
      return this.services.bindPlatformSeedServices({
        principal: this.workspace.principal,
        authenticated_seed_scope: platformSeedScope(c.operator),
        packet: c.packet,
        registered,
        publications: {},
        deliverable_checks: {},
      });
    });
  }
  publicationsWithSession(session: unknown): PlatformSeedPublication[] {
    return this.workspace.readWithSession(session, () => {
      const c = this.currentConfiguration();
      return rows<{
        publication_id: string;
        projection_hash: string;
        body: string;
      }>(
        this.sql,
        "SELECT publication_id,projection_hash,body FROM platform_room_seed_publications WHERE owner=? AND project=? AND manifest_version=? AND state='pending' ORDER BY rowid",
        c.operator.owner_id,
        c.operator.project_id,
        String(c.packet.catalogue_version),
      ).map((row) => ({
        publication_id: row.publication_id,
        projection_hash: row.projection_hash,
        projection: JSON.parse(row.body) as PlatformRoomSeedProjection,
      }));
    });
  }
  acknowledgePublicationWithSession(
    session: unknown,
    publicationId: string,
    projectionHash: string,
  ): void {
    this.workspace.readWithSession(session, () => {
      const c = this.currentConfiguration(),
        row = rows<{ projection_hash: string }>(
          this.sql,
          "SELECT projection_hash FROM platform_room_seed_publications WHERE publication_id=? AND owner=? AND project=? AND manifest_version=?",
          publicationId,
          c.operator.owner_id,
          c.operator.project_id,
          String(c.packet.catalogue_version),
        )[0];
      assert(
        row && row.projection_hash === projectionHash,
        "PLATFORM_SEED_PUBLICATION_MISMATCH",
        409,
      );
      this.sql.exec(
        "UPDATE platform_room_seed_publications SET state='delivered' WHERE publication_id=? AND owner=? AND project=?",
        publicationId,
        c.operator.owner_id,
        c.operator.project_id,
      );
      this.currentConfiguration();
    });
  }
}
