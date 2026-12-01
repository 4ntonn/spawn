import { assert, DomainError } from "../common";
import { PublisherClient } from "./publisher-client";

function parseCanonicalHttpsOrigin(origin: string): string {
  assert(
    typeof origin === "string" && origin.length > 0,
    "LIFECYCLE_SERVICE_ORIGIN_INVALID",
    422,
  );
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    throw new DomainError("LIFECYCLE_SERVICE_ORIGIN_INVALID", 422);
  }
  assert(
    parsed.protocol === "https:" &&
      parsed.origin === origin &&
      parsed.username === "" &&
      parsed.password === "",
    "LIFECYCLE_SERVICE_ORIGIN_INVALID",
    422,
  );
  return parsed.origin;
}

function isSafeLifecycleRoute(origin: string, path: string): boolean {
  if (
    typeof path !== "string" ||
    !path.startsWith("/v1/lifecycle/") ||
    /[\x00-\x20\x7f\\#]/.test(path)
  ) {
    return false;
  }
  const pathname = path.split("?", 1)[0];
  if (pathname.includes("//")) return false;
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return false;
  }
  if (
    /%(?:2[fF]|5[cC]|0[0-9a-fA-F]|1[0-9a-fA-F]|7[fF])/.test(pathname) ||
    /[\x00-\x20\x7f\\]/.test(decoded)
  ) {
    return false;
  }
  let resolved: URL;
  try {
    resolved = new URL(origin + path);
  } catch {
    return false;
  }
  return resolved.origin === origin && resolved.pathname === pathname;
}

/** Distinct service key, issuer, audience and subject. It has no customer scope
 * parameter. The publisher resolves its reviewed central resource grant. */
export class CentralLifecyclePublisher {
  private client: PublisherClient;
  constructor(options: {
    binding: { fetch(request: Request): Promise<Response> };
    hmacKey: string;
    origin: string;
    now?: () => number;
  }) {
    const origin = parseCanonicalHttpsOrigin(options.origin);
    this.client = new PublisherClient({
      ...options,
      origin,
      issuer: "spawn-lifecycle-service",
      audience: "spawn-lifecycle-publisher",
    });
  }
  request<T>(
    path: string,
    input: Parameters<PublisherClient["request"]>[2] = {},
  ) {
    // Check the actual URL as well as the supplied prefix and decoded segments.
    // Request/URL may normalize dot segments, while downstream routers may also
    // percent-decode encoded slashes, backslashes, or control characters.
    assert(
      isSafeLifecycleRoute(this.client.origin, path),
      "LIFECYCLE_SERVICE_ROUTE_INVALID",
      403,
    );
    return this.client.request<T>(
      {
        owner_id: "spawn-lifecycle-consumer",
        project_id: "spawn-lifecycle-service",
      },
      path,
      input,
    );
  }
}
