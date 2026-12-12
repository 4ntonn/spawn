import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "vitest";
import { activeBullOrders, bullOrderCapacityHeld, indexOpenBullOrders } from "../src/external-work/bull-provider-capacity";
import { requireBaseBullOrderLockIndex } from "../src/external-work/bull-cross-rail-lock";
import { TestSql } from "./sql";

const digest = (n: number) => "0x" + n.toString(16).padStart(64, "0");
function fixture(run: (f: ReturnType<typeof setup>) => void) {
  const dir = mkdtempSync(join(tmpdir(), "bull-cross-rail-capacity-"));
  const sql = new TestSql();
  function reopen() { sql.db.close(); sql.db = new DatabaseSync(join(dir, "orders.sqlite")); }
  function setup() {
    function shared() {
      sql.exec(`CREATE TABLE bull_x402_nonce_journal(
        nonce TEXT PRIMARY KEY, funding_tx TEXT UNIQUE, agreement_id TEXT UNIQUE)`);
      indexOpenBullOrders(sql);
    }
    function candidate(n: number, agreement: string) {
      sql.exec("INSERT INTO bull_x402_nonce_journal VALUES(?,?,?)", "nonce-" + n, digest(n), agreement);
    }
    function terminal(id: string, n: number, seller = "seller", kind: "release" | "refund" = "release", chain = "base", unreviewed = false) {
      const funding_tx = digest(n), agreement_id = String(n);
      const receipt = { transaction_hash: digest(n + 100_000), agreement_id, kind };
      const body = {
        terms: { order_id: id, chain, seller_installation: seller },
        funding_tx, lock: { agreement_id, transaction_hash: funding_tx },
        terminal: receipt, settlement_check: "confirmed",
        status: kind === "refund" ? "refunded" : unreviewed ? "released_unreviewed" : "released",
        ...(unreviewed ? { observed_settlement: { receipt, review_chronology: "unproven" } } : {}),
      };
      sql.exec("INSERT INTO bull_funded_orders VALUES(?,?,?,?,?,?)", id, chain, funding_tx, agreement_id, receipt.transaction_hash, JSON.stringify(body));
    }
    function open(id: string, n: number, seller = "seller") {
      terminal(id, n, seller);
      sql.exec("UPDATE bull_funded_orders SET body=json_set(body,'$.status','settlement_intent','$.settlement_check','credit_unclaimed','$.terminal',NULL),terminal_tx=NULL WHERE order_id=?", id);
    }
    function rows() { return sql.db.prepare("SELECT * FROM bull_funded_orders ORDER BY order_id").all(); }
    function original(id: string) {
      const r = sql.db.prepare("SELECT order_id,chain,funding_tx,agreement_id,body FROM bull_funded_orders WHERE order_id=?").get(id) as {
        order_id: string; chain: string; funding_tx: string | null; agreement_id: string | null; body: string;
      };
      return { r, body: JSON.parse(r.body) };
    }
    return { sql, reopen, shared, candidate, terminal, open, rows, original };
  }
  try {
    reopen();
    sql.exec(`CREATE TABLE bull_funded_orders(order_id TEXT PRIMARY KEY,chain TEXT NOT NULL,
      funding_tx TEXT,agreement_id TEXT,terminal_tx TEXT,body TEXT NOT NULL,
      UNIQUE(chain,funding_tx),UNIQUE(chain,agreement_id),UNIQUE(chain,terminal_tx))`);
    indexOpenBullOrders(sql);
    run(setup());
  } finally { sql.db.close(); rmSync(dir, { recursive: true, force: true }); }
}

it("preserves standalone capacity, including unreviewed terminal release and unclaimed credit", () => fixture(f => {
  f.terminal("done", 1, "seller", "release", "base", true);
  f.open("pending", 2);
  assert.equal(activeBullOrders(f.sql, "seller"), 1);
  assert.equal(bullOrderCapacityHeld(f.sql, "done"), false);
  assert.equal(bullOrderCapacityHeld(f.sql, "pending"), true);
  assert.equal(bullOrderCapacityHeld(f.sql, "missing"), null);
}));

