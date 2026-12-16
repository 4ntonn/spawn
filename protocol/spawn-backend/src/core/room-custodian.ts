import { z } from "zod";
import catalogue from "../../../catalogue/backroom-manifests.v1.json";
import { discoveryDefinitionVersion } from "../../../src/features/backrooms/discovery/catalog";
import { assert, canonical, hash, hasVisibleLabel, rows, type SqlLike } from "../common";
import type { Principal } from "../contracts";
import { jsonBody } from "./bounded-json-body";
import { readPublicBackroomDirectory } from "../public-backroom-reader";
import type { RoomWorkspace } from "../room-contracts";
import { platformSeedScope } from "./platform-room-seed-contracts";
import {
  backroomManifestSchema,
  parseBackroomCatalogue,
  sha256Hex,
  type BackroomManifest,
} from "./platform-room-seed-manifest";
import {
  portfolioItem,
  portfolioLimit,
  readVerifiedPortfolio,
} from "./portfolio-ledger";

let verified: ReturnType<typeof parseBackroomCatalogue> | undefined;
function catalogueSource() {
  return (verified ??= parseBackroomCatalogue(catalogue));
}

export function custodianManifest(digest: string) {
  // The parsed catalogue is cached for the isolate's lifetime, so hand out
  // a copy: a caller mutating the returned manifest must not rewrite the
  // verified catalogue every later reader sees (seededCapability and
  // resolveForkManifest already clone for the same reason).
  const manifest = catalogueSource().manifests.find(
    (m) => m.manifest_sha256 === digest,
  );
  return manifest ? structuredClone(manifest) : undefined;
}

export const custodianRoomId = z
  .string()
  .regex(/^(?:room_[A-Za-z0-9_-]{1,155}|backrooms_main)$/);
const snapshotSchema = z.strictObject({
  room_id: custodianRoomId,
  manifest_sha256: backroomManifestSchema.shape.manifest_sha256,
  portfolio: z.array(portfolioItem).max(portfolioLimit),
});
type Snapshot = z.infer<typeof snapshotSchema>;

type RoomOwner = Pick<Principal, "owner_id" | "project_id">;

/** A companion may declare a catalogue capability only on the authority of
 * this Workspace's scoped T01 command. Keep private IDs inside SQLite and
 * verify the entire campus receipt. No legacy or display-name fallback. */
export function seededCapability(
  sql: SqlLike,
  owner: RoomOwner,
  digest: string,
): BackroomManifest | null {
  const manifest = custodianManifest(digest);
  if (
    !manifest ||
    !rows(
      sql,
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='commands'",
    ).length
  )
    return null;
  const { campus_id } = manifest;
  const source = catalogueSource();
  const campus = source.manifests.filter((m) => m.campus_id === campus_id);
  const key = hash({ scope: platformSeedScope(owner), campus_id });
  const receipts = rows<{
    key: string;
    body_hash: string;
    header: string;
    identities: string;
    total: number;
    bound: number;
  }>(
    sql,
    `SELECT c.key, c.body_hash, json_remove(c.result,'$.identities') AS header,
       json_array_length(c.result,'$.identities') AS total,
       (SELECT json_group_array(json_remove(i.value,'$.workspace_room_id'))
        FROM json_each(c.result,'$.identities') i WHERE i.type='object') AS identities,
       (SELECT count(DISTINCT json_extract(i.value,'$.workspace_room_id'))
        FROM json_each(c.result,'$.identities') i
        WHERE i.type='object' AND length(json_extract(i.value,'$.workspace_room_id'))=37
          AND substr(json_extract(i.value,'$.workspace_room_id'),1,5)='room_'
          AND substr(json_extract(i.value,'$.workspace_room_id'),6) NOT GLOB '*[^0-9a-f]*') AS bound
     FROM commands c
     WHERE c.route='PLATFORM SEED CONSTELLATION v1'
       AND json_valid(c.result) AND json_type(c.result,'$.identities')='array'
       AND (c.key=? OR EXISTS (SELECT 1 FROM json_each(c.result,'$.identities') i
          WHERE i.type='object' AND json_extract(i.value,'$.manifest_sha256')=?)) LIMIT 2`,
    key,
    digest,
  );
  if (receipts.length !== 1) return null;
  const r = receipts[0];
  if (
    r.key !== key ||
    !/^sha256:[a-f0-9]{64}$/.test(r.body_hash) ||
    r.total !== campus.length ||
    r.bound !== campus.length
  )
    return null;
  const expected = {
    campus_id,
    registry_sha256: source.registry_sha256,
    automatic_runs: false,
    offers_enabled: false,
  };
  const identities = campus.map(({ room_id, site, manifest_sha256 }) => ({
    room_id,
    site,
    manifest_sha256,
  }));
  return canonical(JSON.parse(r.header)) === canonical(expected) &&
    canonical(JSON.parse(r.identities)) === canonical(identities)
    ? structuredClone(manifest)
    : null;
}

