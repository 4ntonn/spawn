// Two-project conversation example and adapter conformance cases (issue #136).
// The cases run the real state machine and generated descriptors on
// file-backed SQLite through the fixture host. Adapters with one planted
// defect each show which case catches which defect.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error untyped .mjs fixture host module
import { openConversationHost } from "../../workbench/conversation-host.mjs";
import { SqliteWorkbenchStore } from "../src/core/offline-workbench.mjs";
// @ts-expect-error untyped .mjs conformance module
import { CONVERSATION_CONFORMANCE_CASES, runConversationConformance } from "../../workbench/conversation-conformance.mjs";

type Result = { id: string; covers: string; ok: boolean; detail: string | null };
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function scratch() { const d = mkdtempSync(join(tmpdir(), "conv-conformance-")); dirs.push(d); return d; }
const storeFile = () => join(scratch(), "host.sqlite");
const fixture = () => openConversationHost(storeFile(), { pageSize: 4 });
const failed = (results: Result[]) => results.filter((r) => !r.ok).map((r) => r.id);
function codeOf(fn: () => unknown): string {
  try { fn(); } catch (e) { expect(e).toBeInstanceOf(Error); return (e as Error).message; }
  throw Error("expected a refusal");
}
/** The fixture host with one method replaced. Getters such as `pageSize` are kept. */
function withDefect(defect: (host: any) => Record<string, unknown>) {
  return () => {
    const host = fixture(), patch = defect(host);
    return new Proxy(host, { get: (target, key) => (Object.hasOwn(patch, key) ? patch[key as string] : target[key]) });
  };
}

const READ = "conversations:read", WRITE = "conversations:write";
/** A host that serves `tools` to a participant who holds only the other scope. */
function wrongScopeOver(h: any, tools: string[], needs: string) {
  const other = needs === WRITE ? READ : WRITE, revoked = new Set<string>();
  const patch: Record<string, unknown> = {
    revoke: (who: string, s: string) => { revoked.add(who + " " + s); h.revoke(who, s); },
    grant: (who: string, s: string) => { revoked.delete(who + " " + s); h.grant(who, s); },
    call: (who: string, name: string, args: unknown) => {
      if (!tools.includes(name) || !revoked.has(who + " " + needs) || revoked.has(who + " " + other)) return h.call(who, name, args);
      h.grant(who, needs);
      try { return h.call(who, name, args); } finally { h.revoke(who, needs); }
    },
  };
  return new Proxy(h, { get: (target, key) => (Object.hasOwn(patch, key) ? patch[key as string] : target[key]) });
}
const wrongScope = (tools: string[], needs: string) => () => wrongScopeOver(fixture(), tools, needs);

