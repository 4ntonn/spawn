import { describe, expect, it, vi } from "vitest";
import { PublisherClient, PublisherFailure } from "../src/social/publisher-client";

const HMAC_KEY = Buffer.alloc(32, 7).toString("base64");
const SCOPE = { owner_id: "owner_1", project_id: "project_1" };

function client(now: () => number, fetched: Request[] = []) {
  return new PublisherClient({
    binding: {
      fetch: async (request: Request) => {
        fetched.push(request);
        return new Response("{}");
      },
    },
    hmacKey: HMAC_KEY,
    issuer: "spawn",
    audience: "publisher",
    origin: "https://publisher.example.com",
    now,
  });
}

const claims = (token: string) =>
  JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));

describe("PublisherClient dispatch guard ordering", () => {
  it("dispatches in the final guard continuation before queued revocation work", async () => {
    let authorized = true;
    let authorizedAtDispatch: boolean | undefined;
    const c = new PublisherClient({
      binding: {
        fetch: async () => {
          authorizedAtDispatch = authorized;
          return new Response("{}");
        },
      },
      hmacKey: HMAC_KEY,
      issuer: "spawn",
      audience: "publisher",
      origin: "https://publisher.example.com",
      now: () => 1_700_000_000_000,
    });
    await c.request(SCOPE, "/v1/posts", {
      guard: async () => {
        if (!authorized)
          throw new PublisherFailure("SOCIAL_GUARD_REFUSED", 403);
        // The first callback queues revocation after the guard's own
        // continuation. An extra awaited helper hands off to it before
        // request() dispatches; an inline final guard does not.
        queueMicrotask(() => queueMicrotask(() => { authorized = false; }));
      },
    });
    expect(authorizedAtDispatch).toBe(true);
    expect(authorized).toBe(false);
  });

  it("re-mints and re-guards when a slow guard outlasts the token, so dispatch never carries an expired token", async () => {
    let now = 1_700_000_000_000;
    const fetched: Request[] = [];
    const c = client(() => now, fetched);
    let guardCalls = 0;
    await c.request(SCOPE, "/v1/posts", {
      guard: async () => {
        guardCalls += 1;
        // A slow authority recheck: 121 seconds pass before dispatch.
        // Only the first recheck is slow; the retry is fast.
        if (guardCalls === 1) now += 121_000;
      },
    });
    // The first token expired during the slow guard, so the client must
    // mint again and run the guard again after that mint.
    expect(guardCalls).toBe(2);
    expect(fetched).toHaveLength(1);
    const token = fetched[0].headers.get("authorization")!.replace("Bearer ", "");
    const dispatchedAt = Math.floor(now / 1000);
    expect(claims(token)).toMatchObject({
      iat: dispatchedAt,
      exp: dispatchedAt + 120,
    });
    expect(claims(token).exp).toBeGreaterThan(dispatchedAt);
  });

  it("fails closed instead of dispatching an expired token when every guard outlasts the token", async () => {
    let now = 1_700_000_000_000;
    const fetched: Request[] = [];
    const c = client(() => now, fetched);
    let guardCalls = 0;
    await expect(
      c.request(SCOPE, "/v1/posts", {
        guard: async () => {
          guardCalls += 1;
          now += 121_000;
        },
      }),
    ).rejects.toMatchObject({ code: "SOCIAL_TOKEN_STALE", status: 503 });
    expect(fetched).toHaveLength(0);
    // Bounded retries: the loop must not spin forever.
    expect(guardCalls).toBe(3);
  });

  it("rechecks authority after token signing, so revocation during signing prevents dispatch", async () => {
    const fetched: Request[] = [];
    const c = client(() => 1_700_000_000_000, fetched);
    let authorized = true;
    let releaseSign!: () => void;
    const signGate = new Promise<void>((resolve) => {
      releaseSign = resolve;
    });
    let markSignStarted!: () => void;
    const signStarted = new Promise<void>((resolve) => {
      markSignStarted = resolve;
    });
    const originalSign = crypto.subtle.sign.bind(crypto.subtle);
    const signSpy = vi
      .spyOn(crypto.subtle, "sign")
      .mockImplementation(async (algorithm, key, data) => {
        markSignStarted();
        await signGate;
        return originalSign(algorithm, key, data);
      });
    try {
      const pending = c.request(SCOPE, "/v1/posts", {
        guard: async () => {
          if (!authorized)
            throw new PublisherFailure("SOCIAL_GUARD_REFUSED", 403);
        },
      });
      void pending.catch(() => {});
      await signStarted;
      // Authority is revoked while signing is still in flight.
      authorized = false;
      releaseSign();
      await expect(pending).rejects.toMatchObject({
        code: "SOCIAL_GUARD_REFUSED",
        status: 403,
      });
      expect(fetched).toHaveLength(0);
    } finally {
      signSpy.mockRestore();
    }
  });

  it("rechecks authority after key import, so revocation during import prevents dispatch", async () => {
    const fetched: Request[] = [];
    const c = client(() => 1_700_000_000_000, fetched);
    let authorized = true;
    let releaseImport!: () => void;
    const importGate = new Promise<void>((resolve) => {
      releaseImport = resolve;
    });
    let markImportStarted!: () => void;
    const importStarted = new Promise<void>((resolve) => {
      markImportStarted = resolve;
    });
    const originalImportKey = crypto.subtle.importKey.bind(crypto.subtle);
    const importSpy = vi
      .spyOn(crypto.subtle, "importKey")
      .mockImplementation(async (format, keyData, algorithm, extractable, usages) => {
        markImportStarted();
        await importGate;
        return originalImportKey(format, keyData, algorithm, extractable, usages);
      });
    try {
      const pending = c.request(SCOPE, "/v1/posts", {
        guard: async () => {
          if (!authorized)
            throw new PublisherFailure("SOCIAL_GUARD_REFUSED", 403);
        },
      });
      void pending.catch(() => {});
      await importStarted;
      authorized = false;
      releaseImport();
      await expect(pending).rejects.toMatchObject({
        code: "SOCIAL_GUARD_REFUSED",
        status: 403,
      });
      expect(fetched).toHaveLength(0);
    } finally {
      importSpy.mockRestore();
    }
  });

  it("a refusing guard still prevents dispatch", async () => {
    const fetched: Request[] = [];
    const c = client(() => 1_700_000_000_000, fetched);
    await expect(
      c.request(SCOPE, "/v1/posts", {
        guard: async () => {
          throw new PublisherFailure("SOCIAL_GUARD_REFUSED", 403);
        },
      }),
    ).rejects.toMatchObject({ code: "SOCIAL_GUARD_REFUSED", status: 403 });
    expect(fetched).toHaveLength(0);
  });

  it("route validation still runs before the guard", async () => {
    let guardRan = false;
    const c = client(() => 1_700_000_000_000);
    await expect(
      c.request(SCOPE, "/v1//posts", {
        guard: async () => {
          guardRan = true;
        },
      }),
    ).rejects.toMatchObject({ code: "SOCIAL_ROUTE_INVALID", status: 400 });
    expect(guardRan).toBe(false);
  });
});