// In a campus seed the new workspace ID differs from the historical native
// target. Only the original, scoped T01 receipt can attest that association.
function seededManifest(sql: SqlLike, owner: RoomOwner, id: string) {
  const source = catalogueSource();
  const bindings = rows<{
    key: string;
    campus: string;
    registry: string;
    room: string;
    site: string;
    digest: string;
  }>(
    sql,
    `SELECT c.key, json_extract(c.result,'$.campus_id') AS campus,
       json_extract(c.result,'$.registry_sha256') AS registry,
       json_extract(i.value,'$.room_id') AS room, json_extract(i.value,'$.site') AS site,
       json_extract(i.value,'$.manifest_sha256') AS digest
     FROM commands c, json_each(c.result,'$.identities') i
     WHERE c.route='PLATFORM SEED CONSTELLATION v1' AND json_extract(i.value,'$.workspace_room_id')=? LIMIT 2`,
    id,
  );
  if (!bindings.length) {
    // Older six-room installations also have immutable per-operator template
    // bindings. A room with a copied display name has no such record.
    if (
      !rows(
        sql,
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='platform_room_seed_identities'",
      ).length
    )
      return;
    const records = rows<{ template_hash: string }>(
      sql,
      "SELECT template_hash FROM platform_room_seed_identities WHERE owner=? AND project=? AND room_id=? LIMIT 2",
      owner.owner_id,
      owner.project_id,
      id,
    );
    if (records.length !== 1) return;
    return source.manifests.find(
      (m) =>
        m.source_kind === "nativeTarget" &&
        m.definition_sha256 &&
        "sha256:" + m.definition_sha256 === records[0].template_hash,
    );
  }
  if (bindings.length !== 1) return;
  const b = bindings[0];
  if (
    b.key !== hash({ scope: platformSeedScope(owner), campus_id: b.campus }) ||
    b.registry !== source.registry_sha256
  )
    return;
  return source.manifests.find(
    (m) =>
      m.room_id === b.room &&
      m.site === b.site &&
      m.campus_id === b.campus &&
      m.manifest_sha256 === b.digest,
  );
}

/** This receives an already authorized room. No name, description, user
 * content, availability claim or unverified output is an authority source. */
function workspaceManifest(
  sql: SqlLike,
  owner: RoomOwner,
  room: RoomWorkspace,
): BackroomManifest | null {
  if (
    room.project_id !== owner.project_id ||
    ("owner_id" in room && room.owner_id !== owner.owner_id) ||
    (room.visibility !== "public" && room.visibility !== "private")
  )
    return null;
  const { manifests } = catalogueSource();
  const plan = room.discovery;
  const m = plan
    ? manifests.find(
        (candidate) =>
          candidate.source_kind === "blueprint" &&
          candidate.room_id === plan.templateId &&
          plan.definitionVersion === discoveryDefinitionVersion &&
          plan.definitionHash === "sha256:" + candidate.definition_sha256,
      )
    : (manifests.find(
        (candidate) => candidate.native_target_room_id === room.room_id,
      ) ?? seededManifest(sql, owner, room.room_id));
  if (
    !m ||
    m.archetype !== room.kind ||
    (m.source_kind === "blueprint" && !plan)
  )
    return null;
  return m;
}

/** Resolve the seller's actual local room before accepting a portfolio review.
 * Uses the same bindings as the Custodian, without reading other deliveries. */
export function deliveryManifest(
  sql: SqlLike,
  seller: RoomOwner,
  roomId: string,
  requirePublic = false,
) {
  const [row] = rows<{ body: string }>(
    sql,
    "SELECT body FROM room_workspaces WHERE room_id=? AND owner=? AND project=?",
    roomId,
    seller.owner_id,
    seller.project_id,
  );
  const room: RoomWorkspace | undefined = row && JSON.parse(row.body);
  const manifest =
    room?.room_id === roomId &&
    !room.privacy &&
    (!requirePublic || room.visibility === "public")
      ? workspaceManifest(sql, seller, room)
      : null;
  // Same cached-catalogue copy as custodianManifest: the manifest a caller
  // receives must not alias the isolate's verified catalogue.
  return manifest ? structuredClone(manifest) : null;
}

