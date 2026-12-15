import { parseCommissioningJson } from "../commissioning/raw-json";

/** Only the existing Go publisher owns OAuth grants, dispatch, throttling and retries. */
export interface SocialScope {
  owner_id: string;
  project_id: string;
}
export type SocialPlatform = "tiktok" | "x" | "instagram";
export interface PublisherAccount {
  id: string;
  platform: SocialPlatform;
  status: string;
  identity: {
    id: string;
    username: string;
    display_name: string;
    account_type?: string;
  };
  token_expires_at?: string;
}
export interface PublisherCapabilities {
  can_publish: boolean;
  privacy_levels?: string[];
  max_video_duration_seconds?: number;
  comment_disabled?: boolean;
  duet_disabled?: boolean;
  stitch_disabled?: boolean;
}
export interface PublisherTarget {
  id: string;
  account_id: string;
  platform: SocialPlatform;
  status: string;
  remote_id?: string;
  remote_url?: string;
  last_error?: string;
  warnings?: string[];
  [key: string]: unknown;
}
export interface PublisherPost {
  id: string;
  status: string;
  targets: PublisherTarget[];
  version: number;
  publish_at: string;
  [key: string]: unknown;
}
export type PublisherFailureCategory =
  | "service_unavailable"
  | "maintenance"
  | "container_unavailable"
  | "lifecycle_disabled"
  | "admission_unavailable"
  | "unknown";
export class PublisherFailure extends Error {
  constructor(
    public code: string,
    public status: number,
    message = code,
    public retryAfter?: string,
    public failureCategory?: PublisherFailureCategory,
  ) {
    super(message);
  }
}
// A structured error field that renders as nothing (whitespace, zero-width,
// braille blank, control, interlinear-annotation or Egyptian-format
// characters) names no failure: trim() alone lets the blank-rendering
// spellings through as an invisible code/message instead of the fallback.
const BLANK_RENDERING =
  /[\p{Default_Ignorable_Code_Point}\u2800\p{White_Space}\p{Cc}\uFFF9-\uFFFB\u{13430}-\u{1343F}]/gu;
const hasVisibleText = (value: string) =>
  value.replace(BLANK_RENDERING, "").trim().length > 0;
// The URL parser strips tab/CR/LF anywhere in the URL and replaces a lone
// surrogate with U+FFFD, so either one in a route (including its query)
// would silently dispatch a different request than the caller named.
const LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;
export interface PublisherClientOptions {
  binding: {
    fetch(request: Request): Promise<Response>;
  };
  hmacKey: string;
  issuer: string;
  audience: string;
  origin: string;
  now?: () => number;
}
function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const value of bytes) binary += String.fromCharCode(value);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}
const encode = (value: unknown) =>
  base64url(new TextEncoder().encode(JSON.stringify(value)));
