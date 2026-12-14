import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { TestSql } from "./sql";
import { describe, expect, it, vi } from "vitest";
import {
  observeBaseBullSettlement,
  observeBaseBullAttestedOpen,
  observeBaseBullExclusiveCreditHistory,
  verifyBaseBullCreditClaim,
  verifyBaseBullFunding,
  verifyBaseBullSettlement,
  type BullBaseRpc,
} from "../src/external-work/bull-base-funding";

const address = (byte: string) => "0x" + byte.repeat(20);
const digest = (byte: string) => "0x" + byte.repeat(32);
const word = (value: string | number) =>
  BigInt(value).toString(16).padStart(64, "0");
const encode = (...words: (string | number)[]) =>
  "0x" + words.map(word).join("");
const eventTopic =
  "0x2fb6abb752f03c515bec9dcf9ac7f931bb63cdf1d23d2b1db65811034e38c7d0";
const transferTopic =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const tx = digest("aa"),
  blockHash = digest("bb"),
  headHash = digest("cc");
const terms = {
  chain: "base",
  contract: "0x6d2497add067d06490b6d9ed2a1f80710b4ec404",
  token: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  payer: address("11"),
  payee: address("22"),
  arbiter: address("33"),
  amount_micro: "4000001",
  terms_hash: digest("44"),
  expires_at_seconds: 4102444800,
} as const;

function fixture(expectedStateHash = headHash) {
  const log = { transactionHash: tx, blockHash, removed: false };
  const id = 6;
  const state = {
    receipt: {
      transactionHash: tx,
      status: "0x1",
      blockHash,
      blockNumber: "0x10",
      transactionIndex: "0x0",
      from: terms.payer,
      to: terms.contract,
      logs: [
        {
          ...log,
          address: terms.token,
          topics: [transferTopic, encode(terms.payer), encode(terms.contract)],
          data: encode(terms.amount_micro),
        },
        {
          ...log,
          address: terms.contract,
          topics: [
            eventTopic,
            encode(id),
            encode(terms.payer),
            encode(terms.payee),
          ],
          data: encode(
            terms.token,
            terms.amount_micro,
            terms.expires_at_seconds,
            terms.terms_hash,
          ),
        },
      ],
    },
    canonical: {
      number: "0x10",
      hash: blockHash,
      timestamp: "0x1000",
      transactions: [tx],
    },
    finalized: { number: "0x12", hash: digest("dd"), timestamp: "0x1002" },
    head: { number: "0x14", hash: headHash, timestamp: "0x1004" },
    chainId: "0x2105",
    agreement: encode(
      terms.payer,
      terms.payee,
      terms.token,
      terms.amount_micro,
      terms.expires_at_seconds,
      1,
      terms.terms_hash,
    ),
    conditions: encode(32, 1, 32, 1, terms.arbiter, 128, 0, 0),
    attestation: encode(0),
  };
  const rpc: BullBaseRpc = vi.fn(async (method, params) => {
    if (method === "eth_chainId") return state.chainId;
    if (method === "eth_getTransactionReceipt" && params[0] === tx)
      return state.receipt;
    if (method === "eth_getBlockByNumber" && params[1] === false) {
      if (params[0] === "latest") return state.head;
      if (params[0] === "finalized") return state.finalized;
      if (params[0] === "0x10") return state.canonical;
    }
    if (method === "eth_call") {
      expect(params[1]).toEqual({
        blockHash: expectedStateHash,
        requireCanonical: true,
      });
      const call = params[0] as { to: string; data: string };
      expect(call.to).toBe(terms.contract);
      if (call.data === "0xd5a7420d" + word(id)) return state.agreement;
      if (call.data === "0x3c5da3e1" + word(id)) return state.conditions;
      if (call.data === "0x1845a4af" + word(id) + word(0))
        return state.attestation;
    }
    throw new Error("unexpected RPC query");
  });
  return { state, rpc };
}

