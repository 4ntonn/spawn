import { z } from "zod";
import {
  browserRequestOrigin,
  type AppOriginEnvironment,
} from "../app-origins";
import { assert, DomainError, hash } from "../common";
import type { Principal } from "../contracts";
import { failure, success } from "../http";
import { sessionBinding, type CoreSessionBinding } from "../session-fence";
import {
  privateRunReceiptInput,
  type PrivateRunReceiptQuery,
} from "./native-agent-runtime-receipt";

type Snapshot = { principal: Principal; binding: CoreSessionBinding };
const pointer = z.strictObject({
  run_id: z.string().regex(/^local_run_[a-f0-9]{32}$(?![\s\S])/),
});

/** Bind only to an authenticated cookie observer and a read-only Workspace
 * entry. The latter must verify its own actor ID, execute the SQL observation
 * synchronously and return null on absent authority or a missing receipt.
 *
 * The composed Worker uses the native host before creating a serving preset.
 * Neither a previous session-install ACK nor the serving preset is sufficient:
 * its constructor can run SDK migrations even for a synchronous method.
 */
export interface PrivateRunReceiptHost {
  observeSession(origin: string): Promise<Snapshot | null>;
  readExisting?: (
    workspace: string,
    session: Snapshot,
    query: PrivateRunReceiptQuery,
  ) => Promise<unknown>;
  now(): number;
}

async function active(host: PrivateRunReceiptHost, origin: string) {
  const current = await host.observeSession(origin);
  if (!current) return null;
  const binding = sessionBinding(current.binding);
  const { owner_id, project_id } = current.principal;
  const now = host.now();
  if (
    owner_id !== binding.scope.owner_id ||
    project_id !== binding.scope.project_id ||
    !Number.isSafeInteger(now) ||
    now <= 0 ||
    binding.expires_at_ms <= now
  )
    return null;
  return { principal: current.principal, binding };
}

export async function privateRunReceiptResponse(
  request: Request,
  env: AppOriginEnvironment,
  host: PrivateRunReceiptHost,
): Promise<Response> {
  let query: PrivateRunReceiptQuery, origin: string;
  try {
    query = privateRunReceiptInput(request);
    origin = browserRequestOrigin(request, env);
    const source = request.headers.get("origin");
    assert(
      !request.headers.has("authorization") &&
        (source === null || source === origin),
      "ORIGIN_MISMATCH",
      403,
    );
  } catch (error) {
    return failure(error);
  }
  const unauthenticated = () =>
    failure(new DomainError("UNAUTHENTICATED", 401));
  const unavailable = () =>
    failure(new DomainError("ROOM_AGENT_RECEIPT_UNAVAILABLE", 503));
  try {
    const captured = await active(host, origin);
    if (!captured) return unauthenticated();
    if (!host.readExisting) return unavailable();
    const digest = hash(captured);
    const { owner_id, project_id } = captured.binding.scope;
    const result = await host.readExisting(
      owner_id + ":" + project_id,
      captured,
      query,
    );
    const current = await active(host, origin);
    if (!current || hash(current) !== digest) return unauthenticated();
    if (result === null)
      return failure(new DomainError("ROOM_AGENT_RUN_NOT_FOUND", 404));
    const parsed = pointer.safeParse(result);
    return parsed.success ? success(parsed.data) : unavailable();
  } catch {
    // Do not serialize RPC errors or parser diagnostics containing input.
    return unavailable();
  }
}