it("retains both kinds of shared collision in terminal slots without double counting open orders", () => fixture(f => {
  f.terminal("hash-held", 1, "seller", "release", "base", true);
  f.terminal("agreement-held", 2, "seller", "refund");
  f.terminal("healthy", 3);
  f.open("pending", 4);
  f.terminal("unrelated", 5, "other");
  f.shared(); f.candidate(1, "99"); f.candidate(90, "2"); f.candidate(4, "98");
  const before = f.rows(), opposite = f.sql.db.prepare("SELECT * FROM bull_x402_nonce_journal ORDER BY nonce").all();
  f.reopen();
  for (const id of ["hash-held", "agreement-held"]) {
    const { r, body } = f.original(id);
    assert.throws(() => requireBaseBullOrderLockIndex(f.sql, r, body), /BULL_CROSS_RAIL_ORIGINAL_LOCK_CONFLICT/);
    assert.equal(bullOrderCapacityHeld(f.sql, id), true, id);
  }
  assert.equal(bullOrderCapacityHeld(f.sql, "healthy"), false);
  assert.equal(bullOrderCapacityHeld(f.sql, "pending"), true);
  assert.equal(activeBullOrders(f.sql, "seller"), 3);
  assert.equal(activeBullOrders(f.sql, "other"), 0);
  assert.deepEqual(f.rows(), before);
  assert.deepEqual(f.sql.db.prepare("SELECT * FROM bull_x402_nonce_journal ORDER BY nonce").all(), opposite);
}));

it("holds terminal originals with hidden or inconsistent indexed locks", () => fixture(f => {
  f.terminal("missing-pin", 1); f.terminal("wrong-pin", 2); f.terminal("healthy", 3);
  f.shared();
  f.sql.exec("UPDATE bull_funded_orders SET funding_tx=NULL WHERE order_id='missing-pin'");
  f.sql.exec("UPDATE bull_funded_orders SET agreement_id='92' WHERE order_id='wrong-pin'");
  const before = f.rows();
  for (const id of ["missing-pin", "wrong-pin"]) {
    const { r, body } = f.original(id);
    assert.throws(() => requireBaseBullOrderLockIndex(f.sql, r, body), /BULL_CROSS_RAIL_LOCK_INDEX_INVALID/);
    assert.equal(bullOrderCapacityHeld(f.sql, id), true);
  }
  assert.equal(activeBullOrders(f.sql, "seller"), 2);
  assert.deepEqual(f.rows(), before);
}));

it("does not release a terminal slot when its original lock is absent or inconsistent", () => fixture(f => {
  f.terminal("missing-lock", 1); f.terminal("wrong-lock", 2); f.terminal("wrong-terminal", 3);
  f.shared();
  f.sql.exec("UPDATE bull_funded_orders SET funding_tx=NULL,agreement_id=NULL,body=json_set(body,'$.funding_tx',NULL,'$.lock',NULL) WHERE order_id='missing-lock'");
  f.sql.exec("UPDATE bull_funded_orders SET body=json_set(body,'$.lock.transaction_hash',?) WHERE order_id='wrong-lock'", digest(89));
  f.sql.exec("UPDATE bull_funded_orders SET body=json_set(body,'$.terminal.agreement_id','93') WHERE order_id='wrong-terminal'");
  for (const id of ["missing-lock", "wrong-lock", "wrong-terminal"]) assert.equal(bullOrderCapacityHeld(f.sql, id), true, id);
  assert.equal(activeBullOrders(f.sql, "seller"), 3);
}));

it("keeps rail denomination/identity boundaries: Base collision is not a Solana collision", () => fixture(f => {
  f.terminal("solana", 1, "seller", "release", "solana");
  f.terminal("base", 1); f.shared(); f.candidate(1, "1");
  assert.equal(bullOrderCapacityHeld(f.sql, "base"), true);
  assert.equal(bullOrderCapacityHeld(f.sql, "solana"), false);
  assert.equal(activeBullOrders(f.sql, "seller"), 1);
  f.sql.exec("UPDATE bull_funded_orders SET funding_tx=NULL WHERE order_id='solana'");
  assert.equal(activeBullOrders(f.sql, "seller"), 2);
}));