describe("independent Base v5 arbiter-escrow admission", () => {
  it("ties one finalized USDC debit to one original agreement and its current sole arbiter", async () => {
    const { rpc } = fixture();
    await expect(verifyBaseBullFunding(terms, tx, rpc)).resolves.toEqual({
      agreement_id: "6",
      transaction_hash: tx,
      block_hash: blockHash,
      block_number: 16,
    });
  });
  it("leaves missing, not-yet-finalized and reorged transactions unresolved", async () => {
    const { rpc, state } = fixture();
    const missing: BullBaseRpc = (method, args) =>
      method === "eth_getTransactionReceipt"
        ? Promise.resolve(null)
        : rpc(method, args);
    await expect(verifyBaseBullFunding(terms, tx, missing)).resolves.toBeNull();
    state.finalized.number = "0xf";
    await expect(verifyBaseBullFunding(terms, tx, rpc)).resolves.toBeNull();
    state.finalized.number = "0x12";
    state.canonical.hash = digest("ee");
    await expect(verifyBaseBullFunding(terms, tx, rpc)).resolves.toBeNull();
  });
  it("recovers an expired open lock for refund only after the finalized clock passes expiry", async () => {
    const { rpc, state } = fixture(digest("dd"));
    state.finalized.timestamp = "0x" + terms.expires_at_seconds.toString(16);
    await expect(
      verifyBaseBullFunding(terms, tx, rpc, "recover_expired_open"),
    ).resolves.toBeNull();
    state.finalized.timestamp =
      "0x" + (terms.expires_at_seconds + 1).toString(16);
    state.head.timestamp = state.finalized.timestamp;
    state.attestation = encode(1);
    await expect(
      verifyBaseBullFunding(terms, tx, rpc, "recover_expired_open"),
    ).resolves.toMatchObject({ agreement_id: "6" });
    await expect(verifyBaseBullFunding(terms, tx, rpc)).rejects.toThrow();
  });
  type State = ReturnType<typeof fixture>["state"];
  const changes: [string, (state: State) => void][] = [
    [
      "wrong network",
      (s) => {
        s.chainId = "0x1";
      },
    ],
    [
      "failed original",
      (s) => {
        s.receipt.status = "0x0";
      },
    ],
    [
      "different original",
      (s) => {
        s.receipt.transactionHash = digest("ee");
      },
    ],
    [
      "transaction absent from canonical block",
      (s) => {
        s.canonical.transactions = [];
      },
    ],
    [
      "other direct destination",
      (s) => {
        s.receipt.to = address("45") as typeof terms.contract;
      },
    ],
    [
      "different funding signer",
      (s) => {
        s.receipt.from = terms.payee;
      },
    ],
    [
      "recipient from another log",
      (s) => {
        s.receipt.logs[0].topics[2] = encode(terms.payee);
      },
    ],
    [
      "cross-receipt log",
      (s) => {
        s.receipt.logs[0].blockHash = headHash;
      },
    ],
    [
      "extra agreement",
      (s) => {
        s.receipt.logs.push(s.receipt.logs[1]);
      },
    ],
    [
      "missing debit",
      (s) => {
        s.receipt.logs.shift();
      },
    ],
    [
      "short principal",
      (s) => {
        s.receipt.logs[0].data = encode(4000000);
      },
    ],
    [
      "foreign stablecoin",
      (s) => {
        s.receipt.logs[0].address = address("46") as typeof terms.token;
      },
    ],
    [
      "changed terms in creation",
      (s) => {
        s.receipt.logs[1].data = encode(
          terms.token,
          terms.amount_micro,
          terms.expires_at_seconds,
          digest("55"),
        );
      },
    ],
    [
      "already released",
      (s) => {
        s.agreement = encode(
          terms.payer,
          terms.payee,
          terms.token,
          terms.amount_micro,
          terms.expires_at_seconds,
          2,
          terms.terms_hash,
        );
      },
    ],
    [
      "refunded",
      (s) => {
        s.agreement = encode(
          terms.payer,
          terms.payee,
          terms.token,
          terms.amount_micro,
          terms.expires_at_seconds,
          3,
          terms.terms_hash,
        );
      },
    ],
    [
      "wrong arbiter",
      (s) => {
        s.conditions = encode(32, 1, 32, 1, terms.payer, 128, 0, 0);
      },
    ],
    [
      "veto in place of attestation",
      (s) => {
        s.conditions = encode(32, 1, 32, 5, terms.arbiter, 128, 0, 0);
      },
    ],
    [
      "multiple conditions",
      (s) => {
        s.conditions = encode(32, 2, 32, 1, terms.arbiter, 128, 0, 0);
      },
    ],
    [
      "pre-attested",
      (s) => {
        s.attestation = encode(1);
      },
    ],
    [
      "expired at current head",
      (s) => {
        s.head.timestamp = "0x" + terms.expires_at_seconds.toString(16);
      },
    ],
  ];
  it.each(changes)("rejects %s", async (_, change) => {
    const { rpc, state } = fixture();
    change(state);
    await expect(verifyBaseBullFunding(terms, tx, rpc)).rejects.toThrow();
  });
});

