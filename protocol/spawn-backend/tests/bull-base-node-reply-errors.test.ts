import { readFileSync } from "node:fs";
import { Interface } from "ethers/abi";
import { describe, expect, it, vi } from "vitest";
import { DomainError } from "../src/common";
import {
  observeBaseBullAttestation,
  prepareBaseBullAttestation,
  prepareBaseBullAttestationRequest,
} from "../src/external-work/bull-base-attestation";
import {
  baseBullReviewCheckpoint,
  discoverBaseBullSettlement,
  observeBaseBullSettlement,
  verifyBaseBullExclusiveCreditClaim,
  verifyBaseBullFunding,
  type BaseBullCredit,
  type BullBaseRpc,
} from "../src/external-work/bull-base-funding";
import type { BullFundedTerms, BullOrder } from "../src/external-work/bull-funded-order";
import { deferredPayment } from "./bull-credit-rpc";
import {
  attestationFixture,
  attestationGas,
} from "./bull-base-attestation-fixture";

const address = (byte: string) => "0x" + byte.repeat(20);
const digest = (byte: string) => "0x" + byte.repeat(32);
const word = (value: string | number) =>
  BigInt(value).toString(16).padStart(64, "0");
const encode = (...words: (string | number)[]) =>
  "0x" + words.map(word).join("");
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

