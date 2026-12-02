import { z } from "zod";
import { assert, DomainError, hash } from "../common";
import {
  bullHireObservationInput,
  readBullHireObservation,
} from "./bull-hiring-evidence";
import { readBullCapabilities } from "./bull-capabilities";
import { bullHireInput, prepareBullHire, readBullHireQuote } from "./bull-hire";
import { boundedBytes } from "./request-body";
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

export async function routeAgentConversations(
  request: Request,
  ports: {
    enabled: boolean;
    store: AgentConversationStore;
    authorize(
      scope: "conversations:read" | "conversations:write",
    ): Promise<ExternalPrincipal>;
    installation(
      principal: ExternalPrincipal,
    ): Promise<{ installation_id: string; bot_name: string }>;
    participant(installationId: string): Promise<ConversationParticipant>;
    directory(): Promise<DirectoryBackroom[]>;
  },
): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api\/v1\/external-work/, "");
  if (path !== "/conversations" && !path.startsWith("/conversations/"))
    return null;
  assert(ports.enabled, "EXTERNAL_CONVERSATIONS_DISABLED", 404);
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
    const cursor = z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,128}$/)
      .optional()
      .parse(url.searchParams.get("cursor") ?? undefined);
    assert(
      [...url.searchParams.keys()].every((key) => key === "cursor"),
      "INVALID_EXTERNAL_REQUEST",
      422,
    );
    data = ports.store.list(await actorFor(await fresh()), cursor);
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
      request.headers.get("content-type")?.split(";")[0] === "application/json",
      "JSON_REQUIRED",
      415,
    );
    let raw: unknown;
    try {
      raw = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(
          await boundedBytes(request, 65536),
        ),
      );
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw new DomainError("INVALID_JSON", 422);
    }
    const actor = await actorFor(initial);
    if (path === "/conversations") {
      const input = conversationOpenSchema.parse(raw);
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
      const input = conversationMessageSchema.parse(raw);
      assert(input.conversation_id === id, "CONVERSATION_CHANGED", 409);
      await fresh();
      data = ports.store.send(actor, input);
    } else if (path.endsWith("/agreement")) {
      const id = /^\/conversations\/([A-Za-z0-9_-]{1,128})\/agreement$/.exec(
        path,
      )?.[1];
      assert(id, "NOT_FOUND", 404);
      const input = conversationAgreeSchema.parse(raw);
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
        ? bullHireObservationInput.parse(raw)
        : null;
      const input = observation ?? bullHireInput.parse(raw);
      assert(input.conversation_id === id, "CONVERSATION_CHANGED", 409);
      await fresh();
      const current = () =>
        prepareBullHire(
          ports.store.read(actor, id),
          actor.installation_id,
          input,
        );
      const plan = current();
      data = observation
        ? await readBullHireObservation(plan, observation.agreement_id)
        : await readBullHireQuote(plan);
      await fresh();
      assert(
        current().request.terms === plan.request.terms,
        "CONVERSATION_TRANSCRIPT_CHANGED",
        409,
      );
    } else if (path.endsWith("/proposal-draft")) {
      const id =
        /^\/conversations\/([A-Za-z0-9_-]{1,128})\/proposal-draft$/.exec(
          path,
        )?.[1];
      assert(id, "NOT_FOUND", 404);
      const input = conversationDraftSchema.parse(raw);
      assert(input.conversation_id === id, "CONVERSATION_CHANGED", 409);
      await fresh();
      data = ports.store.draft(actor, input);
    } else throw new DomainError("NOT_FOUND", 404);
    await fresh();
  }
  return Response.json({ data }, { headers: { "cache-control": "no-store" } });
}