const releaseTopic =
  "0x3bfce8de0db7450cc169b94323c210e69a36c6a4a58c9f5d96bec4973adce392";
const refundTopic =
  "0x7ca5472b7ea78c2c0141c5a12ee6d170cf4ce8ed06be3d22c8252ddfc7a6a2c4";
const owedTopic =
  "0x7db67ca0eaf1eb1df6356349ae960f6d765d6ac9107e8ba57035a12bab0d5290";
function terminal(kind: "release" | "refund") {
  const f = fixture(digest("dd"));
  const recipient = kind === "release" ? terms.payee : terms.payer;
  const [payment, event] = f.state.receipt.logs;
  payment.topics = [transferTopic, encode(terms.contract), encode(recipient)];
  event.topics = [
    kind === "release" ? releaseTopic : refundTopic,
    encode(6),
    encode(recipient),
  ];
  event.data = encode(terms.amount_micro);
  f.state.agreement = encode(
    terms.payer,
    terms.payee,
    terms.token,
    terms.amount_micro,
    terms.expires_at_seconds,
    kind === "release" ? 2 : 3,
    terms.terms_hash,
  );
  f.state.attestation = encode(kind === "release" ? 1 : 0);
  if (kind === "refund") {
    // A refund settles only after expiry; keep the fixture chronology valid.
    const hex = (n: number) => "0x" + n.toString(16);
    f.state.canonical.timestamp = hex(terms.expires_at_seconds + 1);
    f.state.finalized.timestamp = hex(terms.expires_at_seconds + 3);
    f.state.head.timestamp = hex(terms.expires_at_seconds + 5);
  }
  return f;
}