describe("conversation adapter conformance", () => {
  it("passes every case on the fixture host, each on its own SQLite file", { timeout: 60_000 }, () => {
    const results: Result[] = runConversationConformance(fixture);
    expect(results.map((r) => [r.id, r.detail])).toEqual(CONVERSATION_CONFORMANCE_CASES.map((c: { id: string }) => [c.id, null]));
    expect(results.map((r) => r.id)).toEqual([
      "two-project-flow", "invitation-delivers-nothing", "unagreed-access-denied", "cross-project-denied", "stale-revision",
      "revoked-membership", "revoked-scope", "descriptor-scopes", "forged-identity", "changed-payload", "lost-acknowledgement", "history-bounds",
      "recheck-after-access", "revocation-waits-for-its-scope", "discovery-hides-private",
    ]);
    expect(new Set(results.map((r) => r.covers)).size).toBe(results.length);
  });

  it("passes every case on a host whose history page holds one message", { timeout: 60_000 }, () => {
    const results: Result[] = runConversationConformance(() => openConversationHost(storeFile(), { pageSize: 1 }));
    expect(results.map((r) => [r.id, r.detail])).toEqual(CONVERSATION_CONFORMANCE_CASES.map((c: { id: string }) => [c.id, null]));
  });

  it("catches an adapter with one planted defect, in the case that names it", { timeout: 60_000 }, () => {
    // Revocation that the access port never sees.
    expect(failed(runConversationConformance(withDefect(() => ({ revoke: () => {}, revokeAfterNextCheck: () => {} }))))).toEqual(["revoked-scope", "descriptor-scopes", "recheck-after-access", "revocation-waits-for-its-scope"]);
    // Revocation that is applied late, only after the interrupted call.
    expect(failed(runConversationConformance(withDefect((h) => ({ revokeAfterNextCheck: () => {}, call: (who: string, name: string, args: unknown) => {
      const out = h.call(who, name, args);
      if (who === "b" && name === "spawn_send_message") h.revoke("b", "conversations:write");
      return out;
    } }))))).toContain("recheck-after-access");
    // A restart that comes back on new, empty storage.
    expect(failed(runConversationConformance(() => {
      let host = fixture();
      return new Proxy({}, { get: (_t, key) => key === "restart" ? () => { host.close(); host = fixture(); } : host[key] });
    }))).toEqual(["revoked-scope", "lost-acknowledgement"]);
    // Identity taken from the installation id alone, without the project.
    expect(failed(runConversationConformance(withDefect((h) => ({ call: (who: string, name: string, args: unknown) => h.call(who === "lookalike" ? "a" : who, name, args) }))))).toEqual(["forged-identity"]);
    // An unknown subject treated as an enrolled outsider.
    expect(failed(runConversationConformance(withDefect((h) => ({ call: (who: string, name: string, args: unknown) => h.call(who === "stranger" ? "outsider" : who, name, args) }))))).toEqual(["forged-identity"]);
    // Membership revocation that does nothing.
    expect(failed(runConversationConformance(withDefect(() => ({ leave: () => {} }))))).toEqual(["revoked-membership"]);
    // A history page larger than the bound the host declares.
    expect(failed(runConversationConformance(withDefect(() => ({ pageSize: 2 }))))).toEqual(["history-bounds"]);
    // A private target listed to everyone.
    expect(failed(runConversationConformance(withDefect((h) => ({ call: (who: string, name: string, args: unknown) => {
      const out = h.call(who, name, args);
      return name === "spawn_list_conversation_targets" ? { targets: [...out.targets, { target: h.targets.b_private, label: "Project B, private" }] } : out;
    } }))))).toEqual(["discovery-hides-private"]);
    // A retry that is answered as a new write.
    expect(failed(runConversationConformance(withDefect((h) => {
      let n = 0;
      return { call: (who: string, name: string, args: any) => h.call(who, name, name === "spawn_send_message" ? { ...args, idempotency_key: args.idempotency_key + "#" + n++ } : args) };
    })))).toEqual(["changed-payload", "lost-acknowledgement", "history-bounds"]);
  });

  it("catches a host that serves any one descriptor with the wrong scope", { timeout: 60_000 }, () => {
    const results = (open: () => unknown): Result[] => runConversationConformance(open);
    const detail = (r: Result[]) => r.find((x) => x.id === "descriptor-scopes")?.detail;
    const denied = (what: string, got: string) => `CONFORMANCE_FAILED: ${what}: expected CONVERSATION_NOT_AUTHORIZED, got ${got}`;
    // A read-only participant opens, agrees or drafts.
    const open = results(wrongScope(["spawn_open_conversation"], WRITE));
    expect(failed(open)).toEqual(["descriptor-scopes"]);
    expect(detail(open)).toBe(denied("spawn_open_conversation with the read scope only", "ACCEPTED"));
    const agree = results(wrongScope(["spawn_agree_conversation"], WRITE));
    expect(failed(agree)).toEqual(["descriptor-scopes"]);
    expect(detail(agree)).toBe(denied("spawn_agree_conversation with the read scope only", "ACCEPTED"));
    const draft = results(wrongScope(["spawn_draft_conversation_proposal"], WRITE));
    expect(failed(draft)).toEqual(["descriptor-scopes"]);
    // The draft passes the scope check and is then refused for another reason.
    expect(detail(draft)).toBe(denied("spawn_draft_conversation_proposal with the read scope only", "CONVERSATION_AGREEMENT_REQUIRED"));
    // A write-only participant lists targets.
    const targets = results(wrongScope(["spawn_list_conversation_targets"], READ));
    expect(failed(targets)).toEqual(["descriptor-scopes"]);
    expect(detail(targets)).toBe(denied("spawn_list_conversation_targets with the write scope only", "ACCEPTED"));
    // All four at once.
    const writes = wrongScope(["spawn_open_conversation", "spawn_agree_conversation", "spawn_draft_conversation_proposal"], WRITE);
    const both = () => { const inner: any = writes(); return wrongScopeOver(inner, ["spawn_list_conversation_targets"], READ); };
    expect(failed(results(both))).toEqual(["descriptor-scopes"]);
    // The other three descriptors: a read-only send, and a write-only read or list.
    expect(failed(results(wrongScope(["spawn_send_message"], WRITE)))).toEqual(["revoked-scope", "descriptor-scopes"]);
    expect(failed(results(wrongScope(["spawn_read_conversation"], READ)))).toEqual(["descriptor-scopes"]);
    expect(failed(results(wrongScope(["spawn_list_conversations"], READ)))).toEqual(["descriptor-scopes"]);
  });

  it("reports an adapter that cannot open or close, and still closes the others", { timeout: 60_000 }, () => {
    expect(() => runConversationConformance(undefined)).toThrow("CONFORMANCE_ADAPTER_REQUIRED");
    const broken: Result[] = runConversationConformance(() => { throw Error("ADAPTER_DOWN"); });
    expect(broken).toHaveLength(CONVERSATION_CONFORMANCE_CASES.length);
    expect(broken.every((r) => !r.ok && r.detail === "ADAPTER_DOWN")).toBe(true);
    let closed = 0;
    const results: Result[] = runConversationConformance(withDefect((h) => ({ close: () => { closed++; h.close(); } })));
    expect(failed(results)).toEqual([]);
    expect(closed).toBe(CONVERSATION_CONFORMANCE_CASES.length);
    const leaky: Result[] = runConversationConformance(withDefect((h) => ({ close: () => { h.close(); throw Error("CLOSE_FAILED"); } })));
    expect(leaky.every((r) => !r.ok && r.detail === "CLOSE_FAILED")).toBe(true);
  });
});

