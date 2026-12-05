import { describe, expect, it } from "vitest";
import {
  PublisherClient,
  PublisherFailure,
  type SocialScope,
} from "../src/social/publisher-client";

const HMAC_KEY = Buffer.alloc(32, 9).toString("base64");

function makeClient() {
  return new PublisherClient({
    binding: { fetch: async () => new Response('{"ok":true}', { status: 200 }) },
    hmacKey: HMAC_KEY,
    issuer: "spawn",
    audience: "publisher",
    origin: "https://publisher.example.com",
    now: () => 1_700_000_000_000,
  });
}

describe("PublisherClient.token scope type validation", () => {
  it("rejects non-string scope fields instead of coercing them through RegExp.test", async () => {
    const client = makeClient();
    const malformedScopes: unknown[] = [
      { owner_id: undefined, project_id: "project_1" },
      { owner_id: "owner_1", project_id: undefined },
      { owner_id: null, project_id: "project_1" },
      { owner_id: "owner_1", project_id: null },
      { owner_id: 12345, project_id: "project_1" },
      { owner_id: "owner_1", project_id: true },
      { owner_id: { toString: () => "owner_1" }, project_id: "project_1" },
      { owner_id: ["owner_1"], project_id: "project_1" },
    ];

    for (const scope of malformedScopes) {
      await expect(client.token(scope as SocialScope)).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof PublisherFailure &&
          err.code === "SOCIAL_SCOPE_INVALID" &&
          err.status === 403,
      );
    }
  });

  it("rejects null, undefined, primitive, and array scopes as SOCIAL_SCOPE_INVALID (403)", async () => {
    const client = makeClient();
    for (const scope of [null, undefined, "owner_1", 42, []] as unknown[]) {
      await expect(client.token(scope as SocialScope)).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof PublisherFailure &&
          err.code === "SOCIAL_SCOPE_INVALID" &&
          err.status === 403,
      );
    }
  });

  it("reads owner_id and project_id once so mutating getters cannot bypass validation", async () => {
    const client = makeClient();
    let ownerReads = 0;
    let projectReads = 0;
    const scope = {
      get owner_id() {
        ownerReads += 1;
        return ownerReads === 1 ? "owner_1" : "evil/owner";
      },
      get project_id() {
        projectReads += 1;
        return projectReads === 1 ? "project_1" : (123 as unknown as string);
      },
    } as SocialScope;

    const jwt = await client.token(scope);
    expect(ownerReads).toBe(1);
    expect(projectReads).toBe(1);
    const payload = JSON.parse(
      Buffer.from(jwt.split(".")[1], "base64url").toString("utf8"),
    );
    expect(payload.sub).toBe("owner_1");
    expect(payload.tenant_id).toBe("project_1");
  });

  it("still signs a valid HS256 JWT for valid string scopes", async () => {
    const client = makeClient();
    const jwt = await client.token({ owner_id: "owner_1", project_id: "project_1" });
    const parts = jwt.split(".");
    expect(parts).toHaveLength(3);
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    expect(payload.sub).toBe("owner_1");
    expect(payload.tenant_id).toBe("project_1");
  });
});
