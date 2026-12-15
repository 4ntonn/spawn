import { z } from "zod";
import { assert } from "../common";
import { roomRoutingCapability } from "./native-work-requirement";
import { selection } from "./owner-approved-outsource-contracts";
import type { OutsourceAuthority } from "./owner-approved-outsource";

/** No requester ID, brief, goal, model context, budget or credential crosses
 * to the operator. The operator looks up its own registered executor. */
export const outsourceReceiverQuery = z.strictObject({
  selection: selection
    .omit({ room_id: true })
    .extend({ model_selection_id: z.string().min(1).max(256).optional() }),
  capability: roomRoutingCapability,
});
export type OutsourceReceiverQuery = z.infer<typeof outsourceReceiverQuery>;
type Registration = {
  readonly room_id: string;
  readonly room_revision: number;
  readonly roles: readonly {
    readonly role_id: string;
    readonly agent_id: string;
    readonly agent_version: number;
    readonly revision: number;
  }[];
};
type Executor = {
  room_id: string;
  room_revision: number;
  service_id: string;
  service_hash: string;
  contact_role_id: string;
  agent_id: string;
  agent_version: number;
  pin_hash: string;
  model_selection_id?: string;
};
export type OutsourceReceiver = Pick<
  OutsourceAuthority,
  "receiver" | "routes"
> & { executor_pin_hash: string };

/** Server-only. Call under the same SQL snapshot after selectRoomRoutes and
 * PlatformRoomExecutor.resolve on the identical approved directory batch. */
export function buildOutsourceReceiver(
  query: OutsourceReceiverQuery,
  candidates: Readonly<OutsourceAuthority["routes"]>,
  proofs: readonly Registration[],
  executor: Executor,
  lease_generation: number,
): OutsourceReceiver {
  const { selection, capability } = query;
  const routes = candidates.filter(
    (c) => c.service_id === selection.service_id,
  );
  const proof = proofs.filter((p) => p.room_id === executor.room_id);
  const role = proof[0]?.roles.filter(
    (r) => r.role_id === executor.contact_role_id,
  );
  assert(
    routes.length === 1 &&
      routes[0].quote_required === true &&
      routes[0].service_hash === selection.service_hash &&
      routes[0].capabilities.includes(capability) &&
      routes[0].room_id === executor.room_id &&
      executor.service_id === selection.service_id &&
      executor.service_hash === selection.service_hash &&
      executor.model_selection_id === selection.model_selection_id &&
      proof.length === 1 &&
      proof[0].room_revision <= executor.room_revision &&
      role?.length === 1 &&
      role[0].agent_id === executor.agent_id &&
      role[0].agent_version === executor.agent_version &&
      Number.isSafeInteger(lease_generation) &&
      lease_generation > 0,
    "OUTSOURCE_ROUTE_UNAVAILABLE",
    409,
  );
  const { room_id, service_id, service_hash, capabilities } = routes[0];
  return {
    receiver: {
      room_id,
      revision: executor.room_revision,
      lease_generation,
      admission_revision: role[0].revision,
      accepts_requests: true,
    },
    routes: [
      // Copy the capability list: the built receiver is a pinned projection,
      // so later edits to the candidate row (or to the returned route) must
      // not rewrite what was actually selected.
      { room_id, service_id, service_hash, capabilities: [...capabilities], quote_required: true },
    ],
    executor_pin_hash: executor.pin_hash,
  };
}

export function assertOutsourceReceiver(
  current: OutsourceReceiver,
  quote: OutsourceAuthority["quote"],
) {
  assert(
    current.receiver.accepts_requests &&
      current.receiver.revision === quote.receiver_revision &&
      current.receiver.room_id === quote.room_id &&
      current.executor_pin_hash === quote.executor_pin_hash,
    "OUTSOURCE_RECEIVER_CHANGED",
    409,
  );
}
