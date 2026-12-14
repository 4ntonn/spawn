import { assert, hash, rows, type SqlLike } from "../common";
import {
  authorizeOutsourceHandoff,
  createOutsourceProposal,
  outsourceProposalId,
  type OutsourceAuthority,
  type OutsourceProposal,
} from "./owner-approved-outsource";
import {
  outsourceAgentCommand,
  outsourceOwnerCommand,
  outsourceStatus,
  type OutsourceOwnerCommand,
  type OutsourceRequest,
  type OutsourceStatus,
} from "./owner-approved-outsource-contracts";

export interface OutsourceGrant {
  installation_id: string;
  bot_id: string;
  grant_epoch: number;
  grant_hash: string;
  room_policy_revision: number | null;
  expires_at_ms: number;
}
export interface OutsourceActor {
  owner_id: string;
  project_id: string;
  room_id: string;
  grant: OutsourceGrant | null;
}
export type OutsourceAcceptance = ReturnType<
  typeof authorizeOutsourceHandoff
> & { key: string };
type Outcome = "accepted" | "delivered" | "failed" | "cancelled" | "expired";
export interface OutsourceJournalHost {
  sql: SqlLike;
  now(): number;
  /** Runs synchronously inside an authenticated transaction on this same SQL store. */
  authorized<T>(fn: (actor: OutsourceActor) => T): T;
  /** Resolve remote pins first; return a synchronous re-read of the local originals. */
  prepare(
    request: OutsourceRequest,
    grant: OutsourceGrant | null,
  ): Promise<() => OutsourceAuthority>;
  accept?(
    binding: OutsourceAcceptance,
    assertCurrent: () => void,
  ): Promise<void>;
  /** Pure lookup by the native acceptance command key, not just the commission ID. */
  outcome(proposal: OutsourceProposal, key: string): Outcome | null;
}
interface RecordBody {
  proposal: OutsourceProposal;
  grant: OutsourceGrant | null;
  status: "approval_required" | "cancelled" | "issued";
  decision_hash: string | null;
  issued: OutsourceAcceptance | null;
}
type Decision = Extract<
  OutsourceOwnerCommand,
  { action: "approve" | "cancel" }
>;
const scopeOf = (
  actor: Pick<OutsourceActor, "owner_id" | "project_id" | "room_id">,
) => hash([actor.owner_id, actor.project_id, actor.room_id]);

function read(
  sql: SqlLike,
  actor: OutsourceActor,
  id: string,
): RecordBody | undefined {
  if (
    !rows(
      sql,
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='owner_outsource_v1'",
    ).length
  )
    return;
  const [row] = rows<{ body: string; body_hash: string }>(
    sql,
    "SELECT body,body_hash FROM owner_outsource_v1 WHERE id=? AND scope=?",
    id,
    scopeOf(actor),
  );
  if (!row) return;
  const body: RecordBody = JSON.parse(row.body);
  assert(
    hash(body) === row.body_hash &&
      body.proposal.proposal_id === id &&
      scopeOf(body.proposal.source) === scopeOf(actor),
    "OUTSOURCE_JOURNAL_MISMATCH",
    500,
  );
  assert(
    !actor.grant || hash(actor.grant) === hash(body.grant),
    "NOT_FOUND",
    404,
  );
  return body;
}

function insert(
  sql: SqlLike,
  actor: OutsourceActor,
  proposal: OutsourceProposal,
) {
  const body: RecordBody = {
    proposal,
    grant: actor.grant,
    status: "approval_required",
    decision_hash: null,
    issued: null,
  };
  const scope = scopeOf(actor);
  sql.exec(
    "CREATE TABLE IF NOT EXISTS owner_outsource_v1(id TEXT PRIMARY KEY,scope TEXT NOT NULL,commission TEXT NOT NULL,decision_key TEXT UNIQUE,body TEXT NOT NULL,body_hash TEXT NOT NULL,UNIQUE(scope,commission))",
  );
  assert(
    !rows(
      sql,
      "SELECT 1 FROM owner_outsource_v1 WHERE scope=? AND commission=?",
      scope,
      proposal.quote.commission_id,
    ).length,
    "OUTSOURCE_QUOTE_BOUND",
    409,
  );
  const [count] = rows<{ n: number }>(
    sql,
    "SELECT COALESCE(MAX(rowid),0) AS n FROM owner_outsource_v1",
  );
  assert(count.n < 200000, "OUTSOURCE_JOURNAL_FULL", 503);
  sql.exec(
    "INSERT INTO owner_outsource_v1 VALUES(?,?,?,NULL,?,?)",
    proposal.proposal_id,
    scope,
    proposal.quote.commission_id,
    JSON.stringify(body),
    hash(body),
  );
  return body;
}

