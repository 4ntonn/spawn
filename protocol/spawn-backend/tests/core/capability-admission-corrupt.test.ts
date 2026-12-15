import { describe, expect, it } from "vitest";
import { hash } from "../../src/common";
import { publicAdmissions } from "../../src/core/capability-reachability";
import { TestSql } from "../sql";

describe("stored capability admission rows", () => {
  it("refuses a generation or pin the configure writer cannot have written", () => {
    const sql = new TestSql();
    sql.exec(
      "CREATE TABLE capability_admission(room TEXT PRIMARY KEY,scope TEXT NOT NULL,generation INTEGER NOT NULL,pin TEXT)",
    );
    const pin = {
      room_id: "room_abc",
      scope: "sha256:" + "b".repeat(64),
      revision: 1,
      services: ["inquiry"],
      manifest_sha256: null,
    };
    sql.exec(
      "INSERT INTO capability_admission VALUES(?,?,?,?)",
      pin.room_id,
      pin.scope,
      -1,
      hash(pin),
    );
    expect(() => publicAdmissions(sql, [pin])).toThrow(
      "CAPABILITY_ADMISSION_CORRUPT",
    );
    sql.exec("UPDATE capability_admission SET generation=1");
    expect(publicAdmissions(sql, [pin])).toEqual([1]);
    sql.exec("UPDATE capability_admission SET pin='bogus'");
    expect(() => publicAdmissions(sql, [pin])).toThrow(
      "CAPABILITY_ADMISSION_CORRUPT",
    );
  });
});
