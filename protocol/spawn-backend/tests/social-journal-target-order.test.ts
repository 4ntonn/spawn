import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { SqlLike } from "../src/common";
import { SocialJournal, type SocialReview } from "../src/social/journal";

// The ICU default locale is fixed when a process starts and cannot be
// changed in-process, so each host locale runs in a fresh vitest child
// that reports its decision through this file.
const PROBE = "SPAWN_TEST_SOCIAL_JOURNAL_LOCALE_PROBE";
const SCOPE = { owner_id: "owner-1", project_id: "proj-1" };
const HEX64 = "b".repeat(64);
const MEDIA = `https://app.example/_social/media/${"a".repeat(64)}`;
// Thai collation ignores "-" and "_", so under LC_ALL=th_TH.UTF-8 these two
// distinct post IDs compare equal and their order depends only on input order.
const TARGETS = [
  { id: "a-b", account_id: "acct-1", platform: "x" },
  { id: "ab", account_id: "acct-2", platform: "instagram" },
] as const;

function makeReview(): SocialReview {
  const targets = TARGETS.map(({ account_id }) => ({ account_id }));
  return {
    id: "rev-1",
    scope: SCOPE,
    body: { targets, media: [{ url: MEDIA }] },
    request_hash: `sha256:${HEX64}`,
    idempotency_key: "idem-1",
    expires_at_ms: 61_000,
    export_expires_at_ms: 121_000,
    approved: false,
    preview: { url: MEDIA, content_sha256: HEX64 },
    artifact: { artifact_id: "art-1", content_sha256: HEX64 },
    targets,
  };
}

/** Poll one published post twice while the publisher lists its targets in a different order. */
function observedState(): string {
  const db = new DatabaseSync(":memory:");
  const sql: SqlLike = {
    exec<T = Record<string, unknown>>(query: string, ...params: unknown[]) {
      const stmt = db.prepare(query);
      if (query.trimStart().toUpperCase().startsWith("SELECT"))
        return stmt.all(...(params as never[])) as T[];
      stmt.run(...(params as never[]));
      return [] as T[];
    },
  };
  const tx = <T>(fn: () => T): T => {
    db.exec("BEGIN");
    try {
      const res = fn();
      db.exec("COMMIT");
      return res;
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  };
  const journal = new SocialJournal(sql, tx, () => 500);
  const review = makeReview();
  journal.create(review);
  journal.approve(SCOPE, review.id, review.request_hash);
  journal.link(SCOPE, review.id, "post-1");
  const post = (targets: readonly (typeof TARGETS)[number][]) => ({
    id: "post-1",
    status: "published",
    version: 1,
    publish_at: new Date(0).toISOString(),
    targets: targets.map((target) => ({
      ...target,
      status: "published",
      // A published post is terminal only with visible remote_id
      // evidence on every target (finished() in export-cleanup.ts);
      // this test is about target identity order, so carry it.
      remote_id: `remote-${target.id}`,
    })),
  });
  for (const targets of [TARGETS, [...TARGETS].reverse()])
    journal.observe(
      SCOPE,
      review.id,
      journal.beginObservation(SCOPE, review.id),
      post(targets),
    );
  const [row] = sql.exec<{ body: string }>(
    "SELECT body FROM social_publish_observations WHERE review_id = ?",
    review.id,
  );
  return (JSON.parse(row.body) as { state: string }).state;
}

const probe = process.env[PROBE];
if (probe) {
  it("reports the observation state reached under the inherited ICU locale", () => {
    writeFileSync(
      probe,
      JSON.stringify({
        locale: new Intl.Collator().resolvedOptions().locale,
        state: observedState(),
      }),
    );
  });
} else {
  const vitest = join(
    dirname(createRequire(import.meta.url).resolve("vitest/package.json")),
    "vitest.mjs",
  );
  const probeUnder = (locale: string) => {
    const dir = mkdtempSync(join(tmpdir(), "spawn-social-journal-locale-"));
    const out = join(dir, "probe.json");
    try {
      const env = Object.fromEntries(
        Object.entries(process.env).filter(
          ([key]) => key !== PROBE && !key.startsWith("VITEST_"),
        ),
      );
      const child = spawnSync(
        process.execPath,
        [vitest, "run", fileURLToPath(import.meta.url), "--reporter=dot"],
        {
          env: { ...env, LC_ALL: locale, LANG: locale, [PROBE]: out },
          encoding: "utf8",
          timeout: 120_000,
        },
      );
      expect(child.status, `${child.stdout}\n${child.stderr}`).toBe(0);
      return JSON.parse(readFileSync(out, "utf8")) as {
        locale: string;
        state: string;
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  describe("SocialJournal compares publisher target identities by ordinal ID", () => {
    it("keeps observing the same published post when the publisher reorders its targets", () => {
      expect(observedState()).toBe("terminal");
    });

    // ICU reads the locale from the environment even when the OS lacks it.
    it.each([
      ["C.UTF-8", "en-US"],
      ["da_DK.UTF-8", "da-DK"],
      ["th_TH.UTF-8", "th-TH"],
    ])("reaches the same decision under LC_ALL=%s", (locale, icu) => {
      expect(probeUnder(locale)).toEqual({ locale: icu, state: "terminal" });
    }, 120_000);
  });
}
