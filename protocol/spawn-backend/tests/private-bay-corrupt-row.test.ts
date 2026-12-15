import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { hash, type SqlLike } from "../src/common";
import {
  privateBayInput,
  privateBayRequest,
  type BayAuthority,
  type BayRoom,
} from "../src/core/private-bay";
import {
  privateBayEligibility,
  privateBayLayout,
} from "../../src/features/backrooms/privateBaySlots";

const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

function room(index: number): BayRoom {
  return {
    room_id: "room_" + index.toString(16).padStart(32, "0"),
    name: "Synthetic room " + index,
    revision: 2,
    campus: "C01",
    manifest: "a".repeat(64),
    lease: 1,
  };
}

function fixture() {
  const db = new DatabaseSync(":memory:");
  databases.push(db);
  const sql: SqlLike = {
    exec: <T>(query: string, ...args: unknown[]) =>
      db.prepare(query).all(...(args as SQLInputValue[])) as T[],
  };
  db.exec(
    "CREATE TABLE commands(route, key, input, PRIMARY KEY(route,key))",
  );
  const authority: BayAuthority = {
    owner_id: "owner_fixture",
    project_id: "project_fixture",
    rooms: [room(1), room(2)],
    command(route, key, input, write) {
      const prior = db
        .prepare("SELECT input FROM commands WHERE route=? AND key=?")
        .get(route, key);
      if (prior) return;
      write();
      db.prepare("INSERT INTO commands VALUES (?,?,?)").run(
        route,
        key,
        hash(input),
      );
    },
  };
  const observe = () =>
    privateBayRequest(sql, authority, privateBayInput("GET", "", null));
  const mount = (target: BayRoom, key: string) =>
    privateBayRequest(
      sql,
      authority,
      privateBayInput("POST", key, {
        action: "mount",
        room_id: target.room_id,
        expected_revision: target.revision,
        expected_generation: 0,
        layout: privateBayLayout,
        eligibility: privateBayEligibility,
      }),
    );
  return { db, authority, observe, mount };
}

describe("private-bay corrupt mount rows", () => {
  it("refuses a negative generation instead of listing it as the next expected generation", () => {
    const { db, observe, mount } = fixture();
    expect(mount(room(1), "a").rooms[0]).toMatchObject({
      generation: 1,
      state: "mounted",
    });
    db.exec("UPDATE private_bay_mounts SET generation=-1");
    expect(() => observe()).toThrow("PRIVATE_BAY_CORRUPT");
  });

  it("refuses two current rooms mounted in the same slot", () => {
    const { db, authority, observe } = fixture();
    db.exec(
      `CREATE TABLE private_bay_mounts (
        owner TEXT NOT NULL, project TEXT NOT NULL, room_id TEXT NOT NULL,
        revision INTEGER NOT NULL, generation INTEGER NOT NULL,
        campus TEXT NOT NULL, manifest TEXT NOT NULL, lease INTEGER NOT NULL,
        layout TEXT NOT NULL, slot TEXT)`,
    );
    for (const target of authority.rooms) {
      db.prepare(
        "INSERT INTO private_bay_mounts VALUES (?,?,?,?,?,?,?,?,?,?)",
      ).run(
        authority.owner_id,
        authority.project_id,
        target.room_id,
        target.revision,
        1,
        target.campus,
        target.manifest,
        target.lease,
        privateBayLayout,
        "C01-P05",
      );
    }
    expect(() => observe()).toThrow("PRIVATE_BAY_CORRUPT");
  });
});