function decide(
  sql: SqlLike,
  actor: OutsourceActor,
  body: RecordBody,
  decision: Decision,
  issued: OutsourceAcceptance | null,
) {
  const token = hash([
    scopeOf(actor),
    actor.grant,
    decision.action,
    decision.idempotency_key,
  ]);
  assert(
    !rows(sql, "SELECT 1 FROM owner_outsource_v1 WHERE decision_key=?", token)
      .length,
    "IDEMPOTENCY_CONFLICT",
    409,
  );
  const next: RecordBody = {
    ...body,
    status: issued ? "issued" : "cancelled",
    decision_hash: hash([actor, decision]),
    issued,
  };
  sql.exec(
    "UPDATE owner_outsource_v1 SET decision_key=?,body=?,body_hash=? WHERE id=? AND scope=? AND decision_key IS NULL AND body_hash=?",
    token,
    JSON.stringify(next),
    hash(next),
    body.proposal.proposal_id,
    scopeOf(actor),
    hash(body),
  );
  assert(
    rows(
      sql,
      "SELECT 1 FROM owner_outsource_v1 WHERE id=? AND scope=? AND decision_key=? AND body_hash=? AND body=?",
      body.proposal.proposal_id,
      scopeOf(actor),
      token,
      hash(next),
      JSON.stringify(next),
    ).length === 1,
    "OUTSOURCE_STALE_PROPOSAL",
    409,
  );
  return next;
}

export class OutsourceJournal {
  constructor(private readonly host: OutsourceJournalHost) {}
  private status(body: RecordBody): OutsourceStatus {
    const { proposal: p, issued } = body;
    let status: OutsourceStatus["status"] = body.status;
    if (issued) status = this.host.outcome(p, issued.key) ?? "issued";
    else if (
      status === "approval_required" &&
      this.host.now() >= p.quote.expires_at_ms
    )
      status = "expired";
    return outsourceStatus.parse({
      schema_version: "spawn.outsource-status.v1",
      proposal_id: p.proposal_id,
      revision: issued || body.decision_hash ? 2 : 1,
      request_hash: p.request_hash,
      status,
      authorizes_charge: false,
      expires_at_ms: issued?.expires_at_ms ?? p.quote.expires_at_ms,
      service_id: p.request.service_id,
      service_hash: p.request.service_hash,
      capability: p.request.capability,
    });
  }

  private tx<T>(
    command: OutsourceOwnerCommand,
    actor: OutsourceActor,
    fn: (current: RecordBody | undefined) => T,
  ): T {
    return this.host.authorized((now) => {
      assert(
        hash(now) === hash(actor) && now.room_id === command.room_id,
        "OUTSOURCE_ACTOR_CHANGED",
        403,
      );
      const id =
        command.action === "propose"
          ? outsourceProposalId(actor, command.request.idempotency_key)
          : command.proposal_id;
      const found = read(this.host.sql, actor, id);
      if (command.action === "propose") {
        if (found)
          assert(
            hash(found.proposal.request) === hash(command.request),
            "IDEMPOTENCY_CONFLICT",
            409,
          );
      } else assert(found, "NOT_FOUND", 404);
      return fn(found);
    });
  }

  review(id: string) {
    return this.host.authorized((actor) => {
      assert(!actor.grant, "OUTSOURCE_OWNER_REQUIRED", 403);
      const item = read(this.host.sql, actor, id);
      assert(item, "NOT_FOUND", 404);
      return {
        ...this.status(item),
        request: item.proposal.request,
        quote: item.proposal.quote,
        receiver: item.proposal.receiver,
        source: item.proposal.source,
      };
    });
  }