describe("direct Base USDC settlement", () => {
  it.each(["release", "refund"] as const)(
    "returns finalized, transferred principal for %s",
    async (kind) => {
      const { rpc } = terminal(kind);
      await expect(
        verifyBaseBullSettlement(terms, "6", kind, tx, rpc),
      ).resolves.toEqual({
        agreement_id: "6",
        transaction_hash: tx,
        block_hash: blockHash,
        block_number: 16,
        kind,
        recipient: kind === "release" ? terms.payee : terms.payer,
        amount_micro: terms.amount_micro,
        token: terms.token,
        contract: terms.contract,
      });
    },
  );
  it.each(["release", "refund"] as const)(
    "keeps deferred %s credit unresolved",
    async (kind) => {
      const { rpc, state } = terminal(kind);
      const recipient = kind === "release" ? terms.payee : terms.payer;
      const credit = {
        ...state.receipt.logs[1],
        topics: [owedTopic, encode(terms.token), encode(recipient)],
      };
      state.receipt.logs.splice(0, 1, credit);
      await expect(
        verifyBaseBullSettlement(terms, "6", kind, tx, rpc),
      ).resolves.toBeNull();
    },
  );
  it("refuses a release event with a missing transfer, incorrect recipient, or no arbiter attestation", async () => {
    const { rpc, state } = terminal("release");
    const transfer = state.receipt.logs.shift()!;
    await expect(
      verifyBaseBullSettlement(terms, "6", "release", tx, rpc),
    ).rejects.toThrow();
    state.receipt.logs.unshift({
      ...transfer,
      topics: [transferTopic, encode(terms.contract), encode(terms.payer)],
    });
    await expect(
      verifyBaseBullSettlement(terms, "6", "release", tx, rpc),
    ).rejects.toThrow();
    state.receipt.logs[0] = transfer;
    state.attestation = encode(0);
    await expect(
      verifyBaseBullSettlement(terms, "6", "release", tx, rpc),
    ).rejects.toThrow();
  });
  it("refuses a release after expiry and a refund at or before expiry", async () => {
    // The discovery reader already enforces this chronology; the direct
    // settlement observer must not accept a terminal block on the wrong
    // side of expiry as paid/credit evidence.
    const hex = (n: number) => "0x" + n.toString(16);
    const late = terminal("release");
    late.state.canonical.timestamp = hex(terms.expires_at_seconds + 1);
    await expect(
      verifyBaseBullSettlement(terms, "6", "release", tx, late.rpc),
    ).rejects.toThrow();
    const atExpiryRelease = terminal("release");
    atExpiryRelease.state.canonical.timestamp = hex(terms.expires_at_seconds);
    await expect(
      verifyBaseBullSettlement(terms, "6", "release", tx, atExpiryRelease.rpc),
    ).resolves.toMatchObject({ kind: "release" });
    const early = terminal("refund");
    early.state.canonical.timestamp = hex(terms.expires_at_seconds);
    await expect(
      verifyBaseBullSettlement(terms, "6", "refund", tx, early.rpc),
    ).rejects.toThrow();
    const afterExpiryRefund = terminal("refund");
    afterExpiryRefund.state.canonical.timestamp = hex(terms.expires_at_seconds + 1);
    await expect(
      verifyBaseBullSettlement(terms, "6", "refund", tx, afterExpiryRefund.rpc),
    ).resolves.toMatchObject({ kind: "refund" });
  });
  it("refuses unmatched order id, action, or simultaneous contradictory credit", async () => {
    const { rpc, state } = terminal("release");
    await expect(
      verifyBaseBullSettlement(terms, "7", "release", tx, rpc),
    ).rejects.toThrow();
    await expect(
      verifyBaseBullSettlement(terms, "6", "refund", tx, rpc),
    ).rejects.toThrow();
    state.receipt.logs.push({
      ...state.receipt.logs[1],
      topics: [owedTopic, encode(terms.token), encode(terms.payee)],
    });
    await expect(
      verifyBaseBullSettlement(terms, "6", "release", tx, rpc),
    ).rejects.toThrow();
  });
});

interface CapturedCredit {
  terms: import("../src/external-work/bull-base-funding").BaseBullFundingTerms;
  kind: "release" | "refund";
  agreement_id: string;
  disposition_tx: string;
  claim_tx: string;
  destination: string;
  calls: [string, unknown[], unknown][];
}

const evmCases: CapturedCredit[] = JSON.parse(
  readFileSync(
    new URL("./fixtures/bull-base-credit-anvil.json", import.meta.url),
    "utf8",
  ),
);

it.each(evmCases)(
  "replays the verified v5 contract's deferred $kind and beneficiary withdrawal",
  async (sample) => {
    const rpc: BullBaseRpc = async (method, params) => {
      const call = sample.calls.find(
        ([m, p]) =>
          m === method && JSON.stringify(p) === JSON.stringify(params),
      );
      if (!call) throw new Error("Unrecorded RPC " + method);
      return call[2];
    };
    const credit = await observeBaseBullSettlement(
      sample.terms,
      sample.agreement_id,
      sample.kind,
      sample.disposition_tx,
      rpc,
    );
    if (credit?.type !== "credit") throw new Error("Expected deferred credit");
    expect(
      await verifyBaseBullCreditClaim(
        sample.terms,
        credit,
        sample.claim_tx,
        sample.destination,
        rpc,
      ),
    ).toMatchObject({
      transaction_hash: sample.claim_tx,
      amount_micro: "25000000",
      recipient: sample.destination,
    });
  },
);