/** One finalized, still open funding transaction, as an honest node reports it. */
function node() {
  const log = { transactionHash: tx, blockHash, removed: false };
  const replies: Record<string, unknown> = {
    eth_chainId: "0x2105",
    eth_getTransactionReceipt: {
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
          topics: [
            "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef",
            encode(terms.payer),
            encode(terms.contract),
          ],
          data: encode(terms.amount_micro),
        },
        {
          ...log,
          address: terms.contract,
          topics: [
            "0x2fb6abb752f03c515bec9dcf9ac7f931bb63cdf1d23d2b1db65811034e38c7d0",
            encode(6),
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
    finalized: { number: "0x12", hash: digest("dd"), timestamp: "0x1002" },
    latest: { number: "0x14", hash: headHash, timestamp: "0x1004" },
    "0x10": {
      number: "0x10",
      hash: blockHash,
      timestamp: "0x1000",
      transactions: [tx],
    },
  };
  const rpc: BullBaseRpc = async (method, params) => {
    if (method === "eth_getBlockByNumber") return replies[String(params[0])];
    if (method === "eth_call") {
      const { data } = params[0] as { data: string };
      if (data.startsWith("0xd5a7420d"))
        return encode(
          terms.payer,
          terms.payee,
          terms.token,
          terms.amount_micro,
          terms.expires_at_seconds,
          1,
          terms.terms_hash,
        );
      if (data.startsWith("0x3c5da3e1"))
        return encode(32, 1, 32, 1, terms.arbiter, 128, 0, 0);
      return encode(0);
    }
    return replies[method];
  };
  return { replies, rpc };
}

async function refusal(run: () => Promise<unknown>) {
  let caught: unknown;
  try {
    await run();
  } catch (error) {
    caught = error;
  }
  return caught;
}
const mismatch = (code: string) =>
  expect.objectContaining({ code, status: 409 });

describe("a malformed Base node reply is a typed mismatch, a null one is not yet", () => {
  it("verifies the honest fixture, so each refusal below comes from one reply", async () => {
    await expect(
      verifyBaseBullFunding(terms, tx, node().rpc),
    ).resolves.toMatchObject({ agreement_id: "6", transaction_hash: tx });
  });

  it.each([
    ["a numeric chain id", "eth_chainId", 8453],
    ["a receipt that is not an object", "eth_getTransactionReceipt", "0x"],
    [
      "a contract-creation receipt with no recipient",
      "eth_getTransactionReceipt",
      (reply: Record<string, unknown>) => ({ ...reply, to: null }),
    ],
    [
      "a receipt whose logs are missing",
      "eth_getTransactionReceipt",
      ({ logs: _logs, ...reply }: Record<string, unknown>) => reply,
    ],
    ["a finalized header without a timestamp", "finalized", { number: "0x12", hash: digest("dd") }],
    [
      "a block that lists full transactions",
      "0x10",
      (reply: Record<string, unknown>) => ({
        ...reply,
        transactions: [{ hash: tx }],
      }),
    ],
    ["a head with a decimal block number", "latest", { number: "20", hash: headHash, timestamp: "0x1004" }],
  ])("refuses %s while confirming funding", async (_name, key, change) => {
    const { replies, rpc } = node();
    replies[key] =
      typeof change === "function"
        ? change(replies[key] as Record<string, unknown>)
        : change;
    const error = await refusal(() => verifyBaseBullFunding(terms, tx, rpc));
    expect(error).toBeInstanceOf(DomainError);
    expect(error).toEqual(mismatch("BULL_BASE_FUNDING_EVIDENCE_MISMATCH"));
  });

  it.each([
    ["the chain id", "eth_chainId"],
    ["the finalized header", "finalized"],
    ["the receipt block", "0x10"],
    ["the current head", "latest"],
  ])("reports a null %s as not yet, the same as a missing receipt", async (_name, key) => {
    const { replies, rpc } = node();
    replies[key] = null;
    await expect(verifyBaseBullFunding(terms, tx, rpc)).resolves.toBeNull();
  });

  it("reports a null latest block for the review checkpoint as retryable", async () => {
    const { replies, rpc } = node();
    replies.latest = null;
    const error = await refusal(() => baseBullReviewCheckpoint(rpc));
    expect(error).toBeInstanceOf(DomainError);
    expect(error).toEqual(
      expect.objectContaining({ code: "BULL_BASE_EVIDENCE_UNAVAILABLE", status: 503, retryable: true }),
    );
  });

  it("refuses a malformed latest block for the review checkpoint", async () => {
    const { replies, rpc } = node();
    replies.latest = { number: "0x14", hash: "0x1234", timestamp: "0x1004" };
    const error = await refusal(() => baseBullReviewCheckpoint(rpc));
    expect(error).toBeInstanceOf(DomainError);
    expect(error).toEqual(mismatch("BULL_BASE_FUNDING_EVIDENCE_MISMATCH"));
  });

  it("refuses zero or two terminal logs, and waits on a null page, while discovering a recorded third-party settlement", async () => {
    const samples: {
      terms: BullFundedTerms;
      checkpoint: { block_number: number; block_hash: string };
      funding_tx: string;
      calls: [string, unknown[], unknown][];
    }[] = JSON.parse(
      readFileSync(
        new URL("./fixtures/bull-permissionless-anvil.json", import.meta.url),
        "utf8",
      ),
    );
    const sample = samples[0];
    const replay =
      (logs: (found: unknown[]) => unknown): BullBaseRpc =>
      async (method, params) => {
        const args =
          method === "eth_getBlockByNumber" && params[0] === "latest"
            ? ["0x" + sample.checkpoint.block_number.toString(16), false]
            : params;
        const found = sample.calls.find(
          ([name, recorded]) =>
            name === method &&
            JSON.stringify(recorded) === JSON.stringify(args),
        );
        if (!found) throw Error("Unrecorded RPC " + method);
        const reply = structuredClone(found[2]);
        return method === "eth_getLogs" ? logs(reply as unknown[]) : reply;
      };
    const discover = (logs: (found: unknown[]) => unknown) =>
      discoverBaseBullSettlement(sample.terms, sample.funding_tx, replay(logs));
    await expect(discover((found) => found)).resolves.toMatchObject({
      lock: { transaction_hash: sample.funding_tx },
    });
    for (const logs of [
      () => [],
      (found: unknown[]) => [...found, ...found],
      () => ({ unexpected: true }),
    ]) {
      const error = await refusal(() => discover(logs));
      expect(error).toBeInstanceOf(DomainError);
      expect(error).toEqual(mismatch("BULL_BASE_FUNDING_EVIDENCE_MISMATCH"));
    }
    await expect(discover(() => null)).resolves.toBeNull();
  });

  it("refuses a malformed attestation transaction or log page with the attestation code", async () => {
    const x = attestationFixture();
    try {
      const call = await prepareBaseBullAttestation(x.order, x.rpc);
      const request = prepareBaseBullAttestationRequest(
        x.order,
        call,
        attestationGas,
        "700",
        x.journal,
        x.now,
      );
      x.mine(x.pinned);
      vi.spyOn(Date, "now").mockReturnValue(
        (x.terms.expires_at_seconds + 1000) * 1000,
      );
      const observe = (rpc: BullBaseRpc) =>
        observeBaseBullAttestation(x.order, request, x.pinned, rpc);
      await expect(observe(x.rpc)).resolves.toMatchObject({
        transaction_hash: x.pinned,
      });
      for (const method of ["eth_getTransactionByHash", "eth_getLogs"]) {
        const broken: BullBaseRpc = async (name, args) =>
          name === method ? { unexpected: true } : x.rpc(name, args);
        const error = await refusal(() => observe(broken));
        expect(error).toBeInstanceOf(DomainError);
        expect(error).toEqual(mismatch("BULL_ATTESTATION_MISMATCH"));
      }
      // A host-supplied hash that is not a digest is a mismatch, as in #582.
      const error = await refusal(() =>
        observeBaseBullAttestation(x.order, request, "not-a-tx-hash", x.rpc),
      );
      expect(error).toEqual(mismatch("BULL_ATTESTATION_MISMATCH"));
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("reports a null attestation transaction, header or log page as not yet, even after the receipt", async () => {
    const x = attestationFixture();
    try {
      const call = await prepareBaseBullAttestation(x.order, x.rpc);
      const request = prepareBaseBullAttestationRequest(
        x.order,
        call,
        attestationGas,
        "700",
        x.journal,
        x.now,
      );
      x.mine(x.pinned);
      vi.spyOn(Date, "now").mockReturnValue(
        (x.terms.expires_at_seconds + 1000) * 1000,
      );
      const observe = (rpc: BullBaseRpc) =>
        observeBaseBullAttestation(x.order, request, x.pinned, rpc);
      const unserved = (
        method: string,
        which: (args: readonly unknown[]) => boolean = () => true,
      ): BullBaseRpc => async (name, args) =>
        name === method && which(args) ? null : x.rpc(name, args);
      for (const rpc of [
        unserved("eth_getTransactionByHash", (args) => args[0] === x.pinned),
        unserved("eth_getLogs"),
        // The review anchor (12) and the parent block (14) are read after the receipt.
        unserved("eth_getBlockByNumber", (args) => args[0] === "0xc"),
        unserved("eth_getBlockByNumber", (args) => args[0] === "0xe"),
      ]) {
        await expect(observe(rpc)).resolves.toBeNull();
      }
      await expect(observe(x.rpc)).resolves.toMatchObject({
        transaction_hash: x.pinned,
      });
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe("an exclusive credit claim whose original is not re-observed yet", () => {
  // A synthetic node for one deferred release credit at block 0x20 and its
  // beneficiary's claimTo at block 0x24, with the pool reads the exclusive
  // path adds: the claim position, the block before the credit and owed().
  const owner = terms.payee, destination = address("55"), agreementId = "21";
  const originalTx = digest("e1");
  const order = {
    terms,
    lock: { agreement_id: agreementId },
    settlement_intent: { kind: "release", transaction_hash: originalTx },
  } as unknown as BullOrder;
  const owedCall = new Interface([
    "function owed(address asset,address owner) view returns(uint256)",
  ]).encodeFunctionData("owed", [terms.token, owner]);
  const precedingHash = digest("a1"), originalHash = "0x" + "b".repeat(64);

  async function exclusiveClaim() {
    const payment = deferredPayment(order, "release", destination);
    const rpc: BullBaseRpc = async (method, params) => {
      if (method === "eth_getTransactionByHash")
        return { ...payment.raw, blockNumber: "0x24", transactionIndex: "0x0" };
      if (method === "eth_getBlockByNumber" && params[0] === "0x1f")
        return { number: "0x1f", hash: precedingHash, timestamp: "0x5f" };
      if (method === "eth_call" && (params[0] as { data: string }).data === owedCall) {
        const at = (params[1] as { blockHash: string }).blockHash;
        return encode(at === originalHash ? terms.amount_micro : 0);
      }
      return payment.rpc(method, params);
    };
    const observed = await observeBaseBullSettlement(terms, agreementId, "release", originalTx, rpc);
    if (observed?.type !== "credit") throw Error("fixture must observe a deferred credit");
    const original: BaseBullCredit = observed;
    const healthy = async () => {
      const again = await observeBaseBullSettlement(terms, agreementId, "release", originalTx, rpc);
      return again?.type === "credit" ? again : null;
    };
    return { rpc, original, healthy, claim: payment.claim };
  }
  /** The callback answers in turn; null stands for a lagging finalized view. */
  type Answer = "healthy" | null | BaseBullCredit;
  const sequence = (healthy: () => Promise<BaseBullCredit | null>, answers: Answer[]) => {
    let call = 0;
    return async () => {
      const answer = answers[call++];
      return answer === "healthy" ? healthy() : answer;
    };
  };

  it("verifies the claim when both re-observations are healthy", async () => {
    const x = await exclusiveClaim();
    await expect(
      verifyBaseBullExclusiveCreditClaim(x.original, x.claim, destination, x.rpc, x.healthy),
    ).resolves.toMatchObject({ transaction_hash: x.claim, recipient: destination });
  });

  it.each([
    ["first re-observation (before the claim checks)", [null]],
    ["second re-observation (after the history reads)", ["healthy", null]],
  ] as const)("returns not yet on a null %s, keeps the original, then recovers", async (_name, answers) => {
    const x = await exclusiveClaim();
    const before = structuredClone(x.original);
    await expect(
      verifyBaseBullExclusiveCreditClaim(x.original, x.claim, destination, x.rpc,
        sequence(x.healthy, [...answers])),
    ).resolves.toBeNull();
    expect(x.original).toEqual(before);
    await expect(
      verifyBaseBullExclusiveCreditClaim(x.original, x.claim, destination, x.rpc, x.healthy),
    ).resolves.toMatchObject({ transaction_hash: x.claim, recipient: destination });
  });

  it.each([
    ["the first re-observation", (other: BaseBullCredit): Answer[] => [other]],
    ["the second re-observation", (other: BaseBullCredit): Answer[] => ["healthy", other]],
  ] as const)("still refuses a contradicting credit at %s", async (_name, answers) => {
    const x = await exclusiveClaim();
    const other = { ...x.original, transaction_index: x.original.transaction_index + 1 };
    const error = await refusal(() =>
      verifyBaseBullExclusiveCreditClaim(x.original, x.claim, destination, x.rpc,
        sequence(x.healthy, [...answers(other)])),
    );
    expect(error).toEqual(mismatch("BULL_BASE_FUNDING_EVIDENCE_MISMATCH"));
  });
});