function uncertainRequest() {
  return new PublisherFailure(
    "PUBLISHER_SUBMISSION_UNCERTAIN",
    504,
    "Request outcome is uncertain. Keep this review and retry its unchanged submission.",
  );
}
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const TOKEN_LIFETIME_SECONDS = 120;
// A guarded dispatch must still hold this much token lifetime when sent.
// This leaves a minimum dispatch margin; network or publisher delays can
// still consume it before the publisher's own expiry check.
const TOKEN_FRESHNESS_MARGIN_SECONDS = 10;
// Bounds the mint/guard retries below: a guard that keeps outlasting the
// token fails the request closed instead of looping without bound.
const MAX_GUARDED_TOKEN_ATTEMPTS = 3;
export async function boundedJSON(
  response: Response,
  signal?: AbortSignal,
): Promise<unknown> {
  if (!response.body)
    throw new PublisherFailure("PUBLISHER_INVALID_RESPONSE", 502);
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = response.body.getReader();
  } catch {
    throw new PublisherFailure("PUBLISHER_INVALID_RESPONSE", 502);
  }
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  if (signal?.aborted) {
    cancel();
    reader.releaseLock();
    throw uncertainRequest();
  }
  signal?.addEventListener("abort", cancel, { once: true });
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const item = await reader.read();
      if (signal?.aborted) throw uncertainRequest();
      if (item.done) break;
      size += item.value.byteLength;
      // The byte cap alone never trips on empty chunks, so a stream of
      // them would be read without bound. Bound chunk count as the
      // peer-artifact reader does (65,536 chunks).
      if (size > MAX_RESPONSE_BYTES || parts.length >= 65_536) {
        cancel();
        throw new PublisherFailure("PUBLISHER_RESPONSE_TOO_LARGE", 502);
      }
      parts.push(item.value);
    }
  } catch (error) {
    if (error instanceof PublisherFailure) throw error;
    throw uncertainRequest();
  } finally {
    signal?.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  try {
    // Fatal: a lossy decode would hand U+FFFD-substituted ids and URLs to callers as valid data.
    // JSON.parse alone discards duplicate members (last value wins) and
    // turns 1e999 into Infinity; parse with the strict raw-JSON reader the
    // other external boundaries use, at this reader's own 2 MiB cap, so a
    // publisher reply cannot carry two values for one field.
    return parseCommissioningJson(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      MAX_RESPONSE_BYTES,
    );
  } catch {
    throw new PublisherFailure("PUBLISHER_INVALID_RESPONSE", 502);
  }
}
export class PublisherClient {
  readonly origin: string;
  private now: () => number;
  constructor(private config: PublisherClientOptions) {
    let origin: URL;
    try {
      origin = new URL(config.origin);
    } catch {
      throw new PublisherFailure("SOCIAL_ORIGIN_UNCONFIGURED", 503);
    }
    if (
      origin.protocol !== "https:" ||
      origin.origin !== config.origin ||
      origin.username ||
      origin.password
    )
      throw new PublisherFailure("SOCIAL_ORIGIN_UNCONFIGURED", 503);
    this.origin = config.origin;
    this.now = config.now ?? Date.now;
  }
  async token(scope: SocialScope): Promise<string> {
    return (await this.mintToken(scope)).token;
  }
  private async mintToken(
    scope: SocialScope,
  ): Promise<{ token: string; expiresAtSeconds: number }> {
    if (scope === null || typeof scope !== "object" || Array.isArray(scope))
      throw new PublisherFailure("SOCIAL_SCOPE_INVALID", 403);
    const { owner_id, project_id } = scope;
    if (
      ![owner_id, project_id].every(
        (value) =>
          typeof value === "string" && /^[A-Za-z0-9_-]{1,160}$/.test(value),
      )
    )
      throw new PublisherFailure("SOCIAL_SCOPE_INVALID", 403);
    let bytes: Uint8Array;
    try {
      bytes = Uint8Array.from(atob(this.config.hmacKey), (c) =>
        c.charCodeAt(0),
      );
    } catch {
      throw new PublisherFailure("SOCIAL_SIGNING_KEY_UNCONFIGURED", 503);
    }
    if (bytes.length < 32 || !this.config.issuer || !this.config.audience)
      throw new PublisherFailure("SOCIAL_SIGNING_KEY_UNCONFIGURED", 503);
    const now = this.nowMs();
    const issued = Math.floor(now / 1000);
    // Tenant = verified project, subject = verified SPAWN owner. Browser never sets either.
    const value =
      encode({ alg: "HS256", typ: "JWT" }) +
      "." +
      encode({
        iss: this.config.issuer,
        aud: this.config.audience,
        tenant_id: project_id,
        sub: owner_id,
        iat: issued,
        nbf: issued,
        exp: issued + TOKEN_LIFETIME_SECONDS,
      });
    const key = await crypto.subtle.importKey(
      "raw",
      new Uint8Array(bytes),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const signature = await crypto.subtle.sign(
      "HMAC",
      key,
      new TextEncoder().encode(value),
    );
    return {
      token: value + "." + base64url(new Uint8Array(signature)),
      expiresAtSeconds: issued + TOKEN_LIFETIME_SECONDS,
    };
  }
  private nowMs(): number {
    let now: unknown;
    try {
      if (typeof this.now !== "function")
        throw new PublisherFailure("SOCIAL_CLOCK_INVALID", 500);
      now = this.now();
    } catch (error) {
      if (error instanceof PublisherFailure) throw error;
      throw new PublisherFailure("SOCIAL_CLOCK_INVALID", 500);
    }
    if (
      typeof now !== "number" ||
      !Number.isSafeInteger(now) ||
      now <= 0 ||
      now > 8.64e15
    )
      throw new PublisherFailure("SOCIAL_CLOCK_INVALID", 500);
    return now;
  }
  async request<T>(
    scope: SocialScope,
    path: string,
    input: {
      method?: string;
      body?: unknown;
      key?: string;
      guard?: () => Promise<void>;
      timeoutMs?: number;
    } = {},
  ): Promise<{ data: T; status: number; headers: Headers }> {
    const timeout = input.timeoutMs ?? 30000;
    if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 30000)
      throw new PublisherFailure("SOCIAL_TIMEOUT_INVALID", 500);
    if (
      typeof path !== "string" ||
      /[\t\r\n]/.test(path) ||
      LONE_SURROGATE.test(path) ||
      !path.startsWith("/v1/") ||
      path.includes("#") ||
      path.includes("\\") ||
      path.includes("..") ||
      // An empty segment is not a route the publisher defines: routers that
      // merge slashes (or strip the empty segment) would dispatch
      // /v1//posts or /v1/posts//abc to a different handler than the path
      // that was signed for, the same reason the lifecycle route guard
      // refuses "//" in its pathname. The query string is untouched.
      path.split("?", 1)[0].includes("//")
    )
      throw new PublisherFailure("SOCIAL_ROUTE_INVALID", 400);
    // Downstream routers may percent-decode the path before routing, so an
    // encoded slash, backslash, control byte or space inside a segment can
    // carry the signed request outside /v1/ even though the URL parser keeps
    // the segment intact. Refuse the same encoded bytes the lifecycle route
    // guard refuses; the query string is untouched.
    if (
      /%(?:2[35fF]|3[fF]|5[cC]|0[0-9a-fA-F]|1[0-9a-fA-F]|20|7[fF])/.test(
        path.split("?", 1)[0],
      )
    )
      throw new PublisherFailure("SOCIAL_ROUTE_INVALID", 400);
    // The URL parser also treats %2e%2e as a dot segment and drops tabs and
    // newlines, so check the path the request will actually carry.
    let target: URL;
    try {
      target = new URL(this.origin + path);
    } catch {
      throw new PublisherFailure("SOCIAL_ROUTE_INVALID", 400);
    }
    if (target.pathname !== path.split("?", 1)[0])
      throw new PublisherFailure("SOCIAL_ROUTE_INVALID", 400);
    // Serialize the body before minting a token or running the guard, and
    // dispatch exactly those bytes. Serializing inside the fetch try below
    // turned a body that can never be sent (a circular structure, a BigInt,
    // or a body on a GET/HEAD request, which the Request constructor
    // refuses) into PUBLISHER_SUBMISSION_UNCERTAIN — "retry its unchanged
    // submission" — even though nothing was dispatched and the unchanged
    // retry can only fail the same way. Snapshotting here also means a
    // caller mutating the body object while the guard runs cannot change
    // what is dispatched after the guard approved the request.
    const method = input.method ?? "GET";
    let serializedBody: string | undefined;
    if (input.body !== undefined) {
      if (/^(?:GET|HEAD)$/i.test(method))
        throw new PublisherFailure("SOCIAL_BODY_INVALID", 400);
      try {
        serializedBody = JSON.stringify(input.body);
      } catch {
        throw new PublisherFailure("SOCIAL_BODY_INVALID", 400);
      }
      if (serializedBody === undefined)
        throw new PublisherFailure("SOCIAL_BODY_INVALID", 400);
    }
    // Keep the final guard in this async frame: returning a token from an
    // awaited helper would yield once more after the authority check and
    // let queued revocation work run before dispatch. A slow guard can
    // outlast a token, so retry minting and guarding together, with a cap.
    let requestToken: string;
    if (input.guard) {
      let freshToken: string | undefined;
      for (let attempt = 0; attempt < MAX_GUARDED_TOKEN_ATTEMPTS; attempt += 1) {
        const minted = await this.mintToken(scope);
        await input.guard();
        const remainingSeconds =
          minted.expiresAtSeconds - Math.floor(this.nowMs() / 1000);
        if (remainingSeconds > TOKEN_FRESHNESS_MARGIN_SECONDS) {
          freshToken = minted.token;
          break;
        }
      }
      if (freshToken === undefined)
        throw new PublisherFailure(
          "SOCIAL_TOKEN_STALE",
          503,
          "The dispatch guard outlasted the publisher token's lifetime. Retry the request.",
        );
      requestToken = freshToken;
    } else requestToken = await this.token(scope);
    // All work between the final successful guard and fetch is synchronous.
    const headers = new Headers({
      Authorization: "Bearer " + requestToken,
    });
    if (serializedBody !== undefined)
      headers.set("Content-Type", "application/json");
    if (input.key) headers.set("Idempotency-Key", input.key);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        // A service binding or response stream may ignore Request.signal. Bound
        // the whole observation explicitly, without retrying any transport.
        reject(uncertainRequest());
        controller.abort();
      }, timeout);
    });
    try {
      return await Promise.race([
        (async () => {
          let response: Response;
          try {
            response = await this.config.binding.fetch(
              new Request(this.origin + path, {
                method,
                headers,
                ...(serializedBody !== undefined
                  ? { body: serializedBody }
                  : {}),
                redirect: "manual",
                signal: controller.signal,
              }),
            );
          } catch {
            throw uncertainRequest();
          }
          let data: unknown;
          try {
            data = await boundedJSON(response, controller.signal);
          } catch (error) {
            // A refusal is reported by its status. An edge or the container
            // runtime answers 429, 502 or 503 with text, HTML or no body, and
            // that body must not replace the status, Retry-After and category.
            if (
              response.status < 400 ||
              !(error instanceof PublisherFailure) ||
              error.code !== "PUBLISHER_INVALID_RESPONSE"
            )
              throw error;
            data = undefined;
          }
          if (!response.ok) {
            const error = (
              data as { error?: string | { code?: string; message?: string } }
            )?.error;
            const structured =
              error !== null && typeof error === "object" && !Array.isArray(error)
                ? error
                : undefined;
            let failureCategory: PublisherFailureCategory | undefined;
            if (response.status === 503) {
              // Closed controller/Go boundary labels only; never copy arbitrary errors.
              failureCategory = "unknown";
              if (error === "service unavailable")
                failureCategory = "service_unavailable";
              else if (error === "maintenance") failureCategory = "maintenance";
              else if (error === "container unavailable")
                failureCategory = "container_unavailable";
              else if (structured?.code === "lifecycle_disabled")
                failureCategory = "lifecycle_disabled";
              else if (structured?.code === "admission_unavailable")
                failureCategory = "admission_unavailable";
            }
            const errorCode =
              typeof structured?.code === "string" && hasVisibleText(structured.code)
                ? structured.code
                : "PUBLISHER_UNAVAILABLE";
            const errorMessage =
              typeof structured?.message === "string" &&
              hasVisibleText(structured.message)
                ? structured.message
                : "Publisher unavailable.";
            throw new PublisherFailure(
              errorCode,
              response.status,
              errorMessage,
              response.headers.get("retry-after") ?? undefined,
              failureCategory,
            );
          }
          return {
            data: data as T,
            status: response.status,
            headers: response.headers,
          };
        })(),
        deadline,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}
