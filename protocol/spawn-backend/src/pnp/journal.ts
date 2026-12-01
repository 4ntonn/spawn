import { assert, hash, rows, type SqlLike } from "../common";

export interface PnpJournalRecord {
  workflow_id: string;
  room_id: string;
  revision: number;
  fence: number;
}
export interface PnpEffect {
  effect_key: string;
  workflow_id: string;
  kind: string;
  request_hash: string;
  request: unknown;
  state: "pending" | "unknown" | "complete";
  response: unknown;
}

export class PnpJournal<T extends PnpJournalRecord> {
  constructor(
    private sql: SqlLike,
    private atomic: <R>(fn: () => R) => R,
  ) {
    sql.exec(
      "CREATE TABLE IF NOT EXISTS pnp_rooms(room_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, workflow_id TEXT)",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS pnp_workflows(workflow_id TEXT PRIMARY KEY, room_id TEXT NOT NULL, body TEXT NOT NULL)",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS pnp_commands(room_id TEXT NOT NULL, command_key TEXT NOT NULL, body_hash TEXT NOT NULL, workflow_id TEXT NOT NULL, PRIMARY KEY(room_id,command_key))",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS pnp_effects(effect_key TEXT PRIMARY KEY, workflow_id TEXT NOT NULL, body TEXT NOT NULL)",
    );
  }

  revision(room: string): number {
    return (
      rows<{ revision: number }>(
        this.sql,
        "SELECT revision FROM pnp_rooms WHERE room_id=?",
        room,
      )[0]?.revision ?? 0
    );
  }

  current(room: string): T | null {
    const row = rows<{ workflow_id: string }>(
      this.sql,
      "SELECT workflow_id FROM pnp_rooms WHERE room_id=?",
      room,
    )[0];
    return row?.workflow_id ? this.get(row.workflow_id) : null;
  }

  get(id: string): T {
    const row = rows<{ body: string }>(
      this.sql,
      "SELECT body FROM pnp_workflows WHERE workflow_id=?",
      id,
    )[0];
    assert(row, "PNP_WORKFLOW_NOT_FOUND", 404);
    return JSON.parse(row.body) as T;
  }

  all(): T[] {
    return rows<{ body: string }>(
      this.sql,
      "SELECT body FROM pnp_workflows ORDER BY workflow_id",
    ).map((row) => JSON.parse(row.body) as T);
  }

  command(
    room: string,
    key: string,
    body: unknown,
    expected: number,
    apply: (current: T | null) => T,
  ): { record: T; replayed: boolean } {
    assert(
      /^[A-Za-z0-9_.:-]{8,200}$/.test(key),
      "IDEMPOTENCY_KEY_REQUIRED",
      422,
    );
    return this.atomic(() => {
      const prior = rows<{ body_hash: string; workflow_id: string }>(
        this.sql,
        "SELECT body_hash,workflow_id FROM pnp_commands WHERE room_id=? AND command_key=?",
        room,
        key,
      )[0];
      if (prior) {
        assert(prior.body_hash === hash(body), "IDEMPOTENCY_KEY_CONFLICT", 409);
        return { record: this.get(prior.workflow_id), replayed: true };
      }
      assert(this.revision(room) === expected, "REVISION_CONFLICT", 409);
      const record = apply(this.current(room));
      assert(record.room_id === room, "PNP_ROOM_MISMATCH", 409);
      record.revision = expected + 1;
      this.sql.exec(
        "INSERT INTO pnp_workflows(workflow_id,room_id,body) VALUES(?,?,?) ON CONFLICT(workflow_id) DO UPDATE SET body=excluded.body",
        record.workflow_id,
        room,
        JSON.stringify(record),
      );
      this.sql.exec(
        "INSERT INTO pnp_rooms(room_id,revision,workflow_id) VALUES(?,?,?) ON CONFLICT(room_id) DO UPDATE SET revision=excluded.revision,workflow_id=excluded.workflow_id",
        room,
        record.revision,
        record.workflow_id,
      );
      this.sql.exec(
        "INSERT INTO pnp_commands(room_id,command_key,body_hash,workflow_id) VALUES(?,?,?,?)",
        room,
        key,
        hash(body),
        record.workflow_id,
      );
      return { record, replayed: false };
    });
  }

  update(id: string, apply: (record: T) => void): T {
    return this.atomic(() => {
      const record = this.get(id);
      const current = this.current(record.room_id);
      apply(record);
      if (current?.workflow_id === id) {
        record.revision = this.revision(record.room_id) + 1;
        this.sql.exec(
          "UPDATE pnp_rooms SET revision=? WHERE room_id=?",
          record.revision,
          record.room_id,
        );
      }
      this.sql.exec(
        "UPDATE pnp_workflows SET body=? WHERE workflow_id=?",
        JSON.stringify(record),
        id,
      );
      return record;
    });
  }

  intent(
    workflow: string,
    key: string,
    kind: string,
    request: unknown,
  ): { effect: PnpEffect; fresh: boolean } {
    return this.atomic(() => {
      const prior = this.effect(key);
      if (prior) {
        assert(
          prior.workflow_id === workflow &&
            prior.kind === kind &&
            prior.request_hash === hash(request),
          "PNP_EFFECT_CONFLICT",
          409,
        );
        return { effect: prior, fresh: false };
      }
      const effect: PnpEffect = {
        effect_key: key,
        workflow_id: workflow,
        kind,
        request_hash: hash(request),
        request,
        state: "pending",
        response: null,
      };
      this.sql.exec(
        "INSERT INTO pnp_effects(effect_key,workflow_id,body) VALUES(?,?,?)",
        key,
        workflow,
        JSON.stringify(effect),
      );
      return { effect, fresh: true };
    });
  }

  effect(key: string): PnpEffect | null {
    const row = rows<{ body: string }>(
      this.sql,
      "SELECT body FROM pnp_effects WHERE effect_key=?",
      key,
    )[0];
    return row ? (JSON.parse(row.body) as PnpEffect) : null;
  }

  settle(key: string, state: "unknown" | "complete", response: unknown): void {
    this.atomic(() => {
      const effect = this.effect(key);
      assert(effect, "PNP_EFFECT_NOT_FOUND", 404);
      if (effect.state === "complete") {
        assert(
          state === "complete" && hash(effect.response) === hash(response),
          "PNP_ORIGINAL_CHANGED",
          409,
        );
        return;
      }
      effect.state = state;
      effect.response = response;
      this.sql.exec(
        "UPDATE pnp_effects SET body=? WHERE effect_key=?",
        JSON.stringify(effect),
        key,
      );
    });
  }
}