export function workspaceCustodian(
  sql: SqlLike,
  owner: Principal,
  room: RoomWorkspace,
): Snapshot | null {
  const m = workspaceManifest(sql, owner, room);
  if (!m) return null;
  return {
    room_id: room.room_id,
    manifest_sha256: m.manifest_sha256,
    portfolio:
      room.visibility === "public" && !room.privacy
        ? readVerifiedPortfolio(sql, owner, room.room_id, m)
        : [],
  };
}

export function publishedCustodian(
  sql: SqlLike,
  principal: Principal,
  id: string,
) {
  const [row] = rows<{ body: string }>(
    sql,
    "SELECT body FROM room_workspaces WHERE room_id=? AND owner=? AND project=?",
    id,
    principal.owner_id,
    principal.project_id,
  );
  if (!row) return null;
  const room = JSON.parse(row.body) as RoomWorkspace;
  return room.room_id === id && room.visibility === "public" && !room.privacy
    ? workspaceCustodian(sql, principal, room)
    : null;
}

/** A settlement can enter reconciliation after consent. Ask Jobs once for
 * this page, then re-read local visibility and withdrawals after the await.
 * A missing authority suppresses evidence without hiding the declared offer. */
export async function currentCustodian(
  owner: RoomOwner,
  read: () => Snapshot | null,
  confirm: (query: {
    seller: RoomOwner;
    room_id: string;
    acceptances: string[];
  }) => Promise<unknown>,
): Promise<Snapshot | null> {
  const first = read();
  if (!first?.portfolio.length) return first;
  const eligible = new Set<string>();
  try {
    const result = await confirm({
      seller: { owner_id: owner.owner_id, project_id: owner.project_id },
      room_id: first.room_id,
      acceptances: first.portfolio.map((p) => p.acceptance_receipt_sha256),
    });
    const keys = z
      .array(portfolioItem.shape.entry_sha256)
      .max(portfolioLimit)
      .parse(result);
    for (const item of first.portfolio)
      if (keys.includes(item.entry_sha256)) eligible.add(item.entry_sha256);
  } catch {
    // Never return stale eligibility when the independent read fails.
  }
  const latest = read();
  return (
    latest && {
      ...latest,
      portfolio: latest.portfolio.filter((item) =>
        eligible.has(item.entry_sha256),
      ),
    }
  );
}

// Reuse the directory's current publication, revision and withdrawal checks.
// Separate the additional proof before handing the original strict projection
// to the directory. Platform approval covers catalogue metadata only.
export async function custodianDirectory(
  input: unknown,
  authority: Parameters<typeof readPublicBackroomDirectory>[1],
) {
  return (await custodianPublication(input, authority))?.snapshot ?? null;
}

// Keep the verified publication even when this room has no declared service.
// Neither an imported display name nor a catalogue definition proves visibility.
export async function custodianPublication(
  input: unknown,
  authority: Parameters<typeof readPublicBackroomDirectory>[1],
) {
  let snapshot: unknown = null;
  const view = await readPublicBackroomDirectory(input, {
    ...authority,
    async readOwned(owner, id) {
      const proof = await authority.readOwned(owner, id);
      if (proof === null) return null;
      const { snapshot: observed, ...publication } = z
        .strictObject({
          revision: z.int().positive(),
          projection: z.unknown(),
          snapshot: snapshotSchema.nullable(),
        })
        .parse(proof);
      snapshot = observed;
      return publication;
    },
  });
  if (!view) return null;
  if (view.source === "published_room") return { view, snapshot };
  // The directory has verified the original platform template and registration.
  const { room_id } = view.room;
  const template = authority.configuration.packet.templates.find(
    (t) => t.name === view.room.name,
  );
  const m = catalogueSource().manifests.find((candidate) =>
    view.source === "community_lobby"
      ? room_id === "backrooms_main" && candidate.room_id === "The Backrooms"
      : template &&
        candidate.source_kind === "nativeTarget" &&
        candidate.room_id === template.name &&
        candidate.definition_sha256 === sha256Hex(template),
  );
  return {
    view,
    snapshot: m ? { room_id, manifest_sha256: m.manifest_sha256, portfolio: [] } : null,
  };
}

export const custodianQuestionSchema = z.strictObject({
  question: z.string().trim().min(1).max(1024).refine(hasVisibleLabel, "Question must contain visible text"),
  service_id: backroomManifestSchema.shape.services.element.shape.service_id
    .max(160)
    .optional(),
});
export async function custodianQuestion(request: Request) {
  const parsed = custodianQuestionSchema.safeParse(await jsonBody(request));
  assert(parsed.success, "INVALID_BODY", 422);
  return parsed.data;
}