  async run(raw: unknown): Promise<OutsourceStatus> {
    const actor = this.host.authorized((a) => structuredClone(a));
    const input = (
      actor.grant ? outsourceAgentCommand : outsourceOwnerCommand
    ).safeParse(raw);
    assert(input.success, "INVALID_OUTSOURCE_COMMAND", 422);
    const command = input.data;
    const existing = this.tx(command, actor, (item) => {
      if (command.action === "propose")
        return item
          ? { result: this.status(item) }
          : { request: command.request, grant: actor.grant };
      assert(item, "NOT_FOUND", 404);
      if (command.action === "status") return { result: this.status(item) };
      if (item.decision_hash) {
        assert(
          item.decision_hash === hash([actor, command]),
          "OUTSOURCE_ALREADY_DECIDED",
          409,
        );
        return { result: this.status(item!) };
      }
      const p = item.proposal;
      assert(
        p.revision === command.expected_revision &&
          p.request_hash === command.request_hash,
        "OUTSOURCE_STALE_PROPOSAL",
        409,
      );
      if (command.action === "cancel")
        return {
          result: this.status(
            decide(this.host.sql, actor, item, command, null),
          ),
        };
      assert(this.host.accept, "OUTSOURCE_HANDOFF_UNAVAILABLE", 503);
      return { request: p.request, grant: item.grant };
    });
    if (existing.result) return existing.result;

    const current = await this.host.prepare(existing.request, existing.grant);
    const result = this.tx(command, actor, (item) => {
      if (command.action === "propose") {
        if (item) return { result: this.status(item) };
        const proposal = createOutsourceProposal(command.request, current());
        assert(
          scopeOf(proposal.source) === scopeOf(actor),
          "OUTSOURCE_ACTOR_CHANGED",
          403,
        );
        return { result: this.status(insert(this.host.sql, actor, proposal)) };
      }
      assert(
        command.action === "approve" && !actor.grant && item,
        "OUTSOURCE_OWNER_REQUIRED",
        403,
      );
      if (item.decision_hash) {
        assert(
          item.decision_hash === hash([actor, command]),
          "OUTSOURCE_ALREADY_DECIDED",
          409,
        );
        return { result: this.status(item) };
      }
      const { room_id, ...approval } = command;
      const validate = () =>
        authorizeOutsourceHandoff(
          item.proposal,
          approval,
          current(),
          actor.owner_id,
        );
      const grant = validate();
      const issued = {
        ...grant,
        key: "outsource_" + grant.approval_hash.slice(7),
      };
      decide(this.host.sql, actor, item, command, issued);
      return { issued, validate };
    });
    if (result.result) return result.result;
    // The issued fence commits before awaiting native acceptance. Lost replies
    // and restarts can observe that exact command but never submit a second one.
    assert(command.action === "approve", "OUTSOURCE_OWNER_REQUIRED", 403);
    const { issued, validate } = result;
    await this.host.accept!(issued, () => {
      const row = read(this.host.sql, actor, command.proposal_id);
      assert(
        row?.issued?.key === issued.key &&
          validate().approval_hash === issued.approval_hash,
        "OUTSOURCE_STALE_PROPOSAL",
        409,
      );
    });
    return this.tx(command, actor, (item) => {
      assert(item, "NOT_FOUND", 404);
      return this.status(item);
    });
  }
}

/** A standalone quote remains a normal native quote until it is nominated.
 * A nominated quote cannot take a second path around cancellation or consent.
 * Must run inside the native acceptance command, before any grant or effect. */
export function assertOutsourceNativeAdmission(
  sql: SqlLike,
  principal: { owner_id: string; project_id: string },
  commission: { commission_id: string; source_room_id: string },
  key: string,
  input: { expected_revision: number; quote_hash: string },
  assertCurrent?: () => void,
) {
  const actor: OutsourceActor = {
    owner_id: principal.owner_id,
    project_id: principal.project_id,
    room_id: commission.source_room_id,
    grant: null,
  };
  const [reservation] = rows(
    sql,
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='owner_outsource_v1'",
  ).length
    ? rows<{ id: string }>(
        sql,
        "SELECT id FROM owner_outsource_v1 WHERE scope=? AND commission=?",
        scopeOf(actor),
        commission.commission_id,
      )
    : [];
  if (!reservation) {
    assert(!assertCurrent, "OUTSOURCE_STALE_PROPOSAL", 409);
    return;
  }
  const record = read(sql, actor, reservation.id),
    issued = record?.issued;
  assert(
    record?.status === "issued" &&
      issued &&
      issued.commission_id === commission.commission_id &&
      issued.key === key &&
      hash(input) ===
        hash({
          expected_revision: issued.expected_revision,
          quote_hash: issued.quote_hash,
        }) &&
      assertCurrent,
    "OUTSOURCE_APPROVAL_REQUIRED",
    409,
  );
  assert(assertCurrent() === undefined, "OUTSOURCE_STALE_PROPOSAL", 409);
}
