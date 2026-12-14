import { z } from "zod";
import { assert, hash } from "../common";
import { sessionBinding, type CoreSessionBinding } from "../session-fence";
import {
  assertOutsourceInstallation,
  outsourceActor,
} from "./owner-approved-outsource-access";
import {
  outsourceAgentCommand,
  outsourceOwnerCommand,
  outsourceStatus,
} from "./owner-approved-outsource-contracts";
import type { OutsourceActor } from "./owner-approved-outsource-journal";
import {
  outsourceReceiverQuery,
  type OutsourceReceiver,
  type OutsourceReceiverQuery,
} from "./owner-approved-outsource-receiver";
import {
  runOutsourceWorkspace,
  type OutsourceWorkspace,
} from "./owner-approved-outsource-workspace";

const delegated = z.strictObject({ command: outsourceAgentCommand });
const owner = z.strictObject({
  session: z.record(z.string(), z.unknown()),
  command: outsourceOwnerCommand,
});
type Agent = Parameters<typeof outsourceActor>[0];
type Installation = Parameters<typeof outsourceActor>[1];
type Scope = Pick<OutsourceActor, "owner_id" | "project_id">;
type Host = Omit<
  OutsourceWorkspace,
  "now" | "actor" | "room_id" | "session" | "refresh" | "recheckGrant"
>;

/** The Worker supplies already-authenticated resolvers; never accept a principal
 * from the payload or persist a bearer in an authorization snapshot. */
export interface OutsourcePorts<S> {
  now(): number;
  isWorkspace(principal: Scope): boolean;
  /** Fetch the current Identity record and enforce the configured client's pilot policy. */
  installation(scope: Scope, installation_id: string): Promise<Installation>;
  open(
    actor: OutsourceActor,
    session: S | undefined,
    client: string | undefined,
  ): Promise<Host>;
}
type OwnerPorts<S> = OutsourcePorts<S> & {
  authorizeOwner(raw: unknown): Promise<{ principal: Scope; session: S }>;
};
type AgentPorts = OutsourcePorts<undefined> & {
  authorizeAgent(): Promise<{ principal: Agent; client_id: string }>;
};

function guard(request: Request, path: string, agent = false) {
  assert(
    request.method === "POST" &&
      request.url === "https://internal.spawn/" + path &&
      !request.headers.has("origin") &&
      !request.headers.has("upgrade") &&
      (agent
        ? /^Bearer [^\s]+$/.test(request.headers.get("authorization") ?? "")
        : !request.headers.has("authorization")),
    "NOT_FOUND",
    404,
  );
}

function grantCheck<S>(
  ports: OutsourcePorts<S>,
  actor: OutsourceActor,
): OutsourceWorkspace["recheckGrant"] {
  return async (grant) => {
    const installation = await ports.installation(actor, grant.installation_id);
    assertOutsourceInstallation({ ...actor, grant }, installation, ports.now());
  };
}

export async function runOutsourceAgentHttp(
  request: Request,
  raw: unknown,
  ports: AgentPorts,
) {
  guard(request, "external-backroom-outsource", true);
  const packet = delegated.safeParse(raw);
  assert(packet.success, "INVALID_OUTSOURCE_COMMAND", 422);
  const { command } = packet.data;
  const authorize = async () => {
    const { principal, client_id } = await ports.authorizeAgent();
    assert(ports.isWorkspace(principal), "EXTERNAL_AUTHORITY_DENIED", 403);
    const installed = await ports.installation(
      principal,
      principal.installation_id,
    );
    return {
      actor: outsourceActor(
        principal,
        installed,
        client_id,
        command.room_id,
        ports.now(),
      ),
      client_id,
    };
  };
  const original = await authorize();
  const { actor, client_id } = original;
  const host = await ports.open(actor, undefined, client_id);
  const result = await runOutsourceWorkspace(
    {
      ...host,
      actor,
      room_id: actor.room_id,
      session: undefined,
      now: () => ports.now(),
      accept: undefined,
      recheckGrant: grantCheck(ports, actor),
      refresh: async () => {
        assert(
          hash(await authorize()) === hash(original),
          "EXTERNAL_AUTHORITY_CHANGED",
          403,
        );
      },
    },
    command,
  );
  return outsourceStatus.parse(result);
}

export async function runOutsourceOwnerHttp<S extends CoreSessionBinding>(
  request: Request,
  raw: unknown,
  ports: OwnerPorts<S>,
) {
  guard(request, "owner-backroom-outsource");
  const packet = owner.safeParse(raw);
  assert(packet.success, "INVALID_OUTSOURCE_COMMAND", 422);
  const { command } = packet.data;
  const binding = sessionBinding(packet.data.session);
  const bindingHash = hash(binding);
  const resolve = async () => {
    const current = await ports.authorizeOwner(binding);
    assert(
      current.session &&
        hash(current.session) === bindingHash &&
        current.session.expires_at_ms > ports.now() &&
        current.session.scope.owner_id === current.principal.owner_id &&
        current.session.scope.project_id === current.principal.project_id &&
        ports.isWorkspace(current.principal),
      "OUTSOURCE_OWNER_REQUIRED",
      403,
    );
    return current;
  };
  const original = await resolve();
  const fingerprint = hash(original);
  const { owner_id, project_id } = original.principal;
  const actor = { owner_id, project_id, room_id: command.room_id, grant: null };
  const host = await ports.open(actor, original.session, undefined);
  return runOutsourceWorkspace(
    {
      ...host,
      actor,
      room_id: actor.room_id,
      session: original.session,
      now: () => ports.now(),
      recheckGrant: grantCheck(ports, actor),
      refresh: async () => {
        assert(
          hash(await resolve()) === fingerprint,
          "OUTSOURCE_ACTOR_CHANGED",
          403,
        );
      },
    },
    command,
  );
}

export async function runOutsourceReceiverHttp(
  request: Request,
  raw: unknown,
  resolve: (query: OutsourceReceiverQuery) => Promise<OutsourceReceiver>,
) {
  guard(request, "outsource-receiver");
  const packet = outsourceReceiverQuery.safeParse(raw);
  assert(packet.success, "INVALID_OUTSOURCE_COMMAND", 422);
  return resolve(packet.data);
}