describe("separate finalized attested-open observation", () => {
  it("recognizes an attested original without allowing it into new admission", async () => {
    const read = fixture(digest("dd"));
    read.state.attestation = encode(1);
    expect(await observeBaseBullAttestedOpen(terms, tx, read.rpc)).toEqual({
      lock: { agreement_id: "6", transaction_hash: tx, block_hash: blockHash, block_number: 16 },
      attested: true, condition_index: 0, finalized_block_hash: digest("dd"),
      finalized_block_number: 18, finalized_timestamp_seconds: 4098,
    });
    const admission = fixture();
    admission.state.attestation = encode(1);
    await expect(verifyBaseBullFunding(terms, tx, admission.rpc)).rejects.toThrow();
  });
  it("refuses nonattested, wrong-condition, expired and terminal snapshots", async () => {
    const f = fixture(digest("dd"));
    await expect(observeBaseBullAttestedOpen(terms, tx, f.rpc)).rejects.toThrow();
    f.state.attestation = encode(1);
    f.state.conditions = encode(32, 1, 32, 1, terms.payee, 128, 0, 0);
    await expect(observeBaseBullAttestedOpen(terms, tx, f.rpc)).rejects.toThrow();
    f.state.conditions = encode(32, 1, 32, 1, terms.arbiter, 128, 0, 0);
    f.state.finalized.timestamp = "0x" + terms.expires_at_seconds.toString(16);
    await expect(observeBaseBullAttestedOpen(terms, tx, f.rpc)).rejects.toThrow();
    f.state.finalized.timestamp = "0x1002";
    f.state.agreement = encode(terms.payer, terms.payee, terms.token, terms.amount_micro,
      terms.expires_at_seconds, 2, terms.terms_hash);
    await expect(observeBaseBullAttestedOpen(terms, tx, f.rpc)).rejects.toThrow();
  });
  it("does not recover an unfinalized or reorged original", async () => {
    const f = fixture(digest("dd"));
    f.state.attestation = encode(1);
    f.state.finalized.number = "0xf";
    expect(await observeBaseBullAttestedOpen(terms, tx, f.rpc)).toBeNull();
    f.state.finalized.number = "0x12";
    f.state.canonical.hash = digest("ee");
    expect(await observeBaseBullAttestedOpen(terms, tx, f.rpc)).toBeNull();
  });
});

