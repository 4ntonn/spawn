import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  chownSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, fork } from "node:child_process";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { canonicalRepositoryData as canonical } from "../src/contracts.ts";
import { openSupervisorEvidenceStore } from "../src/supervisor-evidence.ts";
import {
  createSupervisorRuntime,
  createSupervisorRunnerService,
} from "../src/supervisor-runtime.ts";
import {
  SUPERVISOR_PROTOCOL,
  SUPERVISOR_BILLING,
  signSupervisor,
  verifySupervisor,
  supervisorHash,
  supervisorByteHash,
  supervisorScope,
} from "../src/supervisor-protocol.ts";
import { fixture, h, signal } from "./supervisor-fixture.mjs";
const client = generateKeyPairSync("ed25519");
const control = generateKeyPairSync("ed25519");
const billing = generateKeyPairSync("ed25519");
const otherHash = "sha256:" + "b".repeat(64);
function temporary(t) {
  const root = mkdtempSync(join(tmpdir(), "supervisor-evidence-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
function config(root, overrides = {}) {
  return {
    directory: join(root, "evidence"),
    maxRecordBytes: 64 * 1024,
    maxTotalBytes: 1024 * 1024,
    maxRecords: 100,
    maxDatabasePages: 512,
    ...overrides,
  };
}
async function record(result = { status: "unknown", value: null }, prepared) {
  const f = prepared ?? (await fixture());
  const body = { manifest: f.manifest, input: null };
  const payload = {
    version: SUPERVISOR_PROTOCOL,
    key_id: "client-1",
    nonce: randomBytes(32).toString("hex"),
    origin: "https://supervisor.invalid",
    method: "POST",
    path: "/v1/isolated-runner/inspect",
    scope: supervisorScope(f.manifest, h),
    body_hash: supervisorHash(body),
    body,
  };
  const response = canonical(
    signSupervisor(
      {
        version: SUPERVISOR_PROTOCOL,
        key_id: "control-1",
        nonce: payload.nonce,
        request_hash: supervisorHash(payload),
        scope: payload.scope,
        result,
      },
      control.privateKey,
    ),
  );
  const { body: _, ...request } = payload;
  return {
    request_hash: supervisorHash(payload),
    request,
    response,
    evidence_hash: supervisorHash(JSON.parse(response)),
  };
}
async function child(options, extra = {}) {
  const subprocess = fork(
    new URL("./supervisor-evidence-child.mjs", import.meta.url),
    [],
    { stdio: ["ignore", "ignore", "pipe", "ipc"] },
  );
  let stderr = "";
  subprocess.stderr.on("data", (data) => {
    stderr += data;
  });
  const message = Promise.race([
    once(subprocess, "message").then(([value]) => value),
    once(subprocess, "exit").then(([code]) => {
      throw new Error(`child exited ${code}: ${stderr}`);
    }),
  ]);
  subprocess.send({ options, ...extra });
  return { subprocess, result: await message };
}
function dbEdit(options, edit) {
  const db = new DatabaseSync(join(options.directory, "evidence.sqlite"));
  try {
    edit(db);
  } finally {
    db.close();
  }
}

test("evidence: immutable records survive close/reopen; exact duplicates cost no quota; scope and bounded metadata audit", async (t) => {
  const options = config(temporary(t));
  const first = await record();
  const second = await record();
  const scope = first.request.scope;
  let store = openSupervisorEvidenceStore(options);
  await store.retainEvidence(first);
  await store.retainEvidence(second);
  for (let i = 0; i < 3; i++)
    await store.retainEvidence(JSON.parse(canonical(first)));
  const conflict = structuredClone(first);
  conflict.request.origin = "https://changed.invalid";
  await assert.rejects(store.retainEvidence(conflict), /CONFLICT/);
  const envelope = JSON.parse(first.response);
  envelope.payload.result = { private: "changed result" };
  const changed = {
    ...first,
    response: canonical(signSupervisor(envelope.payload, control.privateKey)),
  };
  changed.evidence_hash = supervisorHash(JSON.parse(changed.response));
  await assert.rejects(store.retainEvidence(changed), /CONFLICT/);
  assert.deepEqual(store.read(scope, first.request_hash), first);
  for (const field of Object.keys(scope)) {
    assert.throws(
      () => store.read({ ...scope, [field]: otherHash }, first.request_hash),
      /SCOPE/,
    );
    assert.deepEqual(
      store.list({ ...scope, [field]: otherHash }, { limit: 1 }).entries,
      [],
    );
  }
  assert.throws(() =>
    store.read({ job_key: scope.job_key }, first.request_hash),
  );
  assert.throws(() => store.list(scope, { limit: 101 }), /CONFIG/);
  assert.throws(() => store.list(scope, { limit: 0 }), /CONFIG/);
  const page = store.list(scope, { limit: 1 });
  assert.equal(page.entries.length, 1);
  assert.equal(page.entries[0].request_hash, first.request_hash);
  assert.deepEqual(
    Object.keys(page.entries[0]).sort(),
    [
      "sequence",
      "request_hash",
      "evidence_hash",
      "path",
      "record_bytes",
    ].sort(),
  );
  assert.equal(
    page.entries[0].record_bytes,
    Buffer.byteLength(canonical(first)),
  );
  assert.equal(
    store.list(scope, { limit: 1, after: page.nextAfter }).entries[0]
      .request_hash,
    second.request_hash,
  );
  assert.equal(store.list(scope, { limit: 2 }).nextAfter, null);
  store.close();
  assert.equal(lstatSync(options.directory).mode & 0o777, 0o700);
  assert.equal(
    lstatSync(join(options.directory, "evidence.sqlite")).mode & 0o777,
    0o600,
  );
  assert(
    readFileSync(join(options.directory, "evidence.sqlite")).includes(
      Buffer.from(first.request_hash),
    ),
  );
  store = openSupervisorEvidenceStore(options);
  assert.deepEqual(store.read(scope, first.request_hash), first);
  assert.equal(store.list(scope, { limit: 100 }).entries.length, 2);
  store.close();
  await assert.rejects(store.retainEvidence(first), /CLOSED/);
});

test("evidence: committed acknowledgement survives SIGKILL without clean close", async (t) => {
  const options = config(temporary(t));
  const original = await record();
  const { subprocess, result } = await child(options, {
    record: original,
    wait: true,
  });
  t.after(() => subprocess.kill("SIGKILL"));
  assert.equal(result.status, "acknowledged");
  const exited = once(subprocess, "exit");
  subprocess.kill("SIGKILL");
  assert.equal((await exited)[1], "SIGKILL");
  const store = openSupervisorEvidenceStore(options);
  assert.deepEqual(
    store.read(original.request.scope, original.request_hash),
    original,
  );
  store.close();
});

test("evidence: lifetime SQLite lock refuses a second same-process owner and a child; close releases ownership", async (t) => {
  const options = config(temporary(t));
  const store = openSupervisorEvidenceStore(options);
  assert.throws(() => openSupervisorEvidenceStore(options), /LOCKED/);
  const refused = await child(options);
  assert.equal(refused.result.status, "refused");
  assert.match(refused.result.error, /LOCKED/);
  await once(refused.subprocess, "exit");
  await store.retainEvidence(await record());
  store.close();
  const allowed = await child(options);
  assert.equal(allowed.result.status, "acknowledged");
  await once(allowed.subprocess, "exit");
});

test("evidence: closed canonical record validation rejects source bodies, rebinding and hash changes without raw error disclosure", async (t) => {
  const options = config(temporary(t));
  const store = openSupervisorEvidenceStore(options);
  const original = await record({ private: "DO_NOT_DISCLOSE" });
  const edits = [
    (r) => {
      delete r.request;
    },
    (r) => {
      r.source = "DO_NOT_DISCLOSE";
    },
    (r) => {
      r.request.body = { source: "DO_NOT_DISCLOSE" };
    },
    (r) => {
      delete r.request.body_hash;
    },
    (r) => {
      r.request.extra = true;
    },
    (r) => {
      r.request.nonce = "bad";
    },
    (r) => {
      r.request.scope.job_key = otherHash;
    },
    (r) => {
      r.request_hash = otherHash;
    },
    (r) => {
      r.evidence_hash = otherHash;
    },
    (r) => {
      r.response = " " + r.response;
    },
    (r) => {
      r.response = r.response.replace(
        '"payload":',
        '"payload":null,"payload":',
      );
    },
    (r) => {
      r.response = "DO_NOT_DISCLOSE";
    },
    (r) => {
      r.response = canonical({ ...JSON.parse(r.response), extra: true });
      r.evidence_hash = supervisorHash(JSON.parse(r.response));
    },
  ];
  for (const edit of edits) {
    const invalid = structuredClone(original);
    edit(invalid);
    await assert.rejects(
      store.retainEvidence(invalid),
      (error) =>
        /^SLOP_CASH_SUPERVISOR_EVIDENCE_/.test(error.message) &&
        !error.message.includes("DO_NOT_DISCLOSE"),
    );
  }
  assert.equal(
    store.list(original.request.scope, { limit: 100 }).entries.length,
    0,
  );
  await store.retainEvidence(original);
  store.close();
});

test("evidence: serialized fields stay complete before acknowledgement, including nested non-enumerable properties", async (t) => {
  const options = config(temporary(t));
  const retained = await record();
  let store = openSupervisorEvidenceStore(options);
  try {
    await store.retainEvidence(retained);
    const original = await record();
    for (const location of [[], ["request"], ["request", "scope"]]) {
      const source = location.reduce((value, key) => value[key], original);
      const fields =
        "response" in source
          ? [
              "response",
              ...Object.keys(source).filter((field) => field !== "response"),
            ]
          : Object.keys(source);
      for (const field of fields) {
        const hidden = structuredClone(original);
        const target = location.reduce((value, key) => value[key], hidden);
        Object.defineProperty(target, field, {
          value: target[field],
          enumerable: false,
        });
        await assert.rejects(store.retainEvidence(hidden), /INVALID/);
        assert.deepEqual(
          store.read(retained.request.scope, retained.request_hash),
          retained,
        );
        assert.equal(
          store.list(retained.request.scope, { limit: 100 }).entries.length,
          1,
        );
      }
    }
  } finally {
    store.close();
  }
  store = openSupervisorEvidenceStore(options);
  assert.deepEqual(
    store.read(retained.request.scope, retained.request_hash),
    retained,
  );
  store.close();
});

test("evidence: physical file tail above the page-derived byte ceiling is refused before reopening without altering history", async (t) => {
  const options = config(temporary(t), { maxDatabasePages: 16 });
  const retained = await record();
  const store = openSupervisorEvidenceStore(options);
  await store.retainEvidence(retained);
  store.close();
  const path = join(options.directory, "evidence.sqlite");
  appendFileSync(path, Buffer.alloc(100000));
  const unchanged = readFileSync(path);
  assert(unchanged.length > options.maxDatabasePages * 4096);
  let unexpected;
  try {
    assert.throws(() => {
      unexpected = openSupervisorEvidenceStore(options);
    }, /CAPACITY/);
  } finally {
    unexpected?.close();
  }
  assert.deepEqual(readFileSync(path), unchanged);
});

test("evidence: active reads and retention refuse a physical file enlarged beyond its ceiling", async (t) => {
  const options = config(temporary(t), { maxDatabasePages: 16 });
  const retained = await record();
  const store = openSupervisorEvidenceStore(options);
  try {
    await store.retainEvidence(retained);
    const path = join(options.directory, "evidence.sqlite");
    // A separate process avoids closing an unrelated descriptor in the lock owner.
    execFileSync(process.execPath, [
      "-e",
      "require('node:fs').appendFileSync(process.argv[1], Buffer.alloc(100000))",
      path,
    ]);
    assert(lstatSync(path).size > options.maxDatabasePages * 4096);
    assert.throws(
      () => store.read(retained.request.scope, retained.request_hash),
      /CAPACITY/,
    );
    assert.throws(
      () => store.list(retained.request.scope, { limit: 1 }),
      /CAPACITY/,
    );
    await assert.rejects(store.retainEvidence(retained), /CAPACITY/);
  } finally {
    store.close();
  }
});

test("evidence: startup refuses byte/hash/binding/accounting corruption, unknown schemas and versions", async (t) => {
  const original = await record({ private: "DO_NOT_DISCLOSE" });
  const edits = [
    (db) => db.exec("PRAGMA user_version=2"),
    (db) => db.exec("PRAGMA application_id=0"),
    (db) => db.exec("CREATE TABLE unrelated (value TEXT)"),
    (db) =>
      db.exec(
        "CREATE TRIGGER changed AFTER INSERT ON supervisor_evidence BEGIN SELECT 1; END",
      ),
    (db) =>
      db.prepare("UPDATE supervisor_evidence SET record_hash=?").run(otherHash),
    (db) =>
      db
        .prepare("UPDATE supervisor_evidence SET record=?")
        .run("DO_NOT_DISCLOSE"),
    (db) =>
      db.exec("UPDATE supervisor_evidence SET record_bytes=record_bytes+1"),
    (db) =>
      db
        .prepare("UPDATE supervisor_evidence SET scope=?")
        .run(
          canonical({ ...original.request.scope, manifest_hash: otherHash }),
        ),
    (db) => {
      const changed = structuredClone(original);
      changed.request_hash = otherHash;
      const text = canonical(changed);
      db.prepare(
        "UPDATE supervisor_evidence SET record=?,record_hash=?,record_bytes=?,request_hash=?",
      ).run(
        text,
        supervisorByteHash(Buffer.from(text)),
        Buffer.byteLength(text),
        otherHash,
      );
    },
    (db) => db.exec("UPDATE evidence_limits SET max_total_bytes=1"),
  ];
  for (const edit of edits) {
    const options = config(temporary(t));
    const store = openSupervisorEvidenceStore(options);
    await store.retainEvidence(original);
    store.close();
    dbEdit(options, edit);
    assert.throws(
      () => openSupervisorEvidenceStore(options),
      (error) =>
        /^SLOP_CASH_SUPERVISOR_EVIDENCE_/.test(error.message) &&
        !error.message.includes("DO_NOT_DISCLOSE"),
    );
  }
  for (const contents of [
    "",
    "DO_NOT_DISCLOSE",
    "SQLite format 3\0" + "x".repeat(200),
  ]) {
    const options = config(temporary(t));
    mkdirSync(options.directory, { mode: 0o700 });
    writeFileSync(join(options.directory, "evidence.sqlite"), contents, {
      mode: 0o600,
    });
    assert.throws(() => openSupervisorEvidenceStore(options));
    assert.equal(
      readFileSync(join(options.directory, "evidence.sqlite"), "utf8"),
      contents,
    );
  }
  const unrelated = config(temporary(t));
  mkdirSync(unrelated.directory, { mode: 0o700 });
  const db = new DatabaseSync(join(unrelated.directory, "evidence.sqlite"));
  db.exec("CREATE TABLE unrelated (x TEXT)");
  db.close();
  chmodSync(join(unrelated.directory, "evidence.sqlite"), 0o600);
  assert.throws(() => openSupervisorEvidenceStore(unrelated), /SCHEMA/);
});

test("evidence: unsafe directories, database/sidecar ownership, permissions, symlinks and hardlinks are refused without chmod", async (t) => {
  for (const kind of [
    "directory_mode",
    "directory_link",
    "ancestor_link",
    "file_mode",
    "file_link",
    "file_hardlink",
    "journal_link",
    "journal_hardlink",
    "wal",
    "unrelated",
    "owner",
  ]) {
    const root = temporary(t);
    const options = config(root);
    const store = openSupervisorEvidenceStore(options);
    store.close();
    const path = join(options.directory, "evidence.sqlite");
    if (kind === "directory_mode") chmodSync(options.directory, 0o755);
    if (kind === "directory_link") {
      options.directory = join(root, "alias");
      symlinkSync(join(root, "evidence"), options.directory);
    }
    if (kind === "ancestor_link") {
      symlinkSync(root, join(root, "alias"));
      options.directory = join(root, "alias", "evidence");
    }
    if (kind === "file_mode") chmodSync(path, 0o644);
    if (kind === "file_link") {
      rmSync(path);
      writeFileSync(join(root, "outside"), "", { mode: 0o600 });
      symlinkSync(join(root, "outside"), path);
    }
    if (kind === "file_hardlink") linkSync(path, join(root, "outside"));
    if (kind === "journal_link") symlinkSync(path, path + "-journal");
    if (kind === "journal_hardlink") linkSync(path, path + "-journal");
    if (kind === "wal") writeFileSync(path + "-wal", "", { mode: 0o600 });
    if (kind === "unrelated")
      writeFileSync(join(options.directory, "runner.sqlite"), "unrelated", {
        mode: 0o600,
      });
    if (kind === "owner") {
      if (process.getuid() !== 0) continue;
      chownSync(path, 65534, 65534);
    }
    assert.throws(() => openSupervisorEvidenceStore(options), /PATH/);
    if (kind === "directory_mode")
      assert.equal(lstatSync(options.directory).mode & 0o777, 0o755);
    if (kind === "file_mode") assert.equal(lstatSync(path).mode & 0o777, 0o644);
  }
});

test("evidence: an existing foreign-owned private directory is refused without modification", (t) => {
  const directory = "/etc/ssl/private";
  let before;
  try {
    before = lstatSync(directory);
  } catch {
    t.skip("No inspectable foreign-owned private directory");
    return;
  }
  if (
    !before.isDirectory() ||
    before.isSymbolicLink() ||
    before.uid === process.getuid() ||
    (before.mode & 0o7777) !== 0o700
  ) {
    t.skip("No inspectable foreign-owned private directory");
    return;
  }
  assert.throws(
    () => openSupervisorEvidenceStore(config("/", { directory })),
    /PATH/,
  );
  const after = lstatSync(directory);
  assert.equal(after.ino, before.ino);
  assert.equal(after.uid, before.uid);
  assert.equal(after.mode, before.mode);
  assert.equal(after.mtimeMs, before.mtimeMs);
});

test("evidence: record/count/UTF-8 byte quotas survive restart, refuse lowering, preserve originals, and permit explicit expansion", async (t) => {
  const first = await record({ private: "é".repeat(1000) });
  const next = await record();
  const bytes = Buffer.byteLength(canonical(first));
  for (const overrides of [
    { maxRecordBytes: bytes - 1 },
    { maxRecords: 1 },
    { maxRecordBytes: bytes, maxTotalBytes: bytes },
  ]) {
    const options = config(temporary(t), overrides);
    let store = openSupervisorEvidenceStore(options);
    if (overrides.maxRecordBytes === bytes - 1) {
      await assert.rejects(store.retainEvidence(first), /CAPACITY/);
      store.close();
      continue;
    }
    await store.retainEvidence(first);
    await store.retainEvidence(first);
    await assert.rejects(store.retainEvidence(next), /CAPACITY/);
    assert.deepEqual(
      store.read(first.request.scope, first.request_hash),
      first,
    );
    store.close();
    store = openSupervisorEvidenceStore(options);
    await assert.rejects(store.retainEvidence(next), /CAPACITY/);
    assert.equal(
      store.list(first.request.scope, { limit: 100 }).entries.length,
      1,
    );
    store.close();
    assert.throws(
      () =>
        openSupervisorEvidenceStore({ ...options, maxRecordBytes: bytes - 1 }),
      /CAPACITY/,
    );
    assert.throws(
      () =>
        openSupervisorEvidenceStore({
          ...options,
          maxRecordBytes: bytes - 1,
          maxTotalBytes: bytes - 1,
        }),
      /CAPACITY/,
    );
    store = openSupervisorEvidenceStore({
      ...options,
      maxRecords: 100,
      maxRecordBytes: 64 * 1024,
      maxTotalBytes: 1024 * 1024,
    });
    await store.retainEvidence(next);
    assert.deepEqual(
      store.read(first.request.scope, first.request_hash),
      first,
    );
    store.close();
  }
});

test("evidence: actual SQLite page cap rolls back a full insert and preserves old records after restart", async (t) => {
  const options = config(temporary(t), {
    maxDatabasePages: 9,
    maxRecordBytes: 256 * 1024,
    maxTotalBytes: 1024 * 1024,
  });
  const first = await record();
  let store = openSupervisorEvidenceStore(options);
  await store.retainEvidence(first);
  const large = await record({ private: "x".repeat(100000) });
  await assert.rejects(store.retainEvidence(large), /CAPACITY/);
  assert.deepEqual(store.read(first.request.scope, first.request_hash), first);
  assert.equal(store.read(first.request.scope, large.request_hash), null);
  store.close();
  dbEdit(options, (db) => {
    assert(
      db.prepare("PRAGMA page_count").get().page_count <=
        options.maxDatabasePages,
    );
    assert.equal(
      db.prepare("SELECT count(*) AS n FROM supervisor_evidence").get().n,
      1,
    );
  });
  assert(
    lstatSync(join(options.directory, "evidence.sqlite")).size <=
      options.maxDatabasePages * 4096,
  );
  assert.throws(
    () => openSupervisorEvidenceStore({ ...options, maxDatabasePages: 1 }),
    /CAPACITY/,
  );
  store = openSupervisorEvidenceStore(options);
  await assert.rejects(store.retainEvidence(large), /CAPACITY/);
  assert.deepEqual(store.read(first.request.scope, first.request_hash), first);
  store.close();
  store = openSupervisorEvidenceStore({ ...options, maxDatabasePages: 100 });
  await store.retainEvidence(large);
  assert.deepEqual(store.read(first.request.scope, first.request_hash), first);
  store.close();
});

async function composition(t, store) {
  const f = await fixture();
  const scope = supervisorScope(f.manifest, h);
  const identity = {
    host_identity_hash: h,
    account_identity_hash: h,
    pricing_identity_hash: scope.pricing_identity_hash,
    qualification_hash: scope.qualification_hash,
  };
  const seen = [];
  const state = { malformed: false, beforeRetention: null };
  const supervisor = {
    origin: "https://supervisor.invalid",
    hostIdentityHash: h,
    clientKeyId: "client-1",
    clientPrivateKey: client.privateKey,
    retainedTrust: [
      {
        ...identity,
        key_id: "control-1",
        purpose: "control",
        public_key: control.publicKey,
      },
      {
        ...identity,
        key_id: "billing-1",
        purpose: "original_billing",
        public_key: billing.publicKey,
      },
    ],
    installedEvidence: {
      ...identity,
      evidence_hash: h,
      valid_until_ms: 10000,
      billing_scheme: SUPERVISOR_BILLING,
    },
    verifyInstalledEvidence: async () => true,
    retainEvidence: store.retainEvidence,
    deadlineMs: 1000,
    now: () => 1000,
    testTransport: async (_url, init) => {
      const request = verifySupervisor(JSON.parse(init.body), client.publicKey);
      assert.equal(request.body_hash, supervisorHash(request.body));
      const action = request.path.split("/").at(-1);
      seen.push(action);
      state.beforeRetention?.();
      const result =
        action === "usage"
          ? { status: "unknown", value: null }
          : {
              status: "observed",
              value: {
                runtime_id: "runtime-1",
                state: state.malformed ? "unsupported-state" : "running",
                output: null,
                logs: null,
                termination: null,
              },
            };
      const response = signSupervisor(
        {
          version: SUPERVISOR_PROTOCOL,
          key_id: action === "usage" ? "billing-1" : "control-1",
          nonce: request.nonce,
          request_hash: supervisorHash(request),
          scope: request.scope,
          result,
        },
        action === "usage" ? billing.privateKey : control.privateKey,
      );
      return new Response(canonical(response));
    },
  };
  const serviceOptions = {
    stateDirectory: join(temporary(t), "runner"),
    supervisor,
    readPreparedSource: async () => f.source,
    authorize: async () => {},
    freshEnabled: () => true,
    qualification: f.qualification,
    allowInjectedTest: true,
    now: () => 1000,
  };
  return { ...f, scope, state, seen, supervisor, serviceOptions };
}

test("evidence/integration: authenticated raw result commits before semantic projection, including a rejected result", async (t) => {
  const options = config(temporary(t));
  let store = openSupervisorEvidenceStore(options);
  const f = await composition(t, store);
  const runtime = createSupervisorRuntime(f.supervisor);
  f.state.malformed = true;
  await assert.rejects(runtime.inspect(f.manifest, signal), /STATE/);
  let entries = store.list(f.scope, { limit: 100 }).entries;
  assert.equal(entries.length, 1);
  assert.equal(
    JSON.parse(store.read(f.scope, entries[0].request_hash).response).payload
      .result.value.state,
    "unsupported-state",
  );
  f.state.malformed = false;
  await runtime.inspect(f.manifest, signal);
  entries = store.list(f.scope, { limit: 100 }).entries;
  assert.equal(entries.length, 2);
  assert.notEqual(entries[0].request_hash, entries[1].request_hash);
  store.close();
  store = openSupervisorEvidenceStore(options);
  assert.equal(store.list(f.scope, { limit: 100 }).entries.length, 2);
  store.close();
});

test("evidence/integration: full sink fails submit projection, preserves actual journal and unknown bill, and historical recovery never resubmits", async (t) => {
  const options = config(temporary(t), { maxRecords: 1 });
  let store = openSupervisorEvidenceStore(options);
  const f = await composition(t, store);
  const filler = await record();
  await store.retainEvidence(filler);
  let service = await createSupervisorRunnerService(f.serviceOptions);
  await assert.rejects(service.submitRunnerJob(f.manifest, signal), /CAPACITY/);
  assert.equal((await service.inspectRunnerJob(f.manifest)).state, "submitted");
  assert.deepEqual(f.seen, ["submit"]);
  service.close();
  store.close();
  // Dispatch intent and original survive; unknown cost cannot settle/release.
  const journal = new DatabaseSync(
    join(f.serviceOptions.stateDirectory, "runner.sqlite"),
  );
  const original = journal
    .prepare("SELECT manifest,dispatch_intent,receipt FROM runner_originals")
    .get();
  assert.equal(original.manifest, canonical(f.manifest));
  assert.equal(original.dispatch_intent, 1);
  assert.equal(JSON.parse(original.receipt).state, "submitted");
  assert.equal(JSON.parse(original.receipt).runtime_id, null);
  journal.close();
  const historical = (evidence) => ({
    ...f.serviceOptions,
    freshEnabled: () => false,
    qualification: null,
    supervisor: {
      ...f.supervisor,
      installedEvidence: null,
      retainEvidence: evidence.retainEvidence,
      verifyInstalledEvidence: async () => {
        throw new Error("fresh gate called");
      },
    },
  });
  store = openSupervisorEvidenceStore(options);
  service = await createSupervisorRunnerService(historical(store));
  try {
    await assert.rejects(
      service.reconcileRunnerJob(f.manifest, signal),
      /CAPACITY/,
    );
    await assert.rejects(service.readFinalBill(f.manifest, signal), /CAPACITY/);
    const pending = await service.inspectRunnerJob(f.manifest);
    assert.equal(pending.state, "submitted");
    assert.equal(pending.runtime_id, null);
    assert.equal(f.seen.filter((action) => action === "submit").length, 1);
    assert.deepEqual(
      store.read(filler.request.scope, filler.request_hash),
      filler,
    );
    assert.equal(store.list(f.scope, { limit: 100 }).entries.length, 1);
  } finally {
    service.close();
    store.close();
  }
  store = openSupervisorEvidenceStore({ ...options, maxRecords: 10 });
  service = await createSupervisorRunnerService(historical(store));
  try {
    assert.equal(
      (await service.submitRunnerJob(f.manifest, signal)).state,
      "running",
    );
    await assert.rejects(
      service.readFinalBill(f.manifest, signal),
      /BILL_UNKNOWN/,
    );
    assert.equal(f.seen.filter((action) => action === "submit").length, 1);
    assert(f.seen.includes("inspect"));
    assert(f.seen.includes("usage"));
    assert.deepEqual(
      store.read(filler.request.scope, filler.request_hash),
      filler,
    );
    assert.equal(store.list(f.scope, { limit: 100 }).entries.length, 3);
  } finally {
    service.close();
    store.close();
  }
  store = openSupervisorEvidenceStore({ ...options, maxRecords: 10 });
  assert.equal(store.list(f.scope, { limit: 100 }).entries.length, 3);
  store.close();
});
