import { DomainError } from "../common";
import { parseCommissioningJson } from "../commissioning/raw-json";
import { isJsonMediaType } from "./request-body";
const ORIGIN="https://api.circle.com", DEADLINE_MS=15_000, MAX_RESPONSE_BYTES=32_768;
export const credential=(v:unknown):v is string=>typeof v==="string"&&v.length>0&&v.length<=8192&&/^[\x21-\x7e]+$/.test(v);
export type ObjectValue=Record<string,unknown>;
// A plain prefix check let dot segments resolve outside /v1/w3s/ while
// credentials stayed attached; require URL resolution to leave the
// pathname unchanged and reject encoded separators a later layer
// might decode into one. Encoded control, space and DEL bytes are
// refused too, as the publisher and lifecycle route guards refuse
// them: the URL parser keeps such a segment intact, but a layer that
// percent-decodes before routing sees the control or space inside it.
function isSafeCirclePath(path:string):boolean {
  if (typeof path!=="string"||!path.startsWith("/v1/w3s/")||/[\\\x00-\x20\x7f#]/.test(path)) return false;
  let resolved:URL;
  try { resolved=new URL(ORIGIN+path); } catch { return false; }
  const pathname=path.split("?")[0]!;
  return resolved.origin===ORIGIN&&resolved.pathname===pathname&&
    pathname.startsWith("/v1/w3s/")&&!/%(?:25|2f|5c|3f|23|0[0-9a-f]|1[0-9a-f]|20|7f)/i.test(pathname);
}
export function object(v:unknown):ObjectValue|undefined {
  if (v===null||typeof v!=="object") return undefined;
  try { return !Array.isArray(v)?v as ObjectValue:undefined; }
  catch { return undefined; }
}
function snapshotCredentials(raw:unknown,code:string):{apiKey:string;userToken?:string} {
  const creds=object(raw);
  if (!creds) throw new DomainError(code,503);
  let apiDesc:PropertyDescriptor|undefined, tokenDesc:PropertyDescriptor|undefined;
  try {
    apiDesc=Object.getOwnPropertyDescriptor(creds,"apiKey");
    tokenDesc=Object.getOwnPropertyDescriptor(creds,"userToken");
  } catch { throw new DomainError(code,503); }
  if (!apiDesc||!apiDesc.enumerable||!("value" in apiDesc)||!credential(apiDesc.value)) throw new DomainError(code,503);
  if (tokenDesc===undefined) return {apiKey:apiDesc.value};
  if (!tokenDesc.enumerable||!("value" in tokenDesc)) throw new DomainError(code,503);
  if (tokenDesc.value===undefined) return {apiKey:apiDesc.value};
  if (!credential(tokenDesc.value)) throw new DomainError(code,503);
  return {apiKey:apiDesc.value,userToken:tokenDesc.value};
}
export interface CircleUserHttpHost {fetch(url:string,init:RequestInit):Promise<Response>;}
/** Parse a bounded provider response, keeping errors, token material and raw
 * response bytes out of the caller's error/result. A deadline remains terminal
 * even when a supplied transport fails to honor cancellation. */
export async function circleUserJson(host: CircleUserHttpHost, credentials: {apiKey:string;userToken?:string},
  path:string, method:"GET"|"POST", traceId:string, code:string, body?:string,
  allowNotFound=false): Promise<ObjectValue|null> {
  const controller = new AbortController();
  const url = ORIGIN + path;
  if (!isSafeCirclePath(path)) throw new DomainError(code,503);
  const {apiKey,userToken} = snapshotCredentials(credentials,code);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const work = async () => {
    const response = await host.fetch(url, {
      method, redirect: "manual", cache: "no-store", credentials: "omit", signal: controller.signal,
      headers: { Authorization: "Bearer " + apiKey, ...(userToken===undefined?{}:{"X-User-Token":userToken}),
        "X-Request-Id": traceId, Accept: "application/json",
        ...(method === "POST" ? { "Content-Type": "application/json" } : {}) },
      ...(body === undefined ? {} : { body }),
    });
    if (controller.signal.aborted || response.redirected || (response.url && response.url !== url)) throw Error();
    if (allowNotFound && method==="GET" && response.status===404) { void response.body?.cancel().catch(()=>{}); return null; }
    if ((response.status !== 200 && !(method === "POST" && response.status === 201)) || !response.body) throw Error();
    // The request asks for application/json and the body is decoded as
    // strict UTF-8 JSON below, so a reply that does not declare itself
    // JSON (or declares a non-UTF-8 charset, or a malformed/repeated
    // parameter) is not the provider reply that was asked for: an
    // intermediary or error page answering 200 text/html with a
    // JSON-shaped body must not be trusted as wallet/challenge data.
    // Same check the CIMD metadata fetch applies to its reply.
    if (!isJsonMediaType(response.headers.get("content-type"))) { void response.body.cancel().catch(()=>{}); throw Error(); }
    const length = response.headers.get("content-length");
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_RESPONSE_BYTES)) { void response.body.cancel().catch(()=>{}); throw Error(); }
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let size = 0, data = "", chunks = 0;
    try {
      for (;;) {
        const part = await reader.read();
        if (controller.signal.aborted) throw Error();
        if (part.done) break;
        size += part.value.byteLength;
        // The byte cap alone never trips on empty chunks, so a stream of
        // them spins until the deadline. More than MAX_RESPONSE_BYTES + 1
        // chunks cannot carry a body within the cap without padding.
        if (size > MAX_RESPONSE_BYTES || ++chunks > MAX_RESPONSE_BYTES + 1) throw Error();
        data += decoder.decode(part.value, { stream: true });
      }
      // JSON.parse alone discards duplicate members (last value wins)
      // and turns 1e999 into Infinity; parse with the strict raw-JSON
      // reader the other external boundaries use, so a provider reply
      // cannot carry two values for one field.
      const parsed = object(parseCommissioningJson(data + decoder.decode()));
      if (!parsed) throw Error();
      return parsed;
    } finally {
      // Cancel an unfinished body without delaying the bounded caller.
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  };
  try {
    return await Promise.race([work(), new Promise<never>((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(new Error()); }, DEADLINE_MS);
    })]);
  } catch {
    controller.abort();
    throw new DomainError(code, 503);
  } finally {
    clearTimeout(timer);
  }
}