it("fails closed on a real shared schema error instead of returning available slots", () => fixture(f => {
  f.terminal("done", 1); f.shared();
  f.sql.exec("ALTER TABLE bull_x402_nonce_journal RENAME COLUMN funding_tx TO unavailable_funding_tx");
  assert.throws(() => activeBullOrders(f.sql, "seller"), /no such column/);
  assert.throws(() => bullOrderCapacityHeld(f.sql, "done"), /no such column/);
}));

it("bounds terminal history checks per seller, not across the network", () => fixture(f => {
  f.shared();
  f.sql.transaction(() => {
    for (let i = 1; i <= 1024; i++) f.terminal("order-" + String(i).padStart(4, "0"), i);
    f.terminal("other", 10000, "other");
  });
  assert.equal(activeBullOrders(f.sql, "seller"), 0);
  f.terminal("overflow", 1025);
  assert.throws(() => activeBullOrders(f.sql, "seller"), /BULL_PROVIDER_CAPACITY_UNVERIFIED/);
  assert.equal(activeBullOrders(f.sql, "other"), 0);
  assert.equal(bullOrderCapacityHeld(f.sql, "overflow"), false);
}));

it("does not report a zero shared capacity when the funded-order table is missing", () => {
  const sql = new TestSql();
  try {
    assert.equal(activeBullOrders(sql, "seller"), 0);
    sql.exec("CREATE TABLE bull_x402_nonce_journal(nonce TEXT PRIMARY KEY,funding_tx TEXT,agreement_id TEXT)");
    assert.throws(() => activeBullOrders(sql, "seller"), /BULL_PROVIDER_CAPACITY_UNVERIFIED/);
  } finally { sql.db.close(); }
});

it("requires the parsed retained terminal state as well as the SQL terminal marker", () => fixture(f => {
  f.terminal("duplicate-state", 1); f.terminal("empty-hash", 2); f.shared();
  // SQLite JSON1 extracts the first duplicate member, JSON.parse the last.
  const row = f.original("duplicate-state").r;
  f.sql.exec("UPDATE bull_funded_orders SET body=? WHERE order_id='duplicate-state'",
    row.body.slice(0, -1) + ',"status":"funded"}');
  f.sql.exec("UPDATE bull_funded_orders SET body=json_set(body,'$.terminal.transaction_hash','') WHERE order_id='empty-hash'");
  assert.equal(bullOrderCapacityHeld(f.sql, "duplicate-state"), true);
  assert.equal(bullOrderCapacityHeld(f.sql, "empty-hash"), true);
  assert.equal(activeBullOrders(f.sql, "seller"), 2);
}));

it("does not add a new JSON expression index to a standalone journal", () => fixture(f => {
  f.terminal("original", 1);
  assert.equal(f.sql.db.prepare("SELECT name FROM sqlite_master WHERE name='bull_terminal_order_slots_by_seller'").get(), undefined);
  // Preserve the existing damaged-row fixture boundary: the old index alone
  // rejects malformed JSON and removing it for a test exposes the raw row.
  assert.throws(() => f.sql.exec("UPDATE bull_funded_orders SET body='{broken' WHERE order_id='original'"));
  f.sql.exec("DROP INDEX bull_open_order_slots_by_seller");
  f.sql.exec("UPDATE bull_funded_orders SET body='{broken' WHERE order_id='original'");
}));

it("requires a mounted shared capacity index and keeps per-original reads available", () => fixture(f => {
  f.terminal("original", 1); f.shared();
  f.sql.exec("DROP INDEX IF EXISTS bull_terminal_order_slots_by_seller");
  assert.throws(() => activeBullOrders(f.sql, "seller"), /BULL_PROVIDER_CAPACITY_UNVERIFIED/);
  assert.equal(bullOrderCapacityHeld(f.sql, "original"), false);
  indexOpenBullOrders(f.sql);
  assert.equal(activeBullOrders(f.sql, "seller"), 0);
}));