function serviceFacts(service: BackroomManifest["services"][number]) {
  return {
    service_id: service.service_id,
    title: service.title,
    required_inputs: [...service.required_inputs_schema.required],
    permitted_outputs_and_rights: {
      outputs: [...service.permitted_outputs_and_rights.outputs],
      rights_scope: service.permitted_outputs_and_rights.rights_scope,
    },
    expected_turnaround_sec: service.expected_turnaround_sec,
    base_price_micro_usd: service.base_price_micro_usd,
    terms: "planning_defaults",
    currency: service.currency,
    verification_predicate: {
      type: service.verification_predicate.type,
      acceptance: service.verification_predicate.acceptance,
      required_stage_ids: [
        ...service.verification_predicate.required_stage_ids,
      ],
    },
  };
}
const authority = {
  authorizes_charge: false,
  authorizes_admission: false,
  authorizes_approval: false,
} as const;

/** Selection is the only influence of visitor text. It never becomes a prompt,
 * command, receipt, amount, link, citation or part of the response. */
export function custodianView(
  roomId: string,
  raw: unknown,
  input?: z.infer<typeof custodianQuestionSchema>,
) {
  assert(raw != null, "CUSTODIAN_NOT_FOUND", 404);
  const parsed = snapshotSchema.safeParse(raw);
  assert(
    parsed.success && parsed.data.room_id === roomId,
    "CUSTODIAN_UNAVAILABLE",
    503,
  );
  const { manifest_sha256, portfolio } = parsed.data;
  const manifest = custodianManifest(manifest_sha256);
  assert(
    manifest &&
      portfolio.every(
        (p) =>
          p.room_id === roomId &&
          p.manifest_sha256 === manifest_sha256 &&
          p.modality === manifest.archetype &&
          manifest.services.some((s) => s.service_id === p.service_id),
      ),
    "CUSTODIAN_UNAVAILABLE",
    503,
  );
  const services = manifest.services.map(serviceFacts);
  const selected = input?.service_id
    ? services.find((s) => s.service_id === input.service_id)
    : services[0];
  assert(selected, "CUSTODIAN_SERVICE_NOT_FOUND", 404);
  const receipt_hashes = portfolio
    .filter((p) => p.service_id === selected.service_id)
    .flatMap((p) => [
      p.verification_receipt_sha256,
      p.acceptance_receipt_sha256,
      p.settlement_receipt_sha256,
      p.customer_grant_sha256,
      p.seller_grant_sha256,
    ]);
  const skills = manifest.skills.map(({ skill_id, version, service_id }) => ({
    skill_id,
    version,
    service_id,
  }));
  const question = input?.question;
  const estimate =
    question &&
    /\b(estimates?|quot(?:e|es|ation)|pricing|prices?|costs?|budget|how much|usdc|turnaround|how long|delivery time)\b/i.test(
      question,
    );
  const draft_estimate = estimate
    ? {
        service_id: selected.service_id,
        base_price_micro_usd: selected.base_price_micro_usd,
        currency: selected.currency,
        expected_turnaround_sec: selected.expected_turnaround_sec,
        terms: selected.terms,
        binding: false,
        quote_required: true,
        ...authority,
        manifest_sha256,
        receipt_hashes,
      }
    : null;
  let answer: string | null = null;
  if (question) {
    if (estimate) {
      const base = BigInt(selected.base_price_micro_usd);
      const amount =
        base / 1000000n + "." + (base % 1000000n).toString().padStart(6, "0");
      answer = `The planning defaults for ${selected.title} are ${amount} USDC and ${selected.expected_turnaround_sec} seconds. A separate quote is required.`;
    } else if (
      /\b(portfolio|evidence|examples?|verified|receipts?|past work)\b/i.test(
        question,
      )
    ) {
      answer = receipt_hashes.length
        ? "Verified work for this service is listed with its receipts."
        : "No verified work is published for this service.";
    } else if (
      /\b(skills?|services?|offers?|capabilities|what can you do)\b/i.test(
        question,
      )
    ) {
      answer = [
        selected.title,
        ...skills
          .filter((s) => s.service_id === selected.service_id)
          .map((s) => s.skill_id),
      ].join(" · ");
    } else
      answer =
        "This Custodian can describe listed services, skills, pricing and verified public work. It cannot spend, admit work or approve requests.";
  }
  return {
    schema_version: "spawn.room-custodian.v1",
    room_id: roomId,
    manifest_sha256,
    custodian: { name: manifest.custodian.name },
    services,
    skills,
    portfolio,
    answer,
    draft_estimate,
    citations: { manifest_sha256, receipt_hashes },
    ...authority,
  };
}
