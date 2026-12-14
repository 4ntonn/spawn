import { DomainError, type SqlLike } from "../common";
import { sessionBinding } from "../session-fence";
import {
  observePrivateRunReceipt,
  privateRunReceiptQuery,
} from "./native-agent-runtime-receipt";

type Snapshot = Parameters<typeof observePrivateRunReceipt>[1];

/** A cold actor supplies its retained SQL and identity without constructing
 * the serving service. These ports do not install authority or create tables. */
export interface ReceiptActorState {
  id: { toString(): string };
  storage: { sql: SqlLike; transactionSync<T>(read: () => T): T };
}
export interface ReceiptWorkspaceNamespace {
  idFromName(name: string): { toString(): string };
}

/** Internal native RPC boundary, never an authorization path by itself.
 * The Worker obtains a managed owner snapshot directly from AuthVault and
 * rechecks it after this read. The actor independently requires its own ID,
 * retained principal and destination session. No Workspace service startup. */
export function workspacePrivateRunReceipt(
  ctx: ReceiptActorState,
  workspaces: ReceiptWorkspaceNamespace,
  snapshot: Snapshot,
  input: unknown,
): { run_id: string } | null {
  try {
    const query = privateRunReceiptQuery.safeParse(input);
    if (!query.success) return null;
    const binding = sessionBinding(snapshot.binding);
    const { owner_id, project_id } = binding.scope;
    if (
      snapshot.principal.owner_id !== owner_id ||
      snapshot.principal.project_id !== project_id ||
      workspaces.idFromName(owner_id + ":" + project_id).toString() !==
        ctx.id.toString()
    )
      return null;
    return ctx.storage.transactionSync(() =>
      observePrivateRunReceipt(
        ctx.storage.sql as unknown as SqlLike,
        { principal: snapshot.principal, binding },
        query.data,
        Date.now(),
      ),
    );
  } catch (error) {
    // Absent rows, mismatched authority and a stale lease are indistinguishable.
    // Storage faults must not leak SQL, RPC input or idempotency material.
    if (error instanceof DomainError && error.status < 500) return null;
    throw new Error("ROOM_AGENT_RECEIPT_UNAVAILABLE");
  }
}
