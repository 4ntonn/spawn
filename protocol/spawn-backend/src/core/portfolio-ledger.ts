import { z } from "zod";
import { assert, rows, type SqlLike } from "../common";
import type { Principal } from "../contracts";
import {
  backroomManifestSchema,
  sha256Hex,
  type BackroomManifest,
} from "./platform-room-seed-manifest";

type Party = Pick<Principal, "owner_id" | "project_id">;
type Role = "customer" | "seller";
const digest = backroomManifestSchema.shape.manifest_sha256;
const id = z.string().regex(/^[A-Za-z0-9_-]{1,160}$/);
const party = z.object({ owner_id: id, project_id: id });
const partyHash = (actor: Party) =>
  sha256Hex({ domain: "spawn.portfolio.party.v1", ...party.parse(actor) });
const proof = z.strictObject({
  room_id: z.string().regex(/^room_[A-Za-z0-9_-]{1,155}$/),
  manifest_sha256: digest,
  service_id:
    backroomManifestSchema.shape.services.element.shape.service_id.max(160),
  modality: backroomManifestSchema.shape.archetype,
  // Only opaque references, never filenames, URLs, titles, task IDs or briefs.
  specialist_contribution_id: z
    .string()
    .regex(
      /^(?:contribution|specialist|room_artifact|artifact)_(?:[a-f0-9]{32}|[a-f0-9]{64})$/,
    ),
  final_integrated_artifact_id: z
    .string()
    .regex(/^(?:room_)?artifact_(?:[a-f0-9]{32}|[a-f0-9]{64})$/),
  artifact_digest_sha256: digest,
  verification_predicate_passed: z.boolean(),
  verification_receipt_sha256: digest,
  acceptance_receipt_sha256: digest,
  settlement_receipt_sha256: digest,
});
function distinctEvidence(entry: z.infer<typeof proof>) {
  return (
    entry.specialist_contribution_id !== entry.final_integrated_artifact_id &&
    new Set([
      entry.verification_receipt_sha256,
      entry.acceptance_receipt_sha256,
      entry.settlement_receipt_sha256,
    ]).size === 3
  );
}
export const portfolioEntrySchema = proof.extend({ customer: party.strict() });
const incoming = portfolioEntrySchema;
export type PortfolioEntry = z.infer<typeof incoming>;
const retained = proof
  .extend({ customer_hash: digest, seller_hash: digest })
  .refine(
    (entry) =>
      entry.customer_hash !== entry.seller_hash && distinctEvidence(entry),
  );
type RecordBody = z.infer<typeof retained>;
const entryHash = (entry: RecordBody) =>
  sha256Hex({ domain: "spawn.portfolio.entry.v1", entry });
const grantHash = (role: Role, actor: string, entry_sha256: string) =>
  sha256Hex({
    domain: "spawn.portfolio.publication.v1",
    role,
    actor,
    entry_sha256,
  });

export const portfolioItem = proof
  .extend({
    verification_predicate_passed: z.literal(true),
    entry_sha256: digest,
    customer_grant_sha256: digest,
    seller_grant_sha256: digest,
  })
  .refine(distinctEvidence);
export type PortfolioItem = z.infer<typeof portfolioItem>;
export const portfolioLimit = 20;

/** A server-side ledger for reviewed, settled metadata. The delivery authority
 * supplies the original receipt digests and independently authenticated parties
 * within its Workspace transaction. No HTTP command accepts entries or grants.
 * This neither grants access to bytes nor imports historical MP4 consent. */
export class PortfolioLedger {
  private readonly sellerHash: string;
  private readonly sellerOwner: string;
  constructor(
    private readonly sql: SqlLike,
    seller: Party,
  ) {
    this.sellerHash = partyHash(seller);
    this.sellerOwner = seller.owner_id;
  }

