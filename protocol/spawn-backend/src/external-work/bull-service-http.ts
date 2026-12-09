import { z } from "zod";
import { identifier } from "../compute-credit-contracts";
import { assert, DomainError } from "../common";
import { parseCommissioningJson } from "../commissioning/raw-json";
import { boundedBytes, isJsonMediaType } from "./request-body";
import { idSchema, type ExternalPrincipal } from "./contracts";
import {
  BullServiceRegistry,
  enrollmentChange,
  serviceSelection,
  type BullBuyer,
} from "./bull-services";
import type { BullOrder, BullFundedTerms } from "./bull-funded-order";
import type { AgentConversationStore } from "./agent-conversations";

export interface BullServicePorts {
  registry: BullServiceRegistry;
  /** Resolve a current room owner's session. An agent grant cannot enroll a commercial provider. */
  owner(room: string): Promise<BullBuyer>;
  /** Authenticate a buyer owner session before connection or an installation with the required scope. */
  buyer(scope: "offers:read" | "commissions:request"): Promise<BullBuyer>;
  read(orderId: string): BullOrder | null;
  /** Write the original in the registry's SQLite transaction, including the host's capacity hold. */
  reserve(
    terms: BullFundedTerms,
    approvals: BullOrder["approvals"],
    selection: z.infer<typeof serviceSelection>,
  ): BullOrder;
}

function parseInput<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  assert(parsed.success, "INVALID_EXTERNAL_REQUEST", 422);
  return parsed.data;
}

export async function routeBullServices(
  request: Request,
  path: string,
  ports: BullServicePorts,
  conversations: AgentConversationStore,
  connected: () => Promise<{ principal: ExternalPrincipal; bot_name: string }>,
) {
  const url = new URL(request.url);
  const segments = path.split("/").slice(2);
  const [resource, roomOrHire, serviceOrAction, action] = segments;
  const method = request.method;
  const isDiscovery =
    resource === "bull-services" && segments.length === 2 && method === "GET";
  assert(
    !url.search ||
      (isDiscovery &&
        [...url.searchParams.keys()].every((key) => key === "after") &&
        url.searchParams.getAll("after").length <= 1),
    "INVALID_EXTERNAL_REQUEST",
    422,
  );
  const body = async () => {
    assert(
      isJsonMediaType(request.headers.get("content-type")),
      "JSON_REQUIRED",
      415,
    );
    const data = await boundedBytes(request, 8192);
    try {
      return parseCommissioningJson(
        new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data),
      );
    } catch {
      throw new DomainError("INVALID_JSON", 422);
    }
  };
  const registry = ports.registry;
  let result: unknown;
  if (isDiscovery) {
    const room = parseInput(identifier, roomOrHire);
    const after = parseInput(
      identifier.optional(),
      url.searchParams.get("after") ?? undefined,
    );
    await ports.buyer("offers:read");
    result = registry.list(room, after);
  } else if (
    resource === "bull-services" &&
    segments.length === 4 &&
    action === "enrollment" &&
    (method === "GET" || method === "POST")
  ) {
    const room = parseInput(identifier, roomOrHire),
      service = parseInput(identifier, serviceOrAction);
    const change =
      method === "POST" ? parseInput(enrollmentChange, await body()) : null;
    const owner = await ports.owner(room);
    result = change
      ? registry.setEnrollment(owner, room, service, change)
      : registry.ownerView(owner, room, service);
  } else if (
    resource === "bull-service-hires" &&
    segments.length === 1 &&
    method === "POST"
  ) {
    const selection = parseInput(serviceSelection, await body());
    result = registry.select(
      await ports.buyer("commissions:request"),
      selection,
    );
  } else if (
    resource === "bull-service-hires" &&
    segments.length === 2 &&
    method === "GET"
  ) {
    result = registry.read(
      await ports.buyer("commissions:request"),
      parseInput(idSchema, roomOrHire),
    );
  } else if (
    resource === "bull-service-hires" &&
    segments.length === 3 &&
    method === "POST" &&
    (serviceOrAction === "resume" || serviceOrAction === "cancel")
  ) {
    const id = parseInput(idSchema, roomOrHire);
    parseInput(z.object({}).strict(), await body());
    if (serviceOrAction === "resume") {
      const { principal, bot_name } = await connected();
      result = registry.resume(principal, bot_name, id, conversations);
    } else {
      result = registry.cancel(await ports.buyer("commissions:request"), id);
    }
  } else throw new DomainError("NOT_FOUND", 404);
  return Response.json(
    { data: result },
    { headers: { "cache-control": "no-store" } },
  );
}
