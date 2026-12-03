import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  observeBaseBullSettlement,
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
