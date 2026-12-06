import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Transaction } from "ethers/transaction";
import { Wallet } from "ethers/wallet";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DomainError, hash } from "../src/common";
import {
  BullBaseAttestationWalletJournal,
  readBullAttestationHold,
} from "../src/external-work/bull-base-attestation-reservation";
import {
  attestationFixture,
  attestationGas as gas,
} from "./bull-base-attestation-fixture";
import { TestSql } from "./sql";

const payer = new Wallet("0x" + "42".repeat(32));
const allow = { allows: () => true };
const cleanup: (() => void)[] = [];

afterEach(() => {
  for (const close of cleanup.splice(0)) close();
  vi.restoreAllMocks();
});

function expectDomainError(fn: () => unknown, code: string, status: number) {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(DomainError);
  expect(caught).toMatchObject({ code, status });
}

async function expectAsyncDomainError(
  fn: () => Promise<unknown>,
  code: string,
  status: number,
) {
  let caught: unknown;
  try {
    await fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(DomainError);
  expect(caught).toMatchObject({ code, status });
}

async function mounted() {
  const initial = attestationFixture();
  const id = initial.terms.order_id;
  const signed = async (step: "approve" | "fund") =>
    Transaction.from(
      await payer.signTransaction(
        Transaction.from(
          initial.journal.read(id, step).request.unsigned_transaction,
        ),
      ),
    );
  const fund = await signed("fund");
  const x = attestationFixture(fund.hash!);
  const dir = mkdtempSync(join(tmpdir(), "bull-attest-guards-"));
  const sql = new TestSql();
  sql.db.close();
  const db = new DatabaseSync(join(dir, "wallet.sqlite"));
  sql.db = db;
  cleanup.push(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const tx = <T>(fn: () => T) => sql.transaction(fn);
  const attest = new BullBaseAttestationWalletJournal(
    sql,
    tx,
    () => x.now * 1000,
  );
  sql.exec(
    "INSERT INTO bull_funded_orders(order_id,chain,body) VALUES(?,?,?)",
    id,
    "base",
    JSON.stringify(x.order),
  );
  sql.exec(
    "INSERT INTO bull_order_work_receipts(order_id,revision,kind,body) VALUES(?,?,?,?)",
    id,
    1,
    "review",
    JSON.stringify(x.order.review),
  );
  for (const step of ["approve", "fund"] as const) {
    const request = x.journal.read(id, step).request;
    const txObj = step === "fund" ? fund : await signed(step);
    sql.exec(
      "INSERT INTO bull_buyer_wallet_requests(order_id,step,sender,nonce,body,gas_bound,signed,tx_hash) VALUES(?,?,?,?,?,?,?,?)",
      id,
      step,
      x.terms.payer,
      txObj.nonce,
      JSON.stringify(request),
      "80100",
      txObj.serialized,
      txObj.hash,
    );
  }
  sql.exec(
    "INSERT INTO bull_attestation_fee_coverage(order_id,funding_request_id) VALUES(?,?)",
    id,
    x.journal.read(id, "fund").request.request_id,
  );
  return { ...x, id, sql, attest };
}

function rewriteRequestBody(
  sql: TestSql,
  orderId: string,
  baseRequest: Record<string, unknown>,
  patch: Record<string, unknown>,
) {
  const { request_id: _old, ...rest } = baseRequest;
  const body = { ...rest, ...patch };
  const next = { ...body, request_id: hash(body) };
  sql.exec(
    "UPDATE bull_attestation_wallet_requests SET body=? WHERE order_id=?",
    JSON.stringify(next),
    orderId,
  );
}

describe("BullBaseAttestationWalletJournal stored bounds and mandate guards", () => {
  it("maps corrupt stored fee bounds, schema, and anchor_block_number to BULL_ATTESTATION_RESERVATION_CORRUPT", async () => {
    const x = await mounted();
    const valid = await x.attest.prepare(x.id, gas, "100", allow, x.rpc);

    // Valid control succeeds.
    expect(readBullAttestationHold(x.sql, x.order)).toMatchObject({
      request_id: valid.request_id,
      buyer_held: 160200n,
      bound: 80100n,
    });

    const corruptCases: Array<[string, Record<string, unknown>]> = [
      ["non-numeric prior_gas_bound_wei", { prior_gas_bound_wei: "corrupt" }],
      ["negative prior_gas_bound_wei", { prior_gas_bound_wei: "-100" }],
      [
        "negative additional_fee_bound_wei yielding negative bound",
        {
          additional_fee_bound_wei: "-90000",
          attestation_gas_bound_wei: "-10000",
        },
      ],
      [
        "mismatched aggregate_gas_bound_wei",
        { aggregate_gas_bound_wei: "999999" },
      ],
      ["wrong schema", { schema: "spawn.wrong.v1" }],
      ["missing anchor_block_number", { anchor_block_number: undefined }],
    ];

    for (const [, patch] of corruptCases) {
      rewriteRequestBody(
        x.sql,
        x.id,
        valid as unknown as Record<string, unknown>,
        patch,
      );
      expectDomainError(
        () => x.attest.read(x.id),
        "BULL_ATTESTATION_RESERVATION_CORRUPT",
        500,
      );
      expectDomainError(
        () => readBullAttestationHold(x.sql, x.order),
        "BULL_ATTESTATION_RESERVATION_CORRUPT",
        500,
      );
    }
  });

  it("rejects null or malformed mandates with BULL_WALLET_MANDATE_REQUIRED before RPC or signing", async () => {
    const x = await mounted();
    for (const badMandate of [null, undefined, {}, { allows: "yes" }]) {
      const rpc = vi.fn(x.rpc);
      await expectAsyncDomainError(
        () =>
          x.attest.prepare(
            x.id,
            gas,
            "100",
            badMandate as unknown as { allows: () => boolean },
            rpc,
          ),
        "BULL_WALLET_MANDATE_REQUIRED",
        409,
      );
      expect(rpc).not.toHaveBeenCalled();
      expect(x.attest.read(x.id)).toBeNull();
    }

    const request = await x.attest.prepare(x.id, gas, "100", allow, x.rpc);
    const signed = await x.arbiter.signTransaction(
      Transaction.from(request.unsigned_transaction),
    );

    for (const badMandate of [null, undefined, {}, { allows: "yes" }]) {
      expectDomainError(
        () =>
          x.attest.acceptSignature(
            x.id,
            signed,
            badMandate as unknown as { allows: () => boolean },
          ),
        "BULL_WALLET_MANDATE_REQUIRED",
        409,
      );
      expect(x.attest.read(x.id)?.transaction_hash).toBeNull();
    }

    // Valid control accepts signature cleanly.
    expect(x.attest.acceptSignature(x.id, signed, allow)).toMatch(
      /^0x[0-9a-f]{64}$/,
    );
  });
});