  record(input: PortfolioEntry): string {
    const { customer, ...evidence } = incoming.parse(input);
    const entry = {
      ...evidence,
      customer_hash: partyHash(customer),
      seller_hash: this.sellerHash,
    };
    assert(
      customer.owner_id !== this.sellerOwner &&
        entry.verification_predicate_passed &&
        distinctEvidence(entry),
      "PORTFOLIO_PROOF_INVALID",
      422,
    );
    const key = entryHash(entry);
    // A retry cannot change the evidence under an acceptance or restore consent.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS portfolio_entries(
      entry_sha256 TEXT PRIMARY KEY, room_id TEXT NOT NULL, manifest TEXT NOT NULL,
      seller TEXT NOT NULL, customer TEXT NOT NULL, acceptance TEXT NOT NULL UNIQUE,
      body TEXT NOT NULL, customer_grant TEXT, seller_grant TEXT,
      customer_withdrawn INTEGER NOT NULL DEFAULT 0, seller_withdrawn INTEGER NOT NULL DEFAULT 0)`);
    this.sql.exec(
      "CREATE INDEX IF NOT EXISTS portfolio_room ON portfolio_entries(seller,room_id,manifest)",
    );
    this.sql.exec(`CREATE TABLE IF NOT EXISTS portfolio_consent_receipts(
      actor TEXT NOT NULL, request TEXT NOT NULL, digest TEXT NOT NULL,
      PRIMARY KEY(actor,request))`);
    this.sql.exec(
      `INSERT INTO portfolio_entries(entry_sha256,room_id,manifest,seller,customer,acceptance,body)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(acceptance) DO NOTHING`,
      key,
      entry.room_id,
      entry.manifest_sha256,
      entry.seller_hash,
      entry.customer_hash,
      entry.acceptance_receipt_sha256,
      JSON.stringify(entry),
    );
    assert(
      rows(
        this.sql,
        "SELECT 1 FROM portfolio_entries WHERE entry_sha256=? AND acceptance=?",
        key,
        entry.acceptance_receipt_sha256,
      ).length,
      "PORTFOLIO_ENTRY_CONFLICT",
      409,
    );
    return key;
  }

  /** Called inside one seller Workspace transaction, after re-resolving the
   * session. Only Jobs supplies the acceptance hash. Neither party picks a role. */
  ownerCommand(
    actor: Party,
    acceptance: string,
    command:
      | { action: "get" }
      | { action: "grant" | "withdraw"; entry_sha256: string; key: string },
    assertCurrent: (item: z.infer<typeof proof>) => void,
  ) {
    assert(
      rows(
        this.sql,
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='portfolio_entries'",
      ).length,
      "PORTFOLIO_NOT_RECORDED",
      409,
    );
    const read = () =>
      rows<{
        body: string;
        entry_sha256: string;
        customer: string;
        customer_grant: string | null;
        seller_grant: string | null;
        customer_withdrawn: number;
        seller_withdrawn: number;
      }>(
        this.sql,
        "SELECT * FROM portfolio_entries WHERE seller=? AND acceptance=?",
        this.sellerHash,
        acceptance,
      )[0];
    let row = read();
    assert(row, "PORTFOLIO_NOT_RECORDED", 409);
    const record = retained.parse(JSON.parse(row.body));
    const { seller_hash, customer_hash, ...item } = record;
    const key = entryHash(record),
      who = partyHash(actor);
    assert(
      key === row.entry_sha256 &&
        item.acceptance_receipt_sha256 === acceptance &&
        seller_hash === this.sellerHash &&
        customer_hash === row.customer &&
        item.verification_predicate_passed,
      "PORTFOLIO_PROOF_INVALID",
      409,
    );
    const role =
      who === seller_hash
        ? "seller"
        : who === customer_hash
          ? "customer"
          : null;
    assert(role, "EXTERNAL_JOB_NOT_FOUND", 404);
    if (command.action !== "get") {
      assert(command.entry_sha256 === key, "PORTFOLIO_ENTRY_CONFLICT", 409);
      const request = sha256Hex(command.key);
      const digest = sha256Hex({ role, key, action: command.action });
      const [prior] = rows<{ digest: string }>(
        this.sql,
        "SELECT digest FROM portfolio_consent_receipts WHERE actor=? AND request=?",
        who,
        request,
      );
      if (prior) {
        // Return current state. A replay must never restore a withdrawn grant.
        assert(prior.digest === digest, "PORTFOLIO_REPLAY_CONFLICT", 409);
      } else {
        if (command.action === "grant") {
          assertCurrent(item);
          this.grant(actor, role, key);
        } else this.withdraw(actor, role, key);
        this.sql.exec(
          "INSERT INTO portfolio_consent_receipts(actor,request,digest) VALUES(?,?,?)",
          who,
          request,
          digest,
        );
        row = read();
      }
    }
    return {
      role,
      entry_sha256: key,
      item,
      consents: {
        customer:
          !row.customer_withdrawn &&
          row.customer_grant === grantHash("customer", customer_hash, key),
        seller:
          !row.seller_withdrawn &&
          row.seller_grant === grantHash("seller", seller_hash, key),
      },
      withdrawn: {
        customer: !!row.customer_withdrawn,
        seller: !!row.seller_withdrawn,
      },
    };
  }

  grant(actor: Party, role: Role, key: string): string {
    const who = partyHash(actor);
    const receipt = grantHash(role, who, key);
    assert(
      role === "customer" || role === "seller",
      "PORTFOLIO_ROLE_INVALID",
      422,
    );
    const where = `entry_sha256=? AND seller=? AND ${role}=? AND ${role}_withdrawn=0`;
    this.sql.exec(
      `UPDATE portfolio_entries SET ${role}_grant=? WHERE ${where}`,
      receipt,
      key,
      this.sellerHash,
      who,
    );
    assert(
      rows(
        this.sql,
        `SELECT 1 FROM portfolio_entries WHERE ${where} AND ${role}_grant=?`,
        key,
        this.sellerHash,
        who,
        receipt,
      ).length,
      "PORTFOLIO_GRANT_DENIED",
      403,
    );
    return receipt;
  }

  withdraw(actor: Party, role: Role, key: string): void {
    assert(
      role === "customer" || role === "seller",
      "PORTFOLIO_ROLE_INVALID",
      422,
    );
    const who = partyHash(actor);
    const where = `entry_sha256=? AND seller=? AND ${role}=?`;
    this.sql.exec(
      `UPDATE portfolio_entries SET ${role}_withdrawn=1 WHERE ${where}`,
      key,
      this.sellerHash,
      who,
    );
    assert(
      rows(
        this.sql,
        `SELECT 1 FROM portfolio_entries WHERE ${where} AND ${role}_withdrawn=1`,
        key,
        this.sellerHash,
        who,
      ).length,
      "PORTFOLIO_WITHDRAWAL_DENIED",
      403,
    );
  }
}

/** Metadata only. The caller must independently check current room publication
 * in this same synchronous read. A new or legacy workspace stays untouched. */
export function readVerifiedPortfolio(
  sql: SqlLike,
  seller: Party,
  roomId: string,
  manifest: BackroomManifest,
): PortfolioItem[] {
  if (
    !rows(
      sql,
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='portfolio_entries'",
    ).length
  )
    return [];
  const sellerHash = partyHash(seller);
  const candidates = rows<{
    entry_sha256: string;
    body: string;
    customer: string;
    acceptance: string;
    customer_grant: string;
    seller_grant: string;
  }>(
    sql,
    `SELECT entry_sha256,body,customer,acceptance,customer_grant,seller_grant FROM portfolio_entries
     WHERE seller=? AND room_id=? AND manifest=? AND customer_grant IS NOT NULL AND seller_grant IS NOT NULL
       AND customer_withdrawn=0 AND seller_withdrawn=0 AND CASE WHEN json_valid(body) THEN json_extract(body,'$.verification_predicate_passed') END=1
     ORDER BY rowid DESC LIMIT ?`,
    sellerHash,
    roomId,
    manifest.manifest_sha256,
    portfolioLimit,
  );
  const items: PortfolioItem[] = [];
  for (const row of candidates) {
    const parsed = retained.safeParse(JSON.parse(row.body));
    if (!parsed.success) continue;
    const { seller_hash, customer_hash, ...item } = parsed.data;
    if (
      !item.verification_predicate_passed ||
      item.room_id !== roomId ||
      item.manifest_sha256 !== manifest.manifest_sha256 ||
      item.modality !== manifest.archetype ||
      !manifest.services.some((s) => s.service_id === item.service_id) ||
      seller_hash !== sellerHash ||
      customer_hash !== row.customer ||
      item.acceptance_receipt_sha256 !== row.acceptance ||
      entryHash(parsed.data) !== row.entry_sha256 ||
      grantHash("customer", customer_hash, row.entry_sha256) !==
        row.customer_grant ||
      grantHash("seller", seller_hash, row.entry_sha256) !== row.seller_grant
    )
      continue;
    items.push(
      portfolioItem.parse({
        ...item,
        entry_sha256: row.entry_sha256,
        customer_grant_sha256: row.customer_grant,
        seller_grant_sha256: row.seller_grant,
      }),
    );
  }
  return items;
}
