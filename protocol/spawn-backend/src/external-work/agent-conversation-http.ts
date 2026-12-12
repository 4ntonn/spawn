import { z } from "zod";
import { assert, DomainError, hash } from "../common";
import {
  bullHireObservationInput,
  readBullHireObservation,
} from "./bull-hiring-evidence";
import { readBullCapabilities } from "./bull-capabilities";
import { bullHireInput, prepareBullHire, readBullHireQuote } from "./bull-hire";
import {
  bullFundingInput,
  prepareBullFundedOrder,
  type BullFundedTerms,
  type BullOrder,
} from "./bull-funded-order";
import { routeBullServices, type BullServicePorts } from "./bull-service-http";
import { boundedBytes, isJsonMediaType } from "./request-body";
import { parseCommissioningJson } from "../commissioning/raw-json";
import type { ExternalPrincipal } from "./contracts";
import {
  AgentConversationStore,
  conversationAgreeSchema,
  conversationDraftSchema,
  conversationMessageSchema,
  conversationOpenSchema,
  listConversationTargets,
  type ConversationParticipant,
  type DirectoryBackroom,
} from "./agent-conversations";

function parseInput<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  assert(parsed.success, "INVALID_EXTERNAL_REQUEST", 422);
  return parsed.data;
}

export async function routeAgentConversations(
  request: Request,
  ports: {
    enabled: boolean;
    bullServices?: BullServicePorts;
    /** Hosted callers must supply the singleton provider-egress transport. */
    bullProviderFetch?: typeof fetch;
    /** Resolve a room-bound transport using the current authenticated principal and
     * retained original draft. This resolver must not perform provider requests. */
    bullPlannerFetch?(principal: ExternalPrincipal, original: Readonly<{
      conversationId: string; draftId: string; terms: string;
    }>): Promise<typeof fetch>;
    store: AgentConversationStore;
    authorize(
      scope: "conversations:read" | "conversations:write",
    ): Promise<ExternalPrincipal>;
    installation(
      principal: ExternalPrincipal,
    ): Promise<{ installation_id: string; bot_name: string }>;
    participant(installationId: string): Promise<ConversationParticipant>;
    directory(): Promise<DirectoryBackroom[]>;
    /** Hosts authenticate both parties' current commercial approvals and claim the payment provider
     * atomically with reserve. Granting commissions:request alone does not authorize a wallet. */
    bullOrders?: {
      approvals(
        principal: ExternalPrincipal,
        terms: BullFundedTerms,
      ): Promise<BullOrder["approvals"]>;
      reserve(
        terms: BullFundedTerms,
        approvals: BullOrder["approvals"],
      ): BullOrder | Promise<BullOrder>;
      /** Reserve the exact parent stage and its budget before opening the child liability. */
      reservePeer?(
        terms: BullFundedTerms,
        approvals: BullOrder["approvals"],
      ): BullOrder | Promise<BullOrder>;
      read(orderId: string): BullOrder | null | Promise<BullOrder | null>;
    };
  },
): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api\/v1\/external-work/, "");
  if (path !== "/conversations" && !path.startsWith("/conversations/"))
    return null;
  assert(ports.enabled, "EXTERNAL_CONVERSATIONS_DISABLED", 404);
  if (/^\/conversations\/bull-(?:services|service-hires)(?:\/|$)/.test(path)) {
    assert(ports.bullServices, "NOT_FOUND", 404);
    return routeBullServices(
      request,
      path,
      ports.bullServices,
      ports.store,
      async () => {
        const principal = await ports.authorize("conversations:write");
        const installation = await ports.installation(principal);
        assert(
          installation.installation_id === principal.installation_id &&
            hash(await ports.authorize("conversations:write")) ===
              hash(principal),
          "CONVERSATION_INSTALLATION_CHANGED",
          409,
        );
        return { principal, bot_name: installation.bot_name };
      },
    );
  }
  assert(
    !url.search || (request.method === "GET" && path === "/conversations"),
    "INVALID_EXTERNAL_REQUEST",
    422,
  );
  const writing = request.method !== "GET";
  const scope = writing ? "conversations:write" : "conversations:read";
  const initial = await ports.authorize(scope);
  const fresh = async () => {
    const principal = await ports.authorize(scope);
    assert(
      hash(principal) === hash(initial),
      "CONVERSATION_INSTALLATION_CHANGED",
      409,
    );
    return principal;
  };
  const actorFor = async (principal: ExternalPrincipal) => {
    const installed = await ports.installation(principal);
    assert(
      installed.installation_id === principal.installation_id,
      "CONVERSATION_INSTALLATION_CHANGED",
      409,
    );
    return {
      installation_id: principal.installation_id,
      bot_name: installed.bot_name,
      room_ids: principal.room_ids,
    };
  };
  let data: unknown;
  if (request.method === "GET" && path === "/conversations/bull-capabilities") {
    await fresh();
    data = await readBullCapabilities();
    await fresh();
  } else if (request.method === "GET" && path === "/conversations/targets") {
    await fresh();
    data = listConversationTargets();
  } else if (request.method === "GET" && path === "/conversations") {
    assert(
      [...url.searchParams.keys()].every((key) => key === "cursor") &&
        url.searchParams.getAll("cursor").length <= 1,
      "INVALID_EXTERNAL_REQUEST",
      422,
    );
    const cursor = parseInput(
      z
        .string()
        .regex(/^[A-Za-z0-9_-]{1,128}$/)
        .optional(),
      url.searchParams.get("cursor") ?? undefined,
    );
    data = ports.store.list(await actorFor(await fresh()), cursor);
    await fresh();
  } else if (request.method === "GET" && path.endsWith("/bull-order")) {
    const id = /^\/conversations\/([A-Za-z0-9_-]{1,128})\/bull-order$/.exec(
      path,
    )?.[1];
    assert(id && ports.bullOrders, "NOT_FOUND", 404);
    const actor = await actorFor(await fresh());
    const conversation = ports.store.read(actor, id);
    assert(conversation.draft, "BULL_ORDER_NOT_FOUND", 404);
    const order = await ports.bullOrders.read(conversation.draft.draft_id);
    const principal = await fresh();
    assert(
      order &&
        order.terms.conversation_id === id &&
        [order.approvals.buyer, order.approvals.seller].some(
          (approval) =>
            approval.installation_id === principal.installation_id &&
            approval.owner_id === principal.owner_id,
        ),
      "BULL_ORDER_NOT_FOUND",
      404,
    );
    if (conversation.bull_service_hire_id) {
      assert(ports.bullServices, "BULL_SERVICE_HOST_REQUIRED", 409);
      ports.bullServices.registry.checkReceiptReader(
        conversation.bull_service_hire_id,
        principal,
        order,
      );
    }
    data = order;
  } else if (request.method === "GET") {
    const id = /^\/conversations\/([A-Za-z0-9_-]{1,128})$/.exec(path)?.[1];
    assert(id, "NOT_FOUND", 404);
    const actor = await actorFor(await fresh());
    const stored = ports.store.read(actor, id);
    const participant =
      stored.target.kind === "installation"
        ? await ports
            .participant(stored.target.installation_id)
            .catch(() => undefined)
        : undefined;
    data = ports.store.read(actor, id, participant);
    await fresh();
  } else {
    assert(request.method === "POST" && !url.search, "METHOD_NOT_ALLOWED", 405);
    assert(
      isJsonMediaType(request.headers.get("content-type")),
      "JSON_REQUIRED",
      415,
    );
    let raw: unknown;
    try {
      raw = parseCommissioningJson(
        new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
          await boundedBytes(request, 65536),
        ),
      );
    } catch (error) {
      if (error instanceof DomainError && error.code !== "INVALID_JSON")
        throw error;
      throw new DomainError("INVALID_JSON", 422);
    }
    const actor = await actorFor(initial);
    if (path === "/conversations") {
      const input = parseInput(conversationOpenSchema, raw);
      const directory =
        input.target.kind === "backroom"
          ? await ports.directory().catch(() => [])
          : [];
      const participant =
        input.target.kind === "installation"
          ? await ports.participant(input.target.installation_id)
          : undefined;
      await fresh();
      data = ports.store.open(actor, input, {
        participant,
        directory:
          directory.find(
            (room) =>
              input.target.kind === "backroom" &&
              room.seed_id === input.target.alias,
          ) ?? null,
      });
    } else if (path.endsWith("/messages")) {
      const id = /^\/conversations\/([A-Za-z0-9_-]{1,128})\/messages$/.exec(
        path,
      )?.[1];
      assert(id, "NOT_FOUND", 404);
      const input = parseInput(conversationMessageSchema, raw);
      assert(input.conversation_id === id, "CONVERSATION_CHANGED", 409);
      await fresh();
      data = ports.store.send(actor, input);
    } else if (path.endsWith("/agreement")) {
      const id = /^\/conversations\/([A-Za-z0-9_-]{1,128})\/agreement$/.exec(
        path,
      )?.[1];
      assert(id, "NOT_FOUND", 404);
      const input = parseInput(conversationAgreeSchema, raw);
      assert(input.conversation_id === id, "CONVERSATION_CHANGED", 409);
      await fresh();
      data = ports.store.agree(actor, input);
    } else if (
      path.endsWith("/bull-plan") ||
      path.endsWith("/bull-observation")
    ) {
      const id =
        /^\/conversations\/([A-Za-z0-9_-]{1,128})\/(?:bull-plan|bull-observation)$/.exec(
          path,
        )?.[1];
      assert(id, "NOT_FOUND", 404);
      assert(
        initial.scopes.includes("commissions:request"),
        "EXTERNAL_SCOPE_REQUIRED",
        403,
      );
      const observation = path.endsWith("/bull-observation")
        ? parseInput(bullHireObservationInput, raw)
        : null;
      const input = observation ?? parseInput(bullHireInput, raw);
      assert(input.conversation_id === id, "CONVERSATION_CHANGED", 409);
      await fresh();
      const current = () =>
        prepareBullHire(
          ports.store.read(actor, id),
          actor.installation_id,
          input,
        );
      const plan = current();
      if (observation) {
        data = await readBullHireObservation(plan, observation.agreement_id, ports.bullProviderFetch);
      } else {
        const transport = ports.bullPlannerFetch
          ? await ports.bullPlannerFetch(await fresh(), {
              conversationId: id, draftId: input.draft_id, terms: plan.request.terms,
            })
          : ports.bullProviderFetch;
        // Resolving the canonical room may be asynchronous. Recheck both authority
        // and the exact original before allowing any unsigned provider request.
        await fresh();
        assert(current().request.terms === plan.request.terms, "CONVERSATION_TRANSCRIPT_CHANGED", 409);
        data = await readBullHireQuote(plan, transport);
      }
      await fresh();
      assert(
        current().request.terms === plan.request.terms,
        "CONVERSATION_TRANSCRIPT_CHANGED",
        409,
      );
    } else if (
      path.endsWith("/bull-funding-intent") ||
      path.endsWith("/bull-order-terms")
    ) {
      const preview = path.endsWith("/bull-order-terms");
      const id =
        /^\/conversations\/([A-Za-z0-9_-]{1,128})\/(?:bull-funding-intent|bull-order-terms)$/.exec(
          path,
        )?.[1];
      assert(id && ports.bullOrders, "NOT_FOUND", 404);
      assert(
        initial.scopes.includes("commissions:request"),
        "EXTERNAL_SCOPE_REQUIRED",
        403,
      );
      const input = parseInput(bullFundingInput, raw);
      assert(input.conversation_id === id, "CONVERSATION_CHANGED", 409);
      const prepare = () => {
        const conversation = ports.store.read(actor, id);
        assert(
          conversation.opened_by.installation_id === actor.installation_id ||
            (preview &&
              conversation.target.kind === "installation" &&
              conversation.target.installation_id === actor.installation_id),
          "BULL_HIRE_INITIATOR_REQUIRED",
          403,
        );
        const terms = prepareBullFundedOrder(conversation, input);
        if (conversation.bull_service_hire_id) {
          assert(ports.bullServices, "BULL_SERVICE_HOST_REQUIRED", 409);
          ports.bullServices.registry.checkFunding(
            conversation.bull_service_hire_id,
            terms,
          );
        }
        return terms;
      };
      const terms = prepare();
      const hireId = ports.store.read(actor, id).bull_service_hire_id;
      const service = ports.bullServices;
      const original =
        !preview && hireId && service
          ? service.registry.recover(hireId, await fresh(), terms, (order) =>
              service.read(order),
            )
          : null;
      if (original) {
        data = original;
      } else if (preview) {
        data = {
          terms,
          order_digest: hash(terms),
          status: "approval_required",
        };
      } else {
        const approvals = await ports.bullOrders.approvals(
          await fresh(),
          terms,
        );
        const principal = await fresh();
        assert(
          approvals.buyer.owner_id === principal.owner_id &&
            hash(prepare()) === hash(terms),
          "BULL_CURRENT_BUYER_APPROVAL_REQUIRED",
          403,
        );
        if (hireId && service) {
          assert(
            !terms.peer_request_digest,
            "BULL_SELECTED_PEER_UNSUPPORTED",
            409,
          );
          data = service.registry.reserve(
            hireId,
            principal,
            terms,
            approvals,
            (order) => service.read(order),
            (selection) => service.reserve(terms, approvals, selection),
          );
        } else if (terms.peer_request_digest) {
          assert(ports.bullOrders.reservePeer, "BULL_PEER_HOST_REQUIRED", 409);
          data = await ports.bullOrders.reservePeer(terms, approvals);
        } else {
          data = await ports.bullOrders.reserve(terms, approvals);
        }
      }
    } else if (path.endsWith("/proposal-draft")) {
      const id =
        /^\/conversations\/([A-Za-z0-9_-]{1,128})\/proposal-draft$/.exec(
          path,
        )?.[1];
      assert(id, "NOT_FOUND", 404);
      const input = parseInput(conversationDraftSchema, raw);
      assert(input.conversation_id === id, "CONVERSATION_CHANGED", 409);
      await fresh();
      data = ports.store.draft(actor, input);
    } else throw new DomainError("NOT_FOUND", 404);
    await fresh();
  }
  return Response.json({ data }, { headers: { "cache-control": "no-store" } });
}