describe("conservative exclusive deferred credit history snapshot", () => {
  const deployed = 64410952;
  const hex = (n: number) => "0x" + n.toString(16);
  const claimTopic = "0xf7a40077ff7a04c7e61f6f26fb13774259ddf1b6bce9ecf26a8276cdd3992683";
  async function historyFixture(first = deployed + 2050) {
    const f = terminal("refund");
    f.state.canonical.number = hex(first);
    f.state.receipt.blockNumber = hex(first);
    f.state.finalized.number = hex(first + 10);
    const event = {...f.state.receipt.logs[1],
      topics: [owedTopic, encode(terms.token), encode(terms.payer)]};
    f.state.receipt.logs.splice(0, 1, event);
    const own = {...event, blockNumber: hex(first), transactionIndex: "0x0"};
    const credits = [own];
    const claims: typeof credits = [];
    let inconsistent = false;
    const rpc = vi.fn<BullBaseRpc>(async (method, params) => {
      if (method === "eth_getBlockByNumber" && params[0] === hex(first)) return f.state.canonical;
      if (method === "eth_getBlockByNumber" && params[0] === f.state.finalized.number)
        return inconsistent ? {...f.state.finalized, hash: digest("ee")} : f.state.finalized;
      if (method === "eth_getLogs") {
        const filter = params[0] as {topics: string[]; fromBlock: string; toBlock: string};
        expect(filter.topics[1]).toBe(encode(terms.token));
        if (filter.topics[0] === owedTopic) expect(filter.topics[2]).toBe(encode(terms.payer));
        return (filter.topics[0] === owedTopic ? credits : claims).filter(x =>
          BigInt(x.blockNumber) >= BigInt(filter.fromBlock) && BigInt(x.blockNumber) <= BigInt(filter.toBlock));
      }
      return f.rpc(method, params);
    });
    const credit = await observeBaseBullSettlement(terms, "6", "refund", tx, rpc);
    if (credit?.type !== "credit") throw Error("expected original credit");
    return {f, rpc, credit, own, credits, claims, first, changeAnchor: () => { inconsistent = true; }};
  }
  // Supply canonical headers for intermediate ranges in the long-history fixture.
  function pagedRpc(x: Awaited<ReturnType<typeof historyFixture>>): BullBaseRpc {
    const initialHead = { ...x.f.state.finalized };
    return async (method, params) => {
      if (method === "eth_getBlockByNumber" && params[0] === initialHead.number) return initialHead;
      if (method === "eth_getBlockByNumber" && typeof params[0] === "string" &&
        /^0x/.test(params[0]) && params[0] !== hex(x.first) && params[0] !== x.f.state.finalized.number) {
        return { number: params[0], hash: "0x" + word(params[0]), timestamp: params[0] };
      }
      return x.rpc(method, params);
    };
  }
  it("reopens an empty verified prefix and finds a recent first credit past the old cutoff", async () => {
    const height = 65_513_373; // Real finalized Base height at qualification; the credit is a fixture.
    const x = await historyFixture(height - 10);
    const rpc = pagedRpc(x);
    const dir = mkdtempSync(join(tmpdir(), "bull-checkpoint-"));
    const path = join(dir, "history.sqlite");
    const sql = new TestSql();
    sql.db.close();
    sql.db = new DatabaseSync(path);
    try {
      await expect(observeBaseBullExclusiveCreditHistory(terms, x.credit, rpc, sql))
        .rejects.toThrow("BULL_CREDIT_HISTORY_CATCHING_UP");
      sql.db.close();
      sql.db = new DatabaseSync(path);
      x.rpc.mockClear();
      for (let i = 1; i < Math.ceil((height - deployed + 1) / 131072) - 1; i++) {
        await expect(observeBaseBullExclusiveCreditHistory(terms, x.credit, rpc, sql))
          .rejects.toThrow("BULL_CREDIT_HISTORY_CATCHING_UP");
      }
      await expect(observeBaseBullExclusiveCreditHistory(terms, x.credit, rpc, sql))
        .resolves.toMatchObject({ finalized_block_number: height, credit_transaction_hash: tx });
      const ranges = x.rpc.mock.calls.filter(([method]) => method === "eth_getLogs");
      expect(ranges[0]?.[1][0]).toMatchObject({ fromBlock: hex(deployed + 131072) });
      // A newly finalized claim still invalidates the saved prefix.
      x.f.state.finalized.number = hex(height + 1);
      x.claims.push({...x.own, topics: [claimTopic, encode(terms.token), encode(terms.payee)],
        blockNumber: hex(height + 1), transactionHash: digest("ff")});
      await expect(observeBaseBullExclusiveCreditHistory(terms, x.credit, rpc, sql)).resolves.toBeNull();
    } finally {
      sql.db.close();
      rmSync(dir, {recursive: true, force: true});
    }
  });
  it("refuses an inconsistent saved anchor and never checkpoints a failed or ambiguous page", async () => {
    const last = deployed + 131072 - 1;
    const x = await historyFixture();
    const rpc = pagedRpc(x);
    x.f.state.finalized.number = hex(last + 1);
    const sql = new TestSql();
    try {
      const wrong: BullBaseRpc = async (method, params) => {
        if (method === "eth_getBlockByNumber" && params[0] === hex(last))
          return {number: hex(last), hash: digest("fc"), timestamp: hex(last)};
        return rpc(method, params);
      };
      x.credits.unshift({...x.own, transactionHash: digest("fe"), blockNumber: hex(deployed)});
      await expect(observeBaseBullExclusiveCreditHistory(terms, x.credit, rpc, sql)).resolves.toBeNull();
      expect(sql.exec("SELECT * FROM bull_credit_history_v1")).toHaveLength(0);
      x.credits.shift();
      await expect(observeBaseBullExclusiveCreditHistory(terms, x.credit, rpc, sql))
        .rejects.toThrow("BULL_CREDIT_HISTORY_CATCHING_UP");
      await expect(observeBaseBullExclusiveCreditHistory(terms, x.credit, wrong, sql))
        .rejects.toThrow("BULL_BASE_FUNDING_EVIDENCE_MISMATCH");
      expect(sql.exec("SELECT through_block FROM bull_credit_history_v1")).toEqual([{through_block: last}]);
      await expect(observeBaseBullExclusiveCreditHistory(terms, x.credit, rpc, sql))
        .resolves.toMatchObject({finalized_block_number: last + 1});
    } finally { sql.db.close(); }
  });
  it("accepts only the exact original credit in bounded history pinned to finality", async () => {
    const x = await historyFixture();
    expect(await observeBaseBullExclusiveCreditHistory(terms, x.credit, x.rpc)).toMatchObject({
      credit_transaction_hash: tx, agreement_id: "6", beneficiary: terms.payer,
      asset: terms.token, amount_micro: terms.amount_micro, finalized_block_hash: digest("dd"),
      finalized_block_number: x.first + 10,
    });
    expect(x.rpc).toHaveBeenCalledWith("eth_getLogs", [{address: terms.contract,
      topics: [owedTopic, encode(terms.token), encode(terms.payer)],
      fromBlock: hex(deployed), toBlock: hex(deployed + 2047)}]);
  });
  it("refuses additional, missing and ambiguous claims rather than treating pooled credit as this order", async () => {
    const x = await historyFixture();
    x.credits.unshift({...x.own, transactionHash: digest("ff"), blockNumber: hex(deployed)});
    expect(await observeBaseBullExclusiveCreditHistory(terms, x.credit, x.rpc)).toBeNull();
    x.credits.shift();
    x.claims.push({...x.own, topics: [claimTopic, encode(terms.token), encode(terms.payee)],
      transactionHash: digest("ff"), blockNumber: hex(x.first + 1)});
    expect(await observeBaseBullExclusiveCreditHistory(terms, x.credit, x.rpc)).toBeNull();
    x.claims.pop(); x.credits.pop();
    expect(await observeBaseBullExclusiveCreditHistory(terms, x.credit, x.rpc)).toBeNull();
  });
  it("refuses an inconsistent finalized anchor or excessive history range", async () => {
    const x = await historyFixture();
    x.changeAnchor();
    await expect(observeBaseBullExclusiveCreditHistory(terms, x.credit, x.rpc)).rejects.toThrow();
    x.f.state.finalized.number = hex(deployed + 131072);
    expect(await observeBaseBullExclusiveCreditHistory(terms, x.credit, x.rpc)).toBeNull();
  });
  it("maps malformed terms, transaction hashes, claim hashes and destinations to DomainError instead of raw ZodError", async () => {
    const x = await historyFixture();
    const mismatch = { code: "BULL_BASE_FUNDING_EVIDENCE_MISMATCH", status: 409 };
    await expect(
      verifyBaseBullFunding({ ...terms, amount_micro: "0" }, tx, x.rpc),
    ).rejects.toMatchObject(mismatch);
    await expect(
      verifyBaseBullFunding(terms, "not-a-tx-hash", x.rpc),
    ).rejects.toMatchObject(mismatch);
    await expect(
      observeBaseBullSettlement(terms, "6", "release", "not-a-tx-hash", x.rpc),
    ).rejects.toMatchObject(mismatch);
    await expect(
      verifyBaseBullCreditClaim(terms, x.credit, "not-a-claim-hash", terms.payer, x.rpc),
    ).rejects.toMatchObject(mismatch);
    await expect(
      verifyBaseBullCreditClaim(terms, x.credit, digest("aa"), "not-an-address", x.rpc),
    ).rejects.toMatchObject(mismatch);
  });
});
