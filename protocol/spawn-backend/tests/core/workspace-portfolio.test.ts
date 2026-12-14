import { afterEach, describe, expect, it } from "vitest";
import catalogue from "../../../catalogue/backroom-manifests.v1.json";
import { assert, rows } from "../../src/common";
import { WorkspaceSessionFence, type CoreSessionBinding } from "../../src/session-fence";
import { parseBackroomCatalogue } from "../../src/core/platform-room-seed-manifest";
import { PortfolioLedger, readVerifiedPortfolio } from "../../src/core/portfolio-ledger";
import { workspacePortfolio } from "../../src/core/workspace-portfolio";
import { TestSql } from "../sql";

const databases: TestSql[] = [];
afterEach(() => databases.splice(0).forEach(sql => sql.db.close()));
function fixture() {
  const sql = new TestSql(); databases.push(sql);
  const seller = { owner_id: "fixture_seller", project_id: "fixture_seller_project" };
  const customer = { owner_id: "fixture_customer", project_id: "fixture_customer_project" };
  const manifest = parseBackroomCatalogue(catalogue).manifests.find(m => m.room_id === "INDEX-09")!;
  const room = { room_id: "room_fixture_portfolio", ...seller, kind: manifest.archetype,
    visibility: "public", name: manifest.room_id };
  sql.exec("CREATE TABLE room_workspaces(room_id TEXT PRIMARY KEY,owner TEXT,project TEXT,body TEXT)");
  sql.exec("INSERT INTO room_workspaces VALUES(?,?,?,?)", room.room_id, seller.owner_id,
    seller.project_id, JSON.stringify(room));
  sql.exec("CREATE TABLE commands(route TEXT,key TEXT,body_hash TEXT,result TEXT)");
  sql.exec("CREATE TABLE platform_room_seed_identities(owner TEXT,project TEXT,room_id TEXT,template_hash TEXT)");
  sql.exec("INSERT INTO platform_room_seed_identities VALUES(?,?,?,?)", seller.owner_id,
    seller.project_id, room.room_id, "sha256:" + manifest.definition_sha256);
  const now = Date.now();
  const binding = (scope: typeof seller, ref: string): CoreSessionBinding => ({
    scope, session_ref: ref, session_epoch: 1, expires_at_ms: now + 60_000,
  });
  const sellerSession = binding(seller, "fixture_seller_session");
  const customerSession = binding(customer, "fixture_customer_session");
  const fence = new WorkspaceSessionFence(sql);
  fence.install({ enrollment_version: "spawn.session-enrollment.v1", activation_id: "fixture_activation",
    binding: sellerSession }, seller, now);
  const facts = {
    customer, room_id: room.room_id, manifest_sha256: manifest.manifest_sha256,
    service_id: manifest.services[0].service_id,
    specialist_contribution_id: "contribution_" + "1".repeat(32),
    final_integrated_artifact_id: "artifact_" + "2".repeat(32),
    artifact_digest_sha256: "3".repeat(64), verification_predicate_passed: true as const,
    verification_receipt_sha256: "4".repeat(64), acceptance_receipt_sha256: "5".repeat(64),
    settlement_receipt_sha256: "6".repeat(64),
  };
  let sourceCalls = 0;
  const host = {
    sql, transaction: <T>(work: () => T) => sql.transaction(work), enabled: true,
    isSellerWorkspace: (party: typeof seller) => party.owner_id === seller.owner_id && party.project_id === seller.project_id,
    authorize: async (value: unknown) => {
      assert(value === sellerSession || value === customerSession, "UNAUTHENTICATED", 401);
      return value === sellerSession ? seller : customer;
    },
    source: async (target: { seller: typeof seller; job_id: string }) => {
      assert(target.job_id === "fixture_job" && target.seller.owner_id === seller.owner_id &&
        target.seller.project_id === seller.project_id, "SOURCE_JOB_NOT_FOUND", 404);
      sourceCalls++;
      return structuredClone(facts);
    },
  };
  const record = () => workspacePortfolio({ action: "record", seller, job_id: "fixture_job" }, host);
  const consent = (session: CoreSessionBinding, entry: string, action: "grant" | "withdraw", key: string) =>
    workspacePortfolio({ action: "owner", seller, session, acceptance: facts.acceptance_receipt_sha256,
      command: { action, key, entry_sha256: entry } }, host);
  const read = () => readVerifiedPortfolio(sql, seller, room.room_id, manifest);
  return { sql, seller, customer, sellerSession, customerSession, fence, manifest, room, facts,
    host, record, consent, read, sourceCalls: () => sourceCalls };
}

