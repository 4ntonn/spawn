import { z } from "zod";
import { assert, hash } from "../common";
// Narrow Geth/OP-Geth callTracer withLog:true format. Log position is relative
// to direct subcalls (go-ethereum eth/tracers/native/call.go). No cryptographic
// execution proof or financial authority is implied by RPC provenance.
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/).toLowerCase();
const digest = z.string().regex(/^0x[0-9a-fA-F]{64}$/).toLowerCase();
const bytes = z.string().max(131074).regex(/^0x(?:[0-9a-fA-F]{2})*$/).toLowerCase();
const quantity = z.string().regex(/^0x(?:0|[1-9a-fA-F][0-9a-fA-F]{0,63})$/);
const position = z.union([
  z.number().int().min(0).max(256),
  z.string().regex(/^0x(?:0|[1-9a-fA-F][0-9a-fA-F]{0,2})$/).transform(v => Number(v)),
]).refine(n => n <= 256);
// A frame error or revert reason must contain visible characters: a
// value of only blank rendering (zero-width, Braille blank, NEL, control
// or format controls) passes min(1) while naming no failure, yet still
// marks the frame reverted in the evidence below.
const BLANK_RENDERING =
  /[\p{Default_Ignorable_Code_Point}\u2800\u115F\p{White_Space}\p{Cc}\uFFF9-\uFFFB\u{13430}-\u{1343F}]/gu;
const hasVisibleText = (value: string) =>
  value.replace(BLANK_RENDERING, "").trim().length > 0;
const visibleText = z.string().max(4096).refine(hasVisibleText, "Must contain visible text");
const traceLog = z.object({ address, topics: z.array(digest).max(4), data: bytes, position });
const frame = z.object({
  type: z.enum(["CALL", "DELEGATECALL", "STATICCALL"]),
  from: address, to: address, input: bytes, value: quantity.optional(),
  error: visibleText.optional(),
  revertReason: visibleText.optional(),
  calls: z.array(z.unknown()).max(256).default([]),
  logs: z.array(traceLog).max(1024).default([]),
});
type ReceiptLog = { address: string; topics: string[]; data: string };
type Expected = {
  transaction_hash: string; block_hash: string;
  outer_from: string; outer_to: string; outer_input: string;
  agreement: string; token: string; expected_input: string;
  terminal_topic: string; credit_topic: string; transfer_topic: string;
  logs: ReceiptLog[];
};
function check(ok: unknown): asserts ok { assert(ok, "BULL_BASE_TRACE_EVIDENCE_MISMATCH", 409); }
function prefix(path: number[], ancestor: number[]) {
  return path.length >= ancestor.length && ancestor.every((n,i) => path[i] === n);
}
/** Match one successful actual CALL, preserve context across delegate calls,
 * flatten logs in position order, and match every receipt log. Unsupported
 * trace formats, failed ancestors and multiple Bull invocations stay held. */
export function matchBaseBullIndirectTrace(raw: unknown, expected: Expected) {
  check(expected.outer_to !== expected.agreement && expected.logs.length <= 1024);
  const frames: { path: number[]; type: string; from: string; to: string;
    input: string; value: string | null; error: string | null }[] = [];
  const ordered: (ReceiptLog & { path: number[] })[] = [];
  const matches: { path: number[]; from: string }[] = [];
  let size = 0;
  function visit(value: unknown, path: number[], parentContext?: string,
    reverted = false, staticAncestor = false) {
    check(path.length <= 24 && frames.length < 512);
    let parsed: ReturnType<typeof frame.safeParse>;
    try {
      parsed = frame.safeParse(value);
    } catch {
      check(false);
    }
    check(parsed.success);
    const f = parsed.data;
    check(!f.revertReason || f.error);
    const failed = reverted || Boolean(f.error);
    const staticPath = staticAncestor || f.type === "STATICCALL";
    if (path.length === 0) {
      check(f.type === "CALL" && !failed && f.from === expected.outer_from &&
        f.to === expected.outer_to && f.input === expected.outer_input &&
        f.value !== undefined && BigInt(f.value) === 0n);
    } else check(f.from === parentContext);
    if (f.type === "CALL") check(f.value !== undefined && (!staticPath || BigInt(f.value) === 0n));
    if (f.type === "STATICCALL" && f.value !== undefined) check(BigInt(f.value) === 0n);
    const context = f.type === "DELEGATECALL" ? parentContext : f.to; check(context);
    if (f.to === expected.agreement) {
      check(path.length > 0 && !failed && !staticPath && f.type === "CALL" &&
        f.value !== undefined && BigInt(f.value) === 0n && f.input === expected.expected_input);
      matches.push({ path, from: f.from });
    }
    size += f.input.length + (f.error?.length ?? 0) + (f.revertReason?.length ?? 0);
    check(size <= 524288);
    frames.push({ path, type: f.type, from: f.from, to: f.to, input: f.input,
      value: f.value === undefined ? null : BigInt(f.value).toString(), error: f.error ?? null });
    check(!((failed || staticPath) && f.logs.length));
    let lastPosition = -1;
    for (const log of f.logs) {
      check(log.address === context && log.position >= lastPosition && log.position <= f.calls.length);
      lastPosition = log.position;
      size += log.data.length + 64 * log.topics.length; check(size <= 524288);
    }
    let next = 0;
    for (let i = 0; i <= f.calls.length; i++) {
      while (next < f.logs.length && f.logs[next].position === i) {
        const { address, topics, data } = f.logs[next++];
        check(ordered.length < 1024); ordered.push({ address, topics, data, path });
      }
      if (i < f.calls.length) visit(f.calls[i], [...path, i], context, failed, staticPath);
    }
    check(next === f.logs.length);
  }
  visit(raw, []);
  check(matches.length === 1 && ordered.length === expected.logs.length);
  const target = matches[0];
  let terminalCount = 0;
  for (const [i, log] of ordered.entries()) {
    const canonical = expected.logs[i];
    check(log.address === canonical.address && log.data === canonical.data &&
      log.topics.length === canonical.topics.length &&
      log.topics.every((topic,j) => topic === canonical.topics[j]));
    if (log.address === expected.agreement &&
        (log.topics[0] === expected.terminal_topic || log.topics[0] === expected.credit_topic)) {
      check(log.path.length === target.path.length && prefix(log.path, target.path));
      if (log.topics[0] === expected.terminal_topic) terminalCount++;
    }
    if (log.address === expected.token && log.topics[0] === expected.transfer_topic)
      check(log.path.length > target.path.length && prefix(log.path, target.path));
  }
  check(terminalCount === 1);
  return { schema: "spawn.bull-base-indirect-trace.v1" as const,
    transaction_hash: expected.transaction_hash, block_hash: expected.block_hash,
    outer_sender: expected.outer_from, outer_target: expected.outer_to,
    internal_caller: target.from, call_path: target.path,
    trace_digest: hash({ frames, ordered, transaction_hash: expected.transaction_hash,
      block_hash: expected.block_hash }) };
}
