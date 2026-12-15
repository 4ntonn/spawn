import { z } from "zod";
import {
  assert,
  bytes,
  hasVisibleText,
  hash,
  id,
  noSecrets,
  rows,
  type SqlLike,
} from "../common";
import type { Principal } from "../contracts";
import type { CoreSessionBinding } from "../session-fence";

// Direct, owner-authored inquiries only. No room material is loaded into a
// request. Quotes, runs, replies and child commissions need separate authority.
const room = z.string().regex(/^room_[A-Za-z0-9_-]{1,155}(?![\s\S])/);
const revision = z.int().positive();
const key = z.string().regex(/^[\x21-\x7e]{1,160}(?![\s\S])/);
const service = z
  .string()
  .max(160)
  .regex(/^[a-z0-9][a-z0-9._-]*(?![\s\S])/);
const reference = z.string().regex(/^inquiry_[a-f0-9]{32}$/);
// The brief is the inquiry the target room reads, so trim() is not enough:
// a brief of only zero-width/Braille-blank characters delivered a blank
// inquiry into the inbox, and embedded bidi overrides, C1 controls or a
// lone surrogate spoof or corrupt the text that is shown. Refuse those
// like the other display-text fields; tab/newline and ZWNJ/ZWJ shaping
// inside visible text stay allowed.
const brief = z
  .string()
  .min(1)
  .max(2048)
  .refine(
    (s) =>
      hasVisibleText(s) &&
        !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(s) &&
      bytes(s) <= 4096 &&
      noSecrets(s) &&
      !/[\x00-\x08\x0b-\x0c\x0e-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u206f]|\udb40[\udc00-\udc7f\udd00-\uddef]/.test(s),
  );
const admission = z.strictObject({
  expected_revision: revision,
  expected_admission_revision: z.int().nonnegative(),
  enabled: z.boolean(),
});
const submission = z.strictObject({
  expected_revision: revision,
  target_room_id: room,
  service_id: service,
  admission_revision: revision,
  quoted_brief: brief,
  parent_request_id: reference.optional(),
});
export const capabilityCommand = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("configure"),
    room_id: room,
    key,
    body: admission,
  }),
  z.strictObject({
    action: z.literal("send"),
    room_id: room,
    key,
    body: submission,
  }),
  z.strictObject({ action: z.literal("status"), room_id: room, key }),
  z.strictObject({ action: z.literal("read"), room_id: room }),
  z.strictObject({
    action: z.literal("inbox"),
    room_id: room,
    cursor: z.int().nonnegative(),
  }),
]);
type Command = z.infer<typeof capabilityCommand>;
type Write = Extract<Command, { action: "configure" | "send" }>;
export const capabilityPath =
  /^\/api\/v1\/rooms\/(room_[A-Za-z0-9_-]{1,155})\/(capability-admission|capability-requests(?:\/status)?)$/;
export function capabilityInput(
  match: RegExpExecArray,
  request: Request,
  body: unknown,
) {
  const [, room_id, route] = match;
  const params = new URL(request.url).searchParams;
  const post = request.method === "POST";
  const action =
    route === "capability-admission"
      ? post
        ? "configure"
        : "read"
      : route.endsWith("/status")
        ? "status"
        : post
          ? "send"
          : "inbox";
  assert(
    request.method === "GET" || (post && action !== "status"),
    "METHOD_NOT_ALLOWED",
    405,
  );
  assert(
    !params.size ||
      (action === "inbox" &&
        params.size === 1 &&
        /^(0|[1-9][0-9]{0,15})$/.test(params.get("cursor") ?? "")),
    "INVALID_CAPABILITY_QUERY",
    422,
  );
  const original = request.headers.get("idempotency-key");
  if (post || action === "status")
    assert(key.safeParse(original).success, "IDEMPOTENCY_KEY_REQUIRED", 400);
  const parsed = capabilityCommand.safeParse({
    action,
    room_id,
    ...(post
      ? { key: original, body }
      : action === "status"
        ? { key: original }
        : action === "inbox"
          ? { cursor: Number(params.get("cursor")) }
          : {}),
  });
  assert(parsed.success, "INVALID_BODY", 422);
  return parsed.data;
}

export const capabilityScope = (
  owner: Pick<Principal, "owner_id" | "project_id">,
) => hash(["capability-owner.v1", owner.owner_id, owner.project_id]);
const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
export const receiverPin = z.strictObject({
  room_id: room,
  scope: digest,
  revision,
  services: z.array(service).min(1).max(64),
  manifest_sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable(),
});
export type ReceiverPin = z.infer<typeof receiverPin>;
export const sourcePin = z.strictObject({
  room_id: room,
  scope: digest,
  revision,
  running: z.boolean(),
  published: z.boolean(),
});
interface Authority {
  sql: SqlLike;
  // WithCurrentManagedSession fences entry and exit of the same SQL transaction.
  authorized<T>(
    binding: CoreSessionBinding,
    run: (principal: Principal) => T,
  ): T;
  observe(binding: CoreSessionBinding, roomId: string): Promise<unknown>;
  resolve(roomId: string): Promise<unknown>;
  now(): number;
}

