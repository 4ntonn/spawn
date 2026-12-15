import { describe, expect, it } from "vitest";
import { success } from "../src/http";

describe("success response headers", () => {
  it("sends headers passed as an array of pairs", () => {
    const res = success({ ok: true }, 200, [["x-room", "abc"]]);
    expect(res.headers.get("x-room")).toBe("abc");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("sends headers passed as a Headers instance", () => {
    const res = success({ ok: true }, 201, new Headers({ "x-room": "def" }));
    expect(res.status).toBe(201);
    expect(res.headers.get("x-room")).toBe("def");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("keeps a caller-set cache policy in any header form", () => {
    const res = success({ ok: true }, 200, [["Cache-Control", "private"]]);
    expect(res.headers.get("cache-control")).toBe("private");
  });
});