describe("conversation fixture host", () => {
  it("keeps grants in the store and reissues subjects on restart", () => {
    const path = storeFile();
    const host = openConversationHost(path);
    try {
      const { conversation_id } = host.call("a", "spawn_open_conversation", { idempotency_key: "a-open", target: host.targets.b });
      const before = host.subject("a");
      host.revoke("b", "conversations:write");
      host.restart();
      // The earlier process's subject is no longer an identity.
      expect(host.subject("a")).not.toBe(before);
      expect(codeOf(() => host.tools.call("spawn_list_conversations", {}, before))).toBe("CONVERSATION_NOT_AUTHORIZED");
      expect(host.call("a", "spawn_list_conversations", {}).conversations.map((c: { conversation_id: string }) => c.conversation_id)).toEqual([conversation_id]);
      // The revocation survived; the read scope was never revoked.
      expect(codeOf(() => host.call("b", "spawn_open_conversation", { idempotency_key: "b-open", target: host.targets.a }))).toBe("CONVERSATION_NOT_AUTHORIZED");
      expect(host.call("b", "spawn_list_conversations", {}).conversations).toHaveLength(1);
      // Targets were registered once and are not registered again.
      expect(host.call("a", "spawn_list_conversation_targets", {}).targets).toEqual([
        { target: host.targets.backroom, label: "AL1C3" }, { target: host.targets.a, label: "Project A" }, { target: host.targets.b, label: "Project B" },
      ]);
    } finally { host.close(); }
    host.close();
  });

  it("leaves a fresh store unused when its first open is refused", () => {
    const path = storeFile();
    expect(codeOf(() => openConversationHost(path, { pageSize: 101 }))).toBe("CONVERSATION_INVALID");
    // The corrected open is still a first open: every target is registered.
    const host = openConversationHost(path, { pageSize: 4 });
    try {
      expect(host.call("a", "spawn_list_conversation_targets", {}).targets).toEqual([
        { target: host.targets.backroom, label: "AL1C3" }, { target: host.targets.a, label: "Project A" }, { target: host.targets.b, label: "Project B" },
      ]);
      expect(host.call("a", "spawn_open_conversation", { idempotency_key: "a-open", target: host.targets.b }).conversation_id).toMatch(/^conv_/);
    } finally { host.close(); }
  });

  it("refuses an earlier incomplete store without changing it and reopens a complete one", () => {
    const valid = storeFile(), host = openConversationHost(valid);
    const grants = host.store.getMeta("fixture-conversation-grants");
    host.restart();
    expect(host.call("a", "spawn_list_conversation_targets", {}).targets).toHaveLength(3);
    host.close();
    const reopened = openConversationHost(valid);
    expect(reopened.call("a", "spawn_list_conversation_targets", {}).targets).toHaveLength(3);
    reopened.close();

    // The state an earlier refused first open left: the grant record only.
    const legacy = storeFile(), raw = new SqliteWorkbenchStore(legacy, { project_ref: "conversation-host", room_ref: "host" }, () => 1_800_000_000_000);
    raw.atomic(() => raw.setMeta("fixture-conversation-grants", grants));
    raw.close();
    expect(codeOf(() => openConversationHost(legacy))).toBe("FIXTURE_INCOMPLETE_STORE_NEW_PATH_REQUIRED");
    const after = new SqliteWorkbenchStore(legacy, { project_ref: "conversation-host", room_ref: "host" }, () => 1_800_000_000_000);
    expect(after.getMeta("fixture-conversation-grants")).toBe(grants);
    after.close();

    // The same store after a later open had created empty tables.
    const emptiedPath = storeFile(), emptied = openConversationHost(emptiedPath);
    emptied.store.atomic(() => emptied.store.sql.exec("DELETE FROM conversation_targets_v1"));
    expect(codeOf(() => emptied.restart())).toBe("FIXTURE_INCOMPLETE_STORE_NEW_PATH_REQUIRED");
    expect(codeOf(() => openConversationHost(emptiedPath))).toBe("FIXTURE_INCOMPLETE_STORE_NEW_PATH_REQUIRED");

    // The earlier code committed each target alone: a first open stopped
    // after the first two targets left a partial set.
    const partialPath = storeFile(), partial = openConversationHost(partialPath);
    partial.store.atomic(() => partial.store.sql.exec("DELETE FROM conversation_targets_v1 WHERE target_ref IN ('inst-b-private','backroom-al1c3')"));
    expect(codeOf(() => partial.restart())).toBe("FIXTURE_INCOMPLETE_STORE_NEW_PATH_REQUIRED");
    expect(codeOf(() => openConversationHost(partialPath))).toBe("FIXTURE_INCOMPLETE_STORE_NEW_PATH_REQUIRED");
    const kept = new SqliteWorkbenchStore(partialPath, { project_ref: "conversation-host", room_ref: "host" }, () => 1_800_000_000_000);
    expect(Array.from(kept.sql.exec("SELECT target_ref FROM conversation_targets_v1 ORDER BY target_ref")).map((r) => (r as { target_ref: string }).target_ref)).toEqual(["inst-a", "inst-b"]);
    expect(kept.getMeta("fixture-conversation-grants")).toBe(grants);
    kept.close();
  });

  it("refuses a store whose grant record is missing or damaged instead of granting afresh", () => {
    const path = storeFile();
    const host = openConversationHost(path);
    host.call("a", "spawn_open_conversation", { idempotency_key: "a-open", target: host.targets.b });
    host.store.atomic(() => host.store.sql.exec("DELETE FROM offline_workbench_meta_v1 WHERE key='fixture-conversation-grants'"));
    expect(codeOf(() => host.restart())).toBe("FIXTURE_AUTHORITY_STATE_UNAVAILABLE");
    const again = () => openConversationHost(path);
    expect(codeOf(again)).toBe("FIXTURE_AUTHORITY_STATE_UNAVAILABLE");

    const other = openConversationHost(storeFile());
    try {
      other.store.atomic(() => other.store.setMeta("fixture-conversation-grants", "not json"));
      expect(codeOf(() => other.call("a", "spawn_list_conversations", {}))).toBe("FIXTURE_AUTHORITY_STATE_UNAVAILABLE");
      other.store.atomic(() => other.store.setMeta("fixture-conversation-grants", "[]"));
      expect(codeOf(() => other.call("a", "spawn_list_conversations", {}))).toBe("FIXTURE_AUTHORITY_STATE_UNAVAILABLE");
    } finally { other.close(); }
  });

  it("refuses malformed options, participants and scopes", () => {
    expect(codeOf(() => openConversationHost(""))).toBe("FIXTURE_OPTIONS");
    expect(codeOf(() => openConversationHost(storeFile(), null))).toBe("FIXTURE_OPTIONS");
    expect(codeOf(() => openConversationHost(storeFile(), { capacity: 1 }))).toBe("FIXTURE_OPTIONS");
    expect(codeOf(() => openConversationHost(storeFile(), { pageSize: 0 }))).toBe("CONVERSATION_INVALID");
    const host = fixture();
    try {
      expect(codeOf(() => host.call("constructor", "spawn_list_conversations", {}))).toBe("FIXTURE_PARTICIPANT");
      expect(codeOf(() => host.subject("stranger"))).toBe("FIXTURE_PARTICIPANT");
      expect(codeOf(() => host.revoke("a", "conversations:admin"))).toBe("FIXTURE_SCOPE");
      expect(codeOf(() => host.revokeAfterNextCheck("nobody", "conversations:write"))).toBe("FIXTURE_PARTICIPANT");
      expect(host.pageSize).toBe(4);
    } finally { host.close(); }
  });
});

