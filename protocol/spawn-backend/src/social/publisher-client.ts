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
// A guarded dispatch must still hold this much token lifetime when it is
// sent, so the token cannot expire in flight between the final guard and
// the publisher's own expiry check.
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
    const now = this.now();
    if (!Number.isSafeInteger(now) || now <= 0 || now > 8.64e15)
      throw new PublisherFailure("SOCIAL_CLOCK_INVALID", 500);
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
  // Minting is asynchronous (key import and signing), and the guard is an
  // unbounded authority recheck, so neither fixed ordering is safe alone:
  // mint-then-guard can dispatch a token the slow guard outlasted, and
  // guard-then-mint lets authority change during signing with no recheck.
  // Mint first, run the guard as the last await before dispatch, then
  // check token freshness synchronously; a token the guard outlasted is
  // discarded and the mint/guard pair repeats, so dispatch only ever
  // carries a token that was fresh after the final guard passed.
  private async guardedToken(
    scope: SocialScope,
    guard: () => Promise<void>,
  ): Promise<string> {
    for (
      let attempt = 0;
      attempt < MAX_GUARDED_TOKEN_ATTEMPTS;
      attempt += 1
    ) {
      const minted = await this.mintToken(scope);
      await guard();
      const remainingSeconds =
        minted.expiresAtSeconds - Math.floor(this.now() / 1000);
      if (remainingSeconds > TOKEN_FRESHNESS_MARGIN_SECONDS)
        return minted.token;
    }
    throw new PublisherFailure(
      "SOCIAL_TOKEN_STALE",
      503,
      "The dispatch guard outlasted the publisher token's lifetime. Retry the request.",
    );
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
    // Route validation above runs first. With a guard, the token comes
    // from guardedToken: the guard stays the final authority check after
    // asynchronous token preparation, and a token it outlasted is
    // re-minted and re-guarded instead of dispatched expired. Everything
    // between that check and the fetch below is synchronous, so no
    // revocation window reopens. A refusing guard still prevents
    // dispatch.
    const headers = new Headers({
      Authorization:
        "Bearer " +
        (input.guard
          ? await this.guardedToken(scope, input.guard)
          : await this.token(scope)),
    });
    if (input.body !== undefined)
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
                method: input.method ?? "GET",
                headers,
                ...(input.body !== undefined
                  ? { body: JSON.stringify(input.body) }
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