function table(sql: SqlLike, name: string) {
  return (
    rows(sql, "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name)
      .length > 0
  );
}
function policy(sql: SqlLike, roomId: string, scope: string) {
  if (!table(sql, "capability_admission")) return;
  return rows<{ generation: number; pin: string | null }>(
    sql,
    "SELECT generation,pin FROM capability_admission WHERE room=? AND scope=?",
    roomId,
    scope,
  )[0];
}
function admitted(sql: SqlLike, target: ReceiverPin) {
  const row = policy(sql, target.room_id, target.scope);
  return row?.pin === hash(target) ? row.generation : null;
}
// Only a verified, current public pin may be matched. No enrollment details
// or owner/project identifiers are returned to the anonymous caller.
export function publicAdmissions(sql: SqlLike, raw: unknown) {
  return z
    .array(receiverPin)
    .max(20)
    .parse(raw)
    .map((pin) => admitted(sql, pin));
}

function prior(sql: SqlLike, original: string, command?: Write) {
  if (!table(sql, "capability_receipts")) return;
  const [r] = rows<{ request_hash: string; receipt: string }>(
    sql,
    "SELECT request_hash,receipt FROM capability_receipts WHERE original=?",
    original,
  );
  if (!r) return;
  if (command)
    assert(r.request_hash === hash(command), "IDEMPOTENCY_CONFLICT", 409);
  return JSON.parse(r.receipt);
}

// This journal shares the session actor. Bound total retained originals,
// including configuration churn. Never evict a receipt and reopen its key.
// At capacity each open grant still has one reserved withdrawal.
function requireJournalSpace(sql: SqlLike, withdrawingActive: boolean) {
  if (withdrawingActive || !table(sql, "capability_receipts")) return;
  const last = rows<{ n: number }>(
    sql,
    "SELECT COALESCE(MAX(rowid),0) AS n FROM capability_receipts",
  )[0];
  assert(last.n < 200_000, "CAPABILITY_JOURNAL_FULL", 503);
}

function record(
  sql: SqlLike,
  original: string,
  command: Write,
  receipt: unknown,
) {
  sql.exec(
    "CREATE TABLE IF NOT EXISTS capability_receipts(original TEXT PRIMARY KEY,request_hash TEXT NOT NULL,receipt TEXT NOT NULL)",
  );
  sql.exec(
    "INSERT INTO capability_receipts VALUES(?,?,?)",
    original,
    hash(command),
    JSON.stringify(receipt),
  );
  return receipt;
}

// Only this authority can write lineage. A parent binds a previous recipient,
// never rights to the previous principal, brief, result, or spending limit.
function lineage(
  sql: SqlLike,
  owner: string,
  source: string,
  parent?: string,
): string[] {
  if (!parent) return [source];
  const row =
    table(sql, "capability_inbox") &&
    rows<{ chain: string; generation: number }>(
      sql,
      "SELECT chain,generation FROM capability_inbox WHERE request=? AND receiver=? AND destination=?",
      parent,
      owner,
      source,
    )[0];
  assert(
    row && policy(sql, source, owner)?.generation === row.generation,
    "CAPABILITY_PARENT_DENIED",
    403,
  );
  const ids = z.array(room).min(2).max(16).parse(JSON.parse(row.chain));
  assert(
    ids.at(-1) === source && new Set(ids).size === ids.length,
    "CAPABILITY_PARENT_DENIED",
    403,
  );
  return ids;
}

function inbox(sql: SqlLike, target: ReceiverPin, cursor: number) {
  const generation = admitted(sql, target);
  assert(generation !== null, "CAPABILITY_ADMISSION_DENIED", 403);
  const records = table(sql, "capability_inbox")
    ? rows<{ message: string }>(
        sql,
        "SELECT message FROM capability_inbox WHERE receiver=? AND destination=? AND generation=? ORDER BY sequence LIMIT 21 OFFSET ?",
        target.scope,
        target.room_id,
        generation,
        cursor,
      )
    : [];
  return {
    items: records.slice(0, 20).map((x) => JSON.parse(x.message)),
    next_cursor: records.length > 20 ? String(cursor + 20) : null,
  };
}

function deliver(
  sql: SqlLike,
  command: Extract<Write, { action: "send" }>,
  principal: Principal,
  target: ReceiverPin,
  now: number,
) {
  const body = command.body;
  const sender = capabilityScope(principal);
  const generation = admitted(sql, target);
  assert(generation !== null, "CAPABILITY_ADMISSION_DENIED", 403);
  assert(
    generation === body.admission_revision,
    "CAPABILITY_REVISION_CONFLICT",
    409,
  );
  assert(
    target.services.includes(body.service_id),
    "CAPABILITY_SERVICE_DENIED",
    403,
  );
  const chain = lineage(sql, sender, command.room_id, body.parent_request_id);
  assert(!chain.includes(target.room_id), "CAPABILITY_CYCLE", 409);
  assert(chain.length < 16, "CAPABILITY_DEPTH", 409);
  // Keep the entire recipient DTO separate from the source journal and lineage.
  const request_id = id("inquiry");
  const message = {
    request_id,
    service_id: body.service_id,
    quoted_brief: body.quoted_brief,
    rights_scope: "inquiry_only",
    authorizes_charge: false,
    received_at_ms: now,
  };
  const audit = {
    used: {
      room_id: target.room_id,
      service_id: body.service_id,
      manifest_sha256: target.manifest_sha256,
      admission_revision: body.admission_revision,
    },
    crossed_digest: hash(message),
    rights_scope: message.rights_scope,
    authorizing_principal_id: principal.owner_id,
  };
  sql.exec(`CREATE TABLE IF NOT EXISTS capability_inbox(
    sequence INTEGER PRIMARY KEY AUTOINCREMENT, request TEXT UNIQUE NOT NULL,receiver TEXT NOT NULL,
    destination TEXT NOT NULL,generation INTEGER NOT NULL,chain TEXT NOT NULL,message TEXT NOT NULL,
    sender TEXT NOT NULL,received INTEGER NOT NULL)`);
  sql.exec(
    "CREATE INDEX IF NOT EXISTS capability_inbox_page ON capability_inbox(receiver,destination,generation,sequence)",
  );
  sql.exec(
    "CREATE INDEX IF NOT EXISTS capability_inbox_sender ON capability_inbox(sender,received)",
  );
  // Prevent an owner from using new keys or additional source rooms to flood
  // this shared mailbox. Exact replay consumes no quota.
  const limit = rows<{ n: number }>(
    sql,
    "SELECT COUNT(*) AS n FROM capability_inbox WHERE sender=? AND received>?",
    sender,
    now - 60000,
  )[0];
  assert(limit.n < 60, "CAPABILITY_RATE_LIMITED", 429);
  sql.exec(
    "INSERT INTO capability_inbox(request,receiver,destination,generation,chain,message,sender,received) VALUES(?,?,?,?,?,?,?,?)",
    request_id,
    target.scope,
    target.room_id,
    body.admission_revision,
    JSON.stringify([...chain, target.room_id]),
    JSON.stringify(message),
    sender,
    now,
  );
  return { state: "committed", request_id, authorizes_charge: false, audit };
}

// An entry exists only while this single AuthVault instance has an uncommitted
// command in flight. No other object writes its receipts. After eviction only
// committed transactions survive. Transport failures are never absence proofs.
export class CapabilityReachability {
  private pending = new Map<string, string>();
  constructor(private host: Authority) {}
  async run(binding: CoreSessionBinding, raw: unknown) {
    const command = capabilityCommand.parse(raw);
    const { sql } = this.host;
    const authorized = <T>(fn: (p: Principal) => T) =>
      this.host.authorized(binding, fn);
    const principal = authorized((p) => p);
    const scope = capabilityScope(principal);
    const original =
      "key" in command
        ? hash([
            scope,
            command.room_id,
            command.action === "configure" ? "configure" : "send",
            command.key,
          ])
        : "";
    const current = <T>(fn: () => T) =>
      authorized((p) => {
        assert(hash(p) === hash(principal), "UNAUTHENTICATED", 401);
        return fn();
      });
    const write =
      command.action === "send" || command.action === "configure"
        ? command
        : null;
    if (write) {
      const receipt = current(() => prior(sql, original, write));
      if (receipt) return receipt;
      const active = this.pending.get(original);
      if (active) {
        assert(active === hash(write), "IDEMPOTENCY_CONFLICT", 409);
        return { state: "unknown", authorizes_charge: false };
      }
      this.pending.set(original, hash(write));
    }
    const check = async <T>(op: () => Promise<T>) => {
      try {
        return await op();
      } finally {
        current(() => {});
      }
    };
    try {
      const start = this.host.now();
      const observe = async () => {
        const pin = sourcePin.parse(
          await check(() => this.host.observe(binding, command.room_id)),
        );
        assert(
          pin.room_id === command.room_id && pin.scope === scope,
          "ROOM_NOT_OWNER",
          403,
        );
        return pin;
      };
      const source = await observe();
      if (command.action === "status")
        return current(
          () =>
            prior(sql, original) ?? {
              state: this.pending.has(original)
                ? "unknown"
                : "confirmed_absent",
              authorizes_charge: false,
            },
        );
      if (write)
        assert(
          source.revision === write.body.expected_revision,
          "ROOM_VERSION_CONFLICT",
          409,
        );
      const withdrawal =
        command.action === "configure" && !command.body.enabled;
      if (!withdrawal && command.action !== "read")
        assert(source.running, "ROOM_POWERED_OFF", 409);
      const readPolicy = () => policy(sql, command.room_id, scope);
      if (
        command.action === "read" &&
        (!source.published || !readPolicy()?.pin)
      )
        return current(() => ({
          enabled: false,
          admission_revision: readPolicy()?.generation ?? 0,
        }));
      const destination =
        command.action === "send"
          ? command.body.target_room_id
          : command.room_id;
      if (command.action === "send")
        assert(destination !== source.room_id, "CAPABILITY_CYCLE", 409);
      if (command.action !== "send" && !withdrawal)
        assert(source.published, "CAPABILITY_PUBLIC_REQUIRED", 403);
      const resolve = async (roomId: string) => {
        const value = await check(() => this.host.resolve(roomId));
        assert(value, "PUBLIC_BACKROOM_NOT_FOUND", 404);
        const target = receiverPin.parse(value);
        assert(target.room_id === roomId, "CAPABILITY_TARGET_CHANGED", 409);
        return target;
      };
      const target = withdrawal ? null : await resolve(destination);
      // An optional follow-on is a new independent selection. No supplied
      // parent ID can delegate authority, even through two aliases.
      const previous =
        command.action === "send" && command.body.parent_request_id
          ? await resolve(source.room_id)
          : null;
      if (!withdrawal)
        assert(
          hash(await observe()) === hash(source),
          "ROOM_VERSION_CONFLICT",
          409,
        );
      // Publication can be withdrawn while the second Workspace observation
      // is in flight. Re-resolve that exact receiver before committing. The
      // inbox is also fenced by this publication revision on every read.
      if (command.action === "send")
        assert(
          hash(await resolve(destination)) === hash(target),
          "CAPABILITY_TARGET_CHANGED",
          409,
        );
      // No further remote work after the final recipient check. The owner
      // session and receiver consent are checked inside the write transaction.
      return current(() => {
        const now = this.host.now();
        assert(
          now >= start && now - start <= 10000,
          "CAPABILITY_OBSERVATION_EXPIRED",
          409,
        );
        if (command.action !== "send" && target)
          assert(
            target.scope === scope && target.revision === source.revision,
            "CAPABILITY_TARGET_CHANGED",
            409,
          );
        if (command.action === "read")
          return {
            enabled: admitted(sql, target!) !== null,
            admission_revision: readPolicy()?.generation ?? 0,
          };
        if (command.action === "inbox")
          return inbox(sql, target!, command.cursor);
        requireJournalSpace(sql, withdrawal && !!readPolicy()?.pin);
        if (command.action === "configure") {
          const before = readPolicy()?.generation ?? 0;
          assert(
            before === command.body.expected_admission_revision &&
              Number.isSafeInteger(before + 1),
            "CAPABILITY_REVISION_CONFLICT",
            409,
          );
          sql.exec(
            "CREATE TABLE IF NOT EXISTS capability_admission(room TEXT PRIMARY KEY,scope TEXT NOT NULL,generation INTEGER NOT NULL,pin TEXT)",
          );
          const existing = rows<{ scope: string }>(
            sql,
            "SELECT scope FROM capability_admission WHERE room=?",
            source.room_id,
          )[0];
          assert(!existing || existing.scope === scope, "ROOM_NOT_OWNER", 403);
          sql.exec(
            "INSERT INTO capability_admission VALUES(?,?,?,?) ON CONFLICT(room) DO UPDATE SET generation=excluded.generation,pin=excluded.pin",
            source.room_id,
            scope,
            before + 1,
            target ? hash(target) : null,
          );
          return record(sql, original, command, {
            state: "committed",
            enabled: !!target,
            admission_revision: before + 1,
          });
        }
        if (previous)
          assert(
            previous.scope === scope &&
              previous.revision === source.revision &&
              admitted(sql, previous) !== null,
            "CAPABILITY_PARENT_DENIED",
            403,
          );
        return record(
          sql,
          original,
          command,
          deliver(sql, command, principal, target!, now),
        );
      });
    } finally {
      if (write) this.pending.delete(original);
    }
  }
}