describe("two-project conversation demo", () => {
  const demo = fileURLToPath(new URL("../../workbench/conversation-demo.mjs", import.meta.url));
  function run(args: string[] = []) {
    const tmp = scratch();
    const out = spawnSync(process.execPath, ["--experimental-sqlite", demo, ...args], { encoding: "utf8", env: { ...process.env, TMPDIR: tmp, TMP: tmp, TEMP: tmp } });
    return { ...out, tmp };
  }

  it("runs from a clean checkout, reproduces its output and leaves nothing behind", { timeout: 60_000 }, () => {
    const first = run(), second = run();
    expect(first.status).toBe(0);
    expect(second.stdout).toBe(first.stdout);
    expect(first.stdout).not.toContain(first.tmp);
    expect(readdirSync(first.tmp)).toEqual([]);

    const report = JSON.parse(first.stdout);
    expect(report.profile).toBe("local-synthetic-only");
    expect(report.retainedDirectory).toBeNull();
    expect(report.participants.a.project_ref).not.toBe(report.participants.b.project_ref);
    expect(report.steps.map((s: { transition: string; by: string }) => s.transition + ":" + s.by)).toEqual([
      "invitation:a", "participation_agreement:b", "message:a", "transcript_agreement:a", "transcript_agreement:b",
      "unfunded_draft:a", "scoped_request:a", "submitted_result:b", "accepted_result:a",
    ]);
    expect(report.invitation_as_seen_by_b).toEqual({ membership: "invited", transcript_visible: false });
    // The lost acknowledgement was retried after a restart: still two messages.
    expect(report.history.messages).toEqual([
      { seq: 1, project: "project-b", body: "Hello from project B." },
      { seq: 2, project: "project-a", body: "Can you check the selected evidence?" },
    ]);
    expect(report.refusals).toEqual({
      outsider_reads: "CONVERSATION_NOT_AUTHORIZED", lookalike_reads: "CONVERSATION_NOT_AUTHORIZED", unissued_subject_reads: "CONVERSATION_NOT_AUTHORIZED",
      changed_body_under_same_key: "CONVERSATION_ORIGINAL_CONFLICT", request_before_agreement: "CONVERSATION_AGREEMENT_REQUIRED",
      private_target_from_another_project: "CONVERSATION_TARGET_UNAVAILABLE", missing_target: "CONVERSATION_TARGET_UNAVAILABLE",
    });
    expect(report.outsider_conversations).toBe(0);
    expect(report.conformance).toMatchObject({ passed: CONVERSATION_CONFORMANCE_CASES.length, total: CONVERSATION_CONFORMANCE_CASES.length });
    expect(report.functional_sha256).toMatch(/^sha256:[a-f0-9]{64}$/);
  });

  it("keeps the scratch store only when asked, and refuses unknown arguments", { timeout: 60_000 }, () => {
    const kept = run(["--keep"]);
    expect(kept.status).toBe(0);
    const report = JSON.parse(kept.stdout);
    expect(report.retainedDirectory.startsWith(kept.tmp)).toBe(true);
    expect(readdirSync(report.retainedDirectory)).toContain("host.sqlite");
    const bad = run(["--publish"]);
    expect(bad.status).not.toBe(0);
    expect(bad.stdout).toBe("");
    expect(readdirSync(bad.tmp)).toEqual([]);
  });
});