describe("portable Workspace portfolio authority", () => {
  it("resolves original settlement facts and requires both authenticated parties; replay cannot restore withdrawn consent", async () => {
    const f = fixture();
    const entry = await f.record();
    expect(typeof entry).toBe("string");
    expect(f.sourceCalls()).toBe(1);
    expect(f.read()).toEqual([]);
    await f.consent(f.sellerSession, entry as string, "grant", "seller-grant");
    expect(f.read()).toEqual([]);
    await f.consent(f.customerSession, entry as string, "grant", "customer-grant");
    expect(f.read()).toHaveLength(1);
    expect(JSON.stringify(f.read())).not.toMatch(/fixture_seller|fixture_customer|owner_id|project_id/);
    await f.consent(f.customerSession, entry as string, "withdraw", "customer-withdraw");
    await f.consent(f.customerSession, entry as string, "grant", "customer-grant");
    expect(await f.record()).toBe(entry);
    expect(f.read()).toEqual([]);
  });

  it("fails a source substitution within the transaction and rejects caller supplied evidence", async () => {
    const f = fixture();
    f.facts.service_id = "unregistered-service";
    await expect(f.record()).rejects.toThrow("PORTFOLIO_SERVICE_MISMATCH");
    expect(rows(f.sql, "SELECT 1 FROM sqlite_master WHERE name='portfolio_entries'")).toEqual([]);
    await expect(workspacePortfolio({ action: "record", seller: f.seller, job_id: "fixture_job",
      facts: { ...f.facts, verification_predicate_passed: true } }, f.host)).rejects.toThrow();
    expect(f.sourceCalls()).toBe(1);
    await expect(workspacePortfolio({ action: "record", seller: { ...f.seller, project_id: "other" },
      job_id: "fixture_job" }, f.host)).rejects.toThrow("NOT_FOUND");
  });

  it("refuses a failed verification without occupying the acceptance receipt", () => {
    const f = fixture();
    const ledger = new PortfolioLedger(f.sql, f.seller);
    expect(() => ledger.record({
      ...f.facts,
      verification_predicate_passed: false,
    })).toThrowError("PORTFOLIO_PROOF_INVALID");
    const entry = ledger.record(f.facts);
    expect(ledger.record(f.facts)).toBe(entry);
  });

  it("rechecks seller session revocation and current public visibility at grant time", async () => {
    const f = fixture();
    const entry = await f.record() as string;
    f.room.visibility = "private";
    f.sql.exec("UPDATE room_workspaces SET body=?", JSON.stringify(f.room));
    await expect(f.consent(f.customerSession, entry, "grant", "hidden-grant")).rejects.toThrow("PORTFOLIO_SERVICE_MISMATCH");
    f.room.visibility = "public";
    f.sql.exec("UPDATE room_workspaces SET body=?", JSON.stringify(f.room));
    f.fence.revoke({ revocation_version: "spawn.session-revocation.v1", revocation_id: "fixture_revocation",
      binding: f.sellerSession, successor_epoch: 2 }, f.seller);
    await expect(f.consent(f.sellerSession, entry, "grant", "revoked-grant")).rejects.toThrow();
    expect(f.read()).toEqual([]);
    expect(rows(f.sql, "SELECT * FROM portfolio_consent_receipts")).toEqual([]);
  });
});
