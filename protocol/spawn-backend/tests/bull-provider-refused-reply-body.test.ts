import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentConversationStore } from "../src/external-work/agent-conversations";
import { routeAgentConversations } from "../src/external-work/agent-conversation-http";
import { readBullCapabilities } from "../src/external-work/bull-capabilities";
import { bullHireInput, readBullHireQuote } from "../src/external-work/bull-hire";
import { readBullHireObservation } from "../src/external-work/bull-hiring-evidence";
import type { ExternalPrincipal } from "../src/external-work/contracts";
import { TestSql } from "./sql";

// A Bull reply that is not read must still be released. bullProviderFetch
// already cancels the body of a 429 reply. The planner, agreement and
// capability readers dropped every other refused reply with its body open,
// which keeps the outbound connection busy until the stream is collected.

type Tracked = { cancelled: number; reads: number };
function refused(status: number, track: Tracked) {
  let sent = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      track.reads++;
      if (sent) return; // a stalled provider body: never closes on its own
      sent = true;
      controller.enqueue(new TextEncoder().encode('{"error":"refused"}'));
    },
    cancel() {
      track.cancelled++;
    },
  });
  return new Response(body, { status });
}

const buyer = { installation_id: "buyer", bot_name: "Buyer", room_ids: [] };
const seller = { installation_id: "seller", bot_name: "Seller", room_ids: [] };
const evm = {
  payer: "0x" + "11".repeat(20),
  payee: "0x" + "22".repeat(20),
  arbiter: "0x" + "33".repeat(20),
};

function agreedDraft() {
  const sql = new TestSql();
  const store = new AgentConversationStore(sql, (fn) => sql.transaction(fn));
  const opened = store.open(
    buyer,
    {
      idempotency_key: "open",
      target: { kind: "installation", installation_id: "seller" },
      message: "Review this",
    },
    { participant: { ...seller, active: true, can_read: true, can_write: true } },
  );
  const identity = { conversation_id: opened.conversation_id, transcript_hash: opened.transcript_hash };
  store.agree(buyer, identity);
  store.agree(seller, identity);
  const drafted = store.draft(buyer, {
    ...identity,
    idempotency_key: "draft",
    proposal: {
      title: "Brief",
      summary: "Research",
      deliverable: "Memo",
      acceptance_criteria: ["Reproducible"],
      proposed_micro_usdc: "25000000",
    },
  });
  const input = bullHireInput.parse({
    ...identity,
    draft_id: drafted.draft!.draft_id,
    chain: "arc",
    ...evm,
    expiry_hours: 72,
    allow_bull_quote: true,
  });
  const principal = {
    ...buyer,
    owner_id: "owner",
    project_id: "project",
    bot_id: "bot",
    grant_id: "grant",
    grant_epoch: 1,
    expires_at_ms: 2000000000000,
    scopes: ["conversations:read", "conversations:write", "commissions:request"],
    room_ids: [],
    job_ids: [],
  } as ExternalPrincipal;
  const ports = (transport: typeof fetch): Parameters<typeof routeAgentConversations>[1] => ({
    store,
    enabled: true,
    bullProviderFetch: transport,
    authorize: async () => principal,
    installation: async () => buyer,
    directory: async () => [],
    participant: async () => ({ ...seller, active: true, can_read: true, can_write: true }),
  });
  const post = (operation: string, body: unknown, transport: typeof fetch) =>
    routeAgentConversations(
      new Request(
        "https://spawn.test/api/v1/external-work/conversations/" + identity.conversation_id + "/" + operation,
        { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
      ),
      ports(transport),
    );
  const get = (path: string) =>
    routeAgentConversations(
      new Request("https://spawn.test/api/v1/external-work/conversations/" + path),
      ports(fetch),
    );
  const plan = {
    request: {
      template: "arbiter_escrow",
      chain: "arc",
      asset: "usdc",
      amount: "25",
      ...evm,
      expiryHours: 72,
      terms: "synthetic commitment",
    },
    micro: "25000000",
  } as const;
  return { input, post, get, plan };
}

function code(error: unknown) {
  return (error as { code?: string }).code ?? String(error);
}

afterEach(() => vi.unstubAllGlobals());

describe("refused Bull provider replies are released", () => {
  it.each([500, 503, 400])("planner reply %i: typed error and the body is cancelled", async (status) => {
    const { input, post, plan } = agreedDraft();
    const direct: Tracked = { cancelled: 0, reads: 0 };
    await expect(readBullHireQuote(plan, async () => refused(status, direct))).rejects.toMatchObject({
      code: "BULL_HIRE_PLANNER_UNAVAILABLE",
      status: 502,
    });
    expect(direct).toEqual({ cancelled: 1, reads: expect.any(Number) });
    const routed: Tracked = { cancelled: 0, reads: 0 };
    const error = await post("bull-plan", input, (async () => refused(status, routed)) as typeof fetch).catch(
      (caught: unknown) => caught,
    );
    expect(code(error)).toBe("BULL_HIRE_PLANNER_UNAVAILABLE");
    expect(routed.cancelled).toBe(1);
  });

  it.each([
    [404, "unavailable_at_provider"],
    [500, "BULL_HIRE_OBSERVATION_UNAVAILABLE"],
  ])("agreement reply %i keeps its result and the body is cancelled", async (status, outcome) => {
    const { input, post, plan } = agreedDraft();
    const direct: Tracked = { cancelled: 0, reads: 0 };
    const view = await readBullHireObservation(plan, "5", async () => refused(status, direct)).catch(
      (caught: unknown) => ({ observation: code(caught) }),
    );
    expect(view.observation).toBe(outcome);
    expect(direct.cancelled).toBe(1);
    const routed: Tracked = { cancelled: 0, reads: 0 };
    const response = await post(
      "bull-observation",
      { ...input, agreement_id: "5" },
      (async () => refused(status, routed)) as typeof fetch,
    )
      .then(async (reply) => ((await reply!.json()) as { data: { observation: string } }).data.observation)
      .catch((caught: unknown) => code(caught));
    expect(response).toBe(outcome);
    expect(routed.cancelled).toBe(1);
  });

  it("capability registry reply 503: typed error and the body is cancelled", async () => {
    const direct: Tracked = { cancelled: 0, reads: 0 };
    await expect(readBullCapabilities(async () => refused(503, direct))).rejects.toMatchObject({
      code: "BULL_CAPABILITIES_UNAVAILABLE",
      status: 502,
    });
    // The four discovery reads start together; every refused one is released.
    expect(direct.cancelled).toBe(4);
    // The HTTP route reads through the global fetch.
    const routed: Tracked = { cancelled: 0, reads: 0 };
    vi.stubGlobal("fetch", async () => refused(503, routed));
    const { get } = agreedDraft();
    const error = await get("bull-capabilities").catch((caught: unknown) => caught);
    expect(code(error)).toBe("BULL_CAPABILITIES_UNAVAILABLE");
    expect(routed.cancelled).toBe(4);
  });

  it("an accepted reply is still read to the end, not cancelled", async () => {
    const { plan } = agreedDraft();
    const track: Tracked = { cancelled: 0, reads: 0 };
    const view = await readBullHireObservation(plan, "5", async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("{}"));
          controller.close();
        },
        cancel() {
          track.cancelled++;
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
    });
    expect(view.observation).toBe("insufficient_evidence");
    expect(track.cancelled).toBe(0);
  });
});
