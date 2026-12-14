import test from "node:test";
import assert from "node:assert/strict";
import { checkManifest } from "./check.mjs";

import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

const validStyle = {
  schema_version: "spawn.mod.v1",
  id: "caption-color-fixture",
  version: 1,
  kind: "caption-style",
  name: "Caption Color Fixture",
  description: "A fixture for validating caption colors.",
  author: "bfs2021",
  license: "MIT",
  content: {
    enabled: true,
    font: "sans",
    font_size: 72,
    text_color: "#FFFFFF",
    highlight_color: "#FF3EA5",
    outline_color: "#000000",
    outline_width: 2,
    shadow: 1,
    x_pct: 50,
    y_pct: 50,
    words_per_group: 2,
    uppercase: true,
    animation: "pop",
    animation_ms: 120,
  },
};

test("accepts valid color strings in all three fields", () => {
  assert.deepEqual(checkManifest(structuredClone(validStyle)), []);
});

test("accepts a single-hyphen GitHub handle", () => {
  const m = structuredClone(validStyle);
  m.author = "octo-cat";
  assert.deepEqual(checkManifest(m), []);
});

for (const author of ["abc-", "a--b"]) {
  test(`rejects "${author}" as a GitHub handle`, () => {
    const m = structuredClone(validStyle);
    m.author = author;
    const errors = checkManifest(m);
    assert.ok(
      errors.some((e) => e.includes(".author:")),
      `expected an error for author "${author}", got: ${JSON.stringify(errors)}`,
    );
  });
}

test("rejects control characters in name and description", () => {
  for (const [field, value] of [["name", "Neon\u0007Karaoke"], ["description", "Line one\nLine two"], ["name", "Bad\u0000Name"]]) {
    const m = structuredClone(validStyle);
    m[field] = value;
    const errors = checkManifest(m);
    assert.ok(
      errors.some((e) => e.includes(`.${field}:`) && e.includes("no control characters")),
      `expected a control-character error for ${field}, got: ${JSON.stringify(errors)}`,
    );
  }
});

test("rejects line and paragraph separators in name and description", () => {
  // U+2028/U+2029 break display text onto a new line like "\n" (already
  // refused as a control character), so they must not slip single-line
  // catalogue text past the same rule.
  for (const [field, value] of [
    ["name", "Neon\u2028Karaoke"],
    ["name", "Neon\u2029Karaoke"],
    ["description", "Line one\u2028Line two"],
    ["description", "Line one\u2029Line two"],
  ]) {
    const m = structuredClone(validStyle);
    m[field] = value;
    const errors = checkManifest(m);
    assert.ok(
      errors.some((e) => e.includes(`.${field}:`) && e.includes("no control characters")),
      `expected a control-character error for ${field} ${JSON.stringify(value)}, got: ${JSON.stringify(errors)}`,
    );
  }
});

test("rejects bidi embedding, override and isolate controls in name and description", () => {
  for (const [field, value] of [
    ["name", "\u202eekoaraK noeN"],
    ["name", "Neon \u202aKaraoke\u202c"],
    ["description", "Lyrics \u2066first\u2069 then the chorus"],
    ["description", "Plays the \u2067left\u2069 track"],
  ]) {
    const m = structuredClone(validStyle);
    m[field] = value;
    const errors = checkManifest(m);
    assert.ok(
      errors.some((e) => e.includes(`.${field}:`) && e.includes("no control characters")),
      `expected a control-character error for ${field} ${JSON.stringify(value)}, got: ${JSON.stringify(errors)}`,
    );
  }
  // Right-to-left text itself is fine; only the invisible direction controls are refused.
  const m = structuredClone(validStyle);
  m.name = "Neon \u05e7\u05e8\u05d9\u05d5\u05e7\u05d9 Karaoke";
  assert.deepEqual(checkManifest(m), []);
});

test("permits U+200B word breaks in a visible Thai description", () => {
  const m = structuredClone(validStyle);
  m.description = "\u0e2a\u0e27\u0e31\u0e2a\u0e14\u0e35\u200b\u0e0a\u0e32\u0e27\u0e42\u0e25\u0e01";
  assert.deepEqual(checkManifest(m), []);
});

test("rejects zero-width characters in name and description", () => {
  for (const [field, value] of [
    ["name", "\u200b"],
    ["description", "\u200b"],
    ["description", "Lyrics\u2060first"],
    ["name", "Neon\u2060Karaoke"],
    ["description", "Lyrics \ufefffirst"],
  ]) {
    const m = structuredClone(validStyle);
    m[field] = value;
    const errors = checkManifest(m);
    assert.ok(
      errors.some((e) => e.includes(`.${field}:`) && e.includes("no zero-width characters")),
      `expected a zero-width error for ${field} ${JSON.stringify(value)}, got: ${JSON.stringify(errors)}`,
    );
  }
});

test("rejects a name or description of only lone combining marks", () => {
  // A combining mark with no base character renders as nothing, so a name
  // of only marks passes the non-empty check yet displays blank in the
  // catalogue. Marks on a base letter stay allowed.
  for (const [field, value] of [
    ["name", "\u0301"],
    ["name", "\u0301\u0302"],
    ["description", " \u20d0 "],
  ]) {
    const m = structuredClone(validStyle);
    m[field] = value;
    const errors = checkManifest(m);
    assert.ok(
      errors.some((e) => e.includes(`.${field}:`) && e.includes("must contain visible text")),
      `expected a visible-text error for ${field} ${JSON.stringify(value)}, got: ${JSON.stringify(errors)}`,
    );
  }
  const m = structuredClone(validStyle);
  m.name = "Cafe\u0301 Karaoke";
  assert.deepEqual(checkManifest(m), []);
});

test("rejects invisible mathematical operators in the name, not in prose", () => {
  // U+2061-U+2064 render invisibly, so "Neon\u2061Karaoke" displays as a
  // different catalogue name than the one validated; backrooms/check.mjs
  // already refuses them in room names. A description is prose, where the
  // operators carry mathematical meaning, so they stay allowed there.
  for (const operator of ["\u2061", "\u2062", "\u2063", "\u2064"]) {
    const m = structuredClone(validStyle);
    m.name = `Neon${operator}Karaoke`;
    const errors = checkManifest(m);
    assert.ok(
      errors.some((e) => e.includes(".name:") && e.includes("no invisible mathematical operators")),
      `expected an invisible-operator error for ${JSON.stringify(operator)}, got: ${JSON.stringify(errors)}`,
    );
  }
  const m = structuredClone(validStyle);
  m.description = "Compare f\u2061(x), a\u2062b, x\u2063y and 2\u2064\u00bd.";
  assert.deepEqual(checkManifest(m), []);
});

test("rejects invisible format characters embedded in the name", () => {
  // U+00AD, U+034F and U+180E render as nothing inside visible text, so
  // "Neon\u00adKaraoke" displays as a different catalogue name than the one
  // validated — the same spoof the U+2061-U+2064 rule above refuses. The
  // blank-only cases are already refused by the visible-text rule; these
  // embedded cases passed before.
  for (const invisible of ["\u00ad", "\u034f", "\u180e", "\u206a", "\u206f", "\ufff9", "\ufffb", "\u{e0001}", "\u{e0020}", "\u{e0041}", "\u{e007f}"]) {
    const m = structuredClone(validStyle);
    m.name = `Neon${invisible}Karaoke`;
    const errors = checkManifest(m);
    assert.ok(
      errors.some((e) => e.includes(".name:") && e.includes("no invisible format characters")),
      `expected an invisible-format error for ${JSON.stringify(invisible)}, got: ${JSON.stringify(errors)}`,
    );
  }
  // Joiners inside visible text stay allowed: emoji sequences need U+200D.
  const m = structuredClone(validStyle);
  m.name = "Family \u{1F468}\u200d\u{1F469} Karaoke";
  assert.deepEqual(checkManifest(m), []);
});

test("rejects Egyptian hieroglyph format controls embedded in the name", () => {
    // U+13430-U+1343F render as nothing inside visible text, so
    // "Neon\u{13430}Karaoke" displays as a different catalogue name than the
    // one validated — the same spoof the U+00AD/U+034F/U+180E rule above
    // refuses. Open PR #1769 claims the same for U+FFF9-U+FFFB, U+206A-U+206F
    // and the tag characters, but not for this range.
    for (const invisible of ["\u{13430}", "\u{13435}", "\u{1343F}"]) {
          const m = structuredClone(validStyle);
          m.name = `Neon${invisible}Karaoke`;
          const errors = checkManifest(m);
          assert.ok(
                  errors.some((e) => e.includes(".name:") && e.includes("no invisible format characters")),
                  `expected an invisible-format error for ${JSON.stringify(invisible)}, got: ${JSON.stringify(errors)}`,
                );
    }
});

test("rejects Specials characters embedded in the name", () => {
  // U+FFF0-U+FFF8 are unassigned, U+FFFC/U+FFFD are replacement
  // characters and U+FFFE/U+FFFF are noncharacters: none has a glyph of
  // its own, so names differing only by one display as the same name.
  // U+FFF9-U+FFFB are already refused as invisible format characters.
  for (const special of ["\ufff0", "\ufff8", "\ufffc", "\ufffd", "\ufffe", "\uffff"]) {
    const m = structuredClone(validStyle);
    m.name = `Neon${special}Karaoke`;
    const errors = checkManifest(m);
    assert.ok(
      errors.some((e) => e.includes(".name:") && e.includes("no Specials characters")),
      `expected a Specials error for ${JSON.stringify(special)}, got: ${JSON.stringify(errors)}`,
    );
  }
});

test("rejects blank-rendering-only name and description", () => {
  for (const [field, value] of [
    ["name", "\u200d"],
    ["name", " \u200c "],
    ["name", "\u00ad\u034f"],
    ["name", "\u2800"],
    ["description", "\u200b\u200d"],
    ["description", "\ufe0f"],
        ["name", "\uFFF9"],
        ["name", "\u{13430}"],
        ["description", "\uFFFB"],
        ["description", "\u{1343F}"],
  ]) {
    const m = structuredClone(validStyle);
    m[field] = value;
    const errors = checkManifest(m);
    assert.ok(
      errors.some((e) => e.includes(`.${field}:`) && e.includes("visible text")),
      `expected a visible-text error for ${field} ${JSON.stringify(value)}, got: ${JSON.stringify(errors)}`,
    );
  }
  // Joiners inside visible text stay allowed: emoji sequences need U+200D.
  const m = structuredClone(validStyle);
  m.name = "Family \u{1F468}\u200d\u{1F469}\u200d\u{1F467} Karaoke";
  assert.deepEqual(checkManifest(m), []);
});

test("rejects lone surrogates in name and description", () => {
  for (const [field, value] of [["name", "Neon\ud800Karaoke"], ["description", "Bad \udc00 description"]]) {
    const m = structuredClone(validStyle);
    m[field] = value;
    const errors = checkManifest(m);
    assert.ok(
      errors.some((e) => e.includes(`.${field}:`) && e.includes("no lone surrogates")),
      `expected a lone-surrogate error for ${field}, got: ${JSON.stringify(errors)}`,
    );
  }
  const m = structuredClone(validStyle);
  m.name = "Neon \u{1F600} Karaoke";
  assert.deepEqual(checkManifest(m), []);
});

for (const field of ["text_color", "highlight_color", "outline_color"]) {
  test(`rejects a one-element color array in ${field}`, () => {
    const m = structuredClone(validStyle);
    m.content[field] = ["#FFFFFF"];
    const errors = checkManifest(m);
    assert.ok(
      errors.some((e) => e.includes(`.${field}:`)),
      `expected an error for ${field}, got: ${JSON.stringify(errors)}`,
    );
  });

  test(`rejects a multi-element color array in ${field}`, () => {
    const m = structuredClone(validStyle);
    m.content[field] = ["#FFFFFF", "#000000"];
    assert.ok(checkManifest(m).some((e) => e.includes(`.${field}:`)));
  });
}

// A clip recipe becomes one Creator clip node per clip, and the Creator
// pipeline caps clip nodes at 4 (CREATOR_LIMITS.clips). A recipe with 5 or 6
// clips passes the checker but its definition is rejected at load.
const recipeClip = (length_ms = 10000) => ({ length_ms, aspect: "9:16", framing: "cover" });
const validRecipe = {
  schema_version: "spawn.mod.v1",
  id: "clip-count-fixture",
  version: 1,
  kind: "clip-recipe",
  name: "Clip Count Fixture",
  description: "A fixture for validating clip recipe clip counts.",
  author: "bfs2021",
  license: "MIT",
  content: {
    base: "three-clips",
    clips: [recipeClip(), recipeClip(), recipeClip()],
  },
};
const recipeWithClips = (count) => {
  const m = structuredClone(validRecipe);
  m.content.clips = Array.from({ length: count }, () => recipeClip());
  return m;
};

test("accepts a clip recipe with 1 clip", () => {
  assert.deepEqual(checkManifest(recipeWithClips(1)), []);
});

test("accepts a clip recipe with 4 clips", () => {
  assert.deepEqual(checkManifest(recipeWithClips(4)), []);
});

test("rejects a clip recipe with 5 clips", () => {
  const errors = checkManifest(recipeWithClips(5));
  assert.ok(
    errors.some((e) => e.includes(".content.clips:")),
    `expected a clips error, got: ${JSON.stringify(errors)}`,
  );
});

test("rejects a clip recipe with 6 clips", () => {
  const errors = checkManifest(recipeWithClips(6));
  assert.ok(
    errors.some((e) => e.includes(".content.clips:")),
    `expected a clips error, got: ${JSON.stringify(errors)}`,
  );
});

// A manifest whose JSON value is not an object must produce a validation
// error, not an uncaught TypeError from the CLI's folder/duplicate checks.
test("a non-object manifest is reported as a validation error", () => {
  const dir = mkdtempSync(join(tmpdir(), "mods-check-"));
  try {
    mkdirSync(join(dir, "nullmod"));
    const file = join(dir, "nullmod", "mod.json");
    writeFileSync(file, "null");
    const result = spawnSync(process.execPath, [join(here, "check.mjs"), file], {
      encoding: "utf8",
    });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /must be an object/);
    assert.doesNotMatch(result.stderr, /TypeError/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI accepts a relative mod.json path inside a matching mod folder", () => {
  const result = spawnSync(process.execPath, [join(here, "check.mjs"), "mod.json"], {
    cwd: join(here, "neon-karaoke"),
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /1 mod\(s\) are valid/);
});

test("CLI rejects a subdirectory named preview.png inside a mod folder", () => {
  const dir = mkdtempSync(join(tmpdir(), "mods-check-"));
  try {
    const modDir = join(dir, validStyle.id);
    mkdirSync(modDir);
    writeFileSync(join(modDir, "mod.json"), JSON.stringify(validStyle));
    mkdirSync(join(modDir, "preview.png"));
    const result = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /preview\.png: v1 mods contain only/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// mods/README.md allows "an optional preview image" (singular). A folder with
// both preview.png and preview.webp passes the per-entry allowlist today, so
// the catalogue would have to guess which preview the author meant.
test("CLI rejects a mod folder with both preview.png and preview.webp", () => {
  const dir = mkdtempSync(join(tmpdir(), "mods-check-previews-"));
  try {
    const modDir = join(dir, validStyle.id);
    mkdirSync(modDir);
    writeFileSync(join(modDir, "mod.json"), JSON.stringify(validStyle));
    writeFileSync(join(modDir, "preview.png"), "png");
    writeFileSync(join(modDir, "preview.webp"), "webp");
    const result = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /only one preview image/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI does not report bogus undefined folder or duplicate-id errors when id is missing", () => {
  const dir = mkdtempSync(join(tmpdir(), "mods-check-"));
  try {
    const files = [];
    for (const name of ["first-mod", "second-mod"]) {
      const modDir = join(dir, name);
      mkdirSync(modDir);
      const manifest = structuredClone(validStyle);
      delete manifest.id;
      const file = join(modDir, "mod.json");
      writeFileSync(file, JSON.stringify(manifest));
      files.push(file);
    }
    const result = spawnSync(process.execPath, [join(here, "check.mjs"), ...files], {
      encoding: "utf8",
    });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /missing "id"/);
    assert.doesNotMatch(result.stderr, /"undefined"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI runs when invoked through a symlinked directory path", () => {
  const dir = mkdtempSync(join(tmpdir(), "mods-check-symlink-"));
  try {
    const linkDir = join(dir, "mods-link");
    symlinkSync(here, linkDir);
    const result = spawnSync(process.execPath, [join(linkDir, "check.mjs")], {
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /\d+ mod\(s\) are valid\./);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI default scan rejects broken symlinks and symlinked directories instead of crashing or skipping", () => {
  const dir = mkdtempSync(join(tmpdir(), "mods-check-scan-"));
  try {
    copyFileSync(join(here, "check.mjs"), join(dir, "check.mjs"));
    const outsideDir = mkdtempSync(join(tmpdir(), "mods-check-outside-"));
    try {
      writeFileSync(join(outsideDir, "mod.json"), JSON.stringify({ bad: 1 }));
      const modDir = join(dir, validStyle.id);
      mkdirSync(modDir);
      writeFileSync(join(modDir, "mod.json"), JSON.stringify(validStyle));
      symlinkSync(join(dir, "does-not-exist"), join(dir, "broken-link"));
      symlinkSync(outsideDir, join(dir, "dir-symlink"));
      const result = spawnSync(process.execPath, [join(dir, "check.mjs")], {
        encoding: "utf8",
      });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /broken-link: symlinks are not allowed in mods\//);
      assert.match(result.stderr, /dir-symlink: symlinks are not allowed in mods\//);
      assert.doesNotMatch(result.stderr, /ENOENT/);
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI default scan rejects a manifest placed directly in mods/ instead of skipping it", () => {
  const dir = mkdtempSync(join(tmpdir(), "mods-check-stray-"));
  try {
    copyFileSync(join(here, "check.mjs"), join(dir, "check.mjs"));
    const modDir = join(dir, validStyle.id);
    mkdirSync(modDir);
    writeFileSync(join(modDir, "mod.json"), JSON.stringify(validStyle));
    writeFileSync(join(dir, "my-mod.json"), JSON.stringify(validStyle));
    const result = spawnSync(process.execPath, [join(dir, "check.mjs")], {
      encoding: "utf8",
    });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /my-mod\.json: mod manifests belong in mods\/<id>\/mod\.json/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI default scan rejects a preview image placed directly in mods/ instead of skipping it", () => {
  const dir = mkdtempSync(join(tmpdir(), "mods-check-stray-preview-"));
  try {
    copyFileSync(join(here, "check.mjs"), join(dir, "check.mjs"));
    const modDir = join(dir, validStyle.id);
    mkdirSync(modDir);
    writeFileSync(join(modDir, "mod.json"), JSON.stringify(validStyle));
    // A preview at the mods/ root belongs to no mod folder, so it would
    // silently never publish; the stray-manifest rule already refuses the
    // analogous misplaced mod.json.
    writeFileSync(join(dir, "preview.png"),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const result = spawnSync(process.execPath, [join(dir, "check.mjs")], {
      encoding: "utf8",
    });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /preview\.png: preview images belong in mods\/<id>\//);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("enforces raw max length on name (60) and description (200) including exact boundary", () => {
  const exact = structuredClone(validStyle);
  exact.name = "a".repeat(60);
  exact.description = "b".repeat(200);
  assert.deepEqual(checkManifest(exact), []);

  const padded = structuredClone(validStyle);
  padded.name = " ".repeat(60) + "ok";
  padded.description = " ".repeat(200) + "ok";
  const errors = checkManifest(padded);
  assert.ok(errors.some((e) => e.includes(".name: at most 60 characters")), JSON.stringify(errors));
  assert.ok(errors.some((e) => e.includes(".description: at most 200 characters")), JSON.stringify(errors));
});

test("counts name and description limits in characters, not UTF-16 units", () => {
  // Each of these emoji is one character but two UTF-16 code units.
  const exact = structuredClone(validStyle);
  exact.name = "\u{1F3A4}".repeat(60);
  exact.description = "\u{1F3B5}".repeat(200);
  assert.deepEqual(checkManifest(exact), []);

  const over = structuredClone(validStyle);
  over.name = "\u{1F3A4}".repeat(61);
  over.description = "\u{1F3B5}".repeat(201);
  const errors = checkManifest(over);
  assert.ok(errors.some((e) => e.includes(".name: at most 60 characters")), JSON.stringify(errors));
  assert.ok(errors.some((e) => e.includes(".description: at most 200 characters")), JSON.stringify(errors));
});

test("rejects sparse clip arrays in clip-recipe manifests", () => {
  const sparse = {
    ...validStyle,
    kind: "clip-recipe",
    content: {
      base: "clip-one",
      clips: new Array(2),
    },
  };
  const errors = checkManifest(sparse);
  assert.ok(errors.some((e) => e.includes(".content.clips[0]: must be an object")), JSON.stringify(errors));
  assert.ok(errors.some((e) => e.includes(".content.clips[1]: must be an object")), JSON.stringify(errors));
});

test("rejects github_pat_ and Bearer tokens without false positives on English prose", () => {
  const pat = structuredClone(validStyle);
  pat.description = `Use github_pat_${"a".repeat(22)}_${"b".repeat(30)}`;
  assert.ok(checkManifest(pat).some((e) => e.includes("looks like it contains a secret")));

  const jwtBearer = structuredClone(validStyle);
  jwtBearer.description = "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload1234567890";
  assert.ok(checkManifest(jwtBearer).some((e) => e.includes("looks like it contains a secret")));

  const hexBearer = structuredClone(validStyle);
  hexBearer.description = "Authorization: Bearer 0123456789abcdef";
  assert.ok(checkManifest(hexBearer).some((e) => e.includes("looks like it contains a secret")));

  for (const prose of [
    "Standard-bearer internationalization",
    "Ring-bearer responsibilities captions",
    "A bearer extraordinaire-level karaoke",
  ]) {
    const clean = structuredClone(validStyle);
    clean.description = prose;
    assert.deepEqual(checkManifest(clean), [], `unexpected secret false positive for: ${prose}`);
  }
});

test("rejects Stripe-style and AWS access keys like backrooms/check.mjs", () => {
  for (const secret of [
    `sk_live_${"a".repeat(24)}`,
    `rk_test_${"b".repeat(24)}`,
    `${"AKIA"}${"ABCDEFGH23456789"}`,
    `${"ASIA"}${"ABCDEFGH23456789"}`,
  ]) {
    const manifest = structuredClone(validStyle);
    manifest.description = `Use ${secret}`;
    assert.ok(checkManifest(manifest).includes("mod.json.description: looks like it contains a secret"), secret);
  }
  for (const prose of ["Desk_live captions for AKIAN tours", "sk_test of patience"]) {
    const manifest = structuredClone(validStyle);
    manifest.description = prose;
    assert.deepEqual(checkManifest(manifest), [], prose);
  }
});

test("CLI explicit-file mode rejects symlinked mod.json and non-mod.json filenames", () => {
  const dir = mkdtempSync(join(tmpdir(), "mods-check-explicit-"));
  try {
    const outside = join(dir, "outside.json");
    writeFileSync(outside, JSON.stringify(validStyle));

    const modDir = join(dir, validStyle.id);
    mkdirSync(modDir);
    const linkFile = join(modDir, "mod.json");
    symlinkSync(outside, linkFile);

    const linkRes = spawnSync(process.execPath, [join(here, "check.mjs"), linkFile], {
      encoding: "utf8",
    });
    assert.equal(linkRes.status, 1, linkRes.stdout);
    assert.match(linkRes.stderr, /symlinks are not allowed/);

    const otherDir = join(dir, "other-dir");
    mkdirSync(otherDir);
    const wrongName = join(otherDir, "manifest.json");
    writeFileSync(wrongName, JSON.stringify({ ...validStyle, id: "other-dir" }));
    const nameRes = spawnSync(process.execPath, [join(here, "check.mjs"), wrongName], {
      encoding: "utf8",
    });
    assert.equal(nameRes.status, 1, nameRes.stdout);
    assert.match(nameRes.stderr, /must be named "mod\.json"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI rejects a mod.json with invalid UTF-8 bytes instead of reading them as U+FFFD", () => {
  const dir = mkdtempSync(join(tmpdir(), "mods-check-utf8-"));
  try {
    const modDir = join(dir, validStyle.id);
    mkdirSync(modDir);
    const [before, after] = JSON.stringify({ ...validStyle, name: "Caption MARKER" }).split("MARKER");
    const file = join(modDir, "mod.json");
    writeFileSync(file, Buffer.concat([Buffer.from(before), Buffer.from([0xff, 0xfe]), Buffer.from(after)]));
    const bad = spawnSync(process.execPath, [join(here, "check.mjs"), file], { encoding: "utf8" });
    assert.equal(bad.status, 1, bad.stdout);
    assert.match(bad.stderr, /mod\.json: not valid JSON/);

    writeFileSync(file, JSON.stringify({ ...validStyle, name: "Caption été \u{1F3A4}" }));
    const good = spawnSync(process.execPath, [join(here, "check.mjs"), file], { encoding: "utf8" });
    assert.equal(good.status, 0, good.stderr);
    assert.match(good.stdout, /1 mod\(s\) are valid/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI rejects a preview image whose bytes are not the named format", () => {
  const dir = mkdtempSync(join(tmpdir(), "mods-check-preview-bytes-"));
  try {
    const modDir = join(dir, validStyle.id);
    mkdirSync(modDir);
    writeFileSync(join(modDir, "mod.json"), JSON.stringify(validStyle));
    writeFileSync(join(modDir, "preview.png"), "");
    const empty = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(empty.status, 1, empty.stdout);
    assert.match(empty.stderr, /preview\.png: preview image must be a PNG file/);

    rmSync(join(modDir, "preview.png"));
    writeFileSync(join(modDir, "preview.webp"), "not a webp");
    const text = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(text.status, 1, text.stdout);
    assert.match(text.stderr, /preview\.webp: preview image must be a WebP file/);

    rmSync(join(modDir, "preview.webp"));
    // The magic bytes alone are a truncated image, not a preview: a file
    // holding only the PNG signature (or only the RIFF/WEBP header) has no
    // image data a decoder could render.
    writeFileSync(join(modDir, "preview.png"),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const truncatedPng = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(truncatedPng.status, 1, truncatedPng.stdout);
    assert.match(truncatedPng.stderr, /preview\.png: preview image must be a PNG file/);

    rmSync(join(modDir, "preview.png"));
    writeFileSync(join(modDir, "preview.webp"),
      Buffer.from([0x52, 0x49, 0x46, 0x46, 4, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]));
    const truncatedWebp = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(truncatedWebp.status, 1, truncatedWebp.stdout);
    assert.match(truncatedWebp.stderr, /preview\.webp: preview image must be a WebP file/);
    // A WebP header naming a VP8 chunk but carrying no chunk-size field
    // (RIFF + size + WEBP + "VP8 ") is not a preview either.
    writeFileSync(
      join(modDir, "preview.webp"),
      Buffer.from([
        0x52, 0x49, 0x46, 0x46, 8, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56,
        0x50, 0x38, 0x20,
      ]),
    );
    const headerOnlyWebp = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(headerOnlyWebp.status, 1, headerOnlyWebp.stdout);
    assert.match(headerOnlyWebp.stderr, /preview\.webp: preview image must be a WebP file/);
    rmSync(join(modDir, "preview.webp"));
    const profilePng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"); const profileChunk = (type, data) => { const chunk = Buffer.alloc(12 + data.length); chunk.writeUInt32BE(data.length, 0); chunk.write(type, 4, "ascii"); data.copy(chunk, 8); return chunk; }; const iccpData = (name, method, profile) => Buffer.concat([Buffer.from(name, "latin1"), Buffer.from([0, method]), profile]); const iccp = profileChunk("iCCP", iccpData("profile", 0, Buffer.from([0x78, 0x9c, 0x63, 0x60, 0x60, 0x60, 0x62, 0x60]))); const sbit = profileChunk("sBIT", Buffer.from([8, 8, 8, 8])); const withChunks = (...chunks) => Buffer.concat([profilePng.subarray(0, 33), ...chunks, profilePng.subarray(33)]); const profileAfterIdat = (chunk) => Buffer.concat([profilePng.subarray(0, profilePng.length - 12), chunk, profilePng.subarray(profilePng.length - 12)]); for (const [label, png, status] of [["iCCP and sBIT before IDAT", withChunks(iccp, sbit), 0], ["duplicate iCCP", withChunks(iccp, iccp), 1], ["iCCP after IDAT", profileAfterIdat(iccp), 1], ["iCCP empty name", withChunks(profileChunk("iCCP", iccpData("", 0, Buffer.from([1])))), 1], ["iCCP method 1", withChunks(profileChunk("iCCP", iccpData("profile", 1, Buffer.from([1])))), 1], ["iCCP no profile", withChunks(profileChunk("iCCP", iccpData("profile", 0, Buffer.alloc(0)))), 1], ["duplicate sBIT", withChunks(sbit, sbit), 1], ["sBIT after IDAT", profileAfterIdat(sbit), 1], ["sBIT wrong length", withChunks(profileChunk("sBIT", Buffer.from([8, 8]))), 1], ["sBIT zero", withChunks(profileChunk("sBIT", Buffer.from([8, 8, 8, 0]))), 1], ["sBIT over bit depth", withChunks(profileChunk("sBIT", Buffer.from([9, 8, 8, 8]))), 1], ["over-long iCCP after IDAT", Buffer.concat([profilePng.subarray(0, profilePng.length - 12), Buffer.from([0, 0, 0, 100]), Buffer.from("iCCP", "ascii"), Buffer.alloc(4), profilePng.subarray(profilePng.length - 12)]), 1]]) { writeFileSync(join(modDir, "preview.png"), png); const result = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], { encoding: "utf8" }); assert.equal(result.status, status, label + ": " + result.stderr); rmSync(join(modDir, "preview.png")); } // PNG signature + IHDR + IEND, with no IDAT chunk, carries no image data.
    const validPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    // Mutating an IHDR field below must recompute the chunk CRC (bytes
    // 29-32, over the type and data at bytes 12-28): a real preview
    // carrying those fields stores the matching CRC, and the checker
    // refuses a stored CRC that disagrees with its type+data, so
    // without the fix-up a case would be refused for its stale CRC
    // instead of the field or palette rule it means to exercise.
    const pngCrcTable = Uint32Array.from({ length: 256 }, (_, initial) => {
      let value = initial;
      for (let bit = 0; bit < 8; bit++)
        value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
      return value >>> 0;
    });
    const fixIhdrCrc = (png) => {
      let crc = 0xffffffff;
      for (let at = 12; at < 29; at++) crc = pngCrcTable[(crc ^ png[at]) & 0xff] ^ (crc >>> 8);
      png.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 29);
      return png;
    };
    writeFileSync(
      join(modDir, "preview.png"),
      Buffer.concat([validPng.subarray(0, 33), validPng.subarray(validPng.length - 12)]),
    );
    const pngWithoutIdat = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(pngWithoutIdat.status, 1, pngWithoutIdat.stdout);
    assert.match(pngWithoutIdat.stderr, /preview\.png: preview image must be a PNG file/);
    rmSync(join(modDir, "preview.png"));
    // An IEND before the IDAT ends the datastream there: the IDAT after it
    // is outside the PNG, so the preview carries no image data a decoder
    // can render, even though a second IEND closes the file.
    writeFileSync(
      join(modDir, "preview.png"),
      Buffer.concat([
        validPng.subarray(0, 33),
        validPng.subarray(validPng.length - 12),
        validPng.subarray(33),
      ]),
    );
    const pngIdatAfterIend = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(pngIdatAfterIend.status, 1, pngIdatAfterIend.stdout);
    assert.match(pngIdatAfterIend.stderr, /preview\.png: preview image must be a PNG file/);
    rmSync(join(modDir, "preview.png"));

        // An IDAT header whose declared data/CRC run past the closing IEND is
    // a truncated preview, even though the IEND tail is present.
    writeFileSync(
      join(modDir, "preview.png"),
      Buffer.concat([
        validPng.subarray(0, validPng.length - 20),
        validPng.subarray(validPng.length - 12),
      ]),
    );
    const truncatedIdat = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(truncatedIdat.status, 1, truncatedIdat.stdout);
    assert.match(truncatedIdat.stderr, /preview\.png: preview image must be a PNG file/);
    rmSync(join(modDir, "preview.png"));
    // A zero-length IDAT chunk carries no image data either.
    const emptyIdat = Buffer.from([
      0, 0, 0, 0, 0x49, 0x44, 0x41, 0x54, 0x35, 0xaf, 0x06, 0x1e,
    ]);
    writeFileSync(
      join(modDir, "preview.png"),
      Buffer.concat([
        validPng.subarray(0, 33),
        emptyIdat,
        validPng.subarray(validPng.length - 12),
      ]),
    );
    const zeroLengthIdat = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(zeroLengthIdat.status, 1, zeroLengthIdat.stdout);
    assert.match(zeroLengthIdat.stderr, /preview[.]png: preview image must be a PNG file/);
    rmSync(join(modDir, "preview.png"));
    // An empty IDAT before a real one is still a preview.
    writeFileSync(
      join(modDir, "preview.png"),
      Buffer.concat([validPng.subarray(0, 33), emptyIdat, validPng.subarray(33)]),
    );
    const emptyThenRealIdat = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(emptyThenRealIdat.status, 0, emptyThenRealIdat.stderr);
    rmSync(join(modDir, "preview.png"));
    const textChunk = Buffer.from([
      0, 0, 0, 3, 0x74, 0x45, 0x58, 0x74, 0x6b, 0, 0x76, 0xcb, 0x04, 0xf3, 0x90,
    ]);
    writeFileSync(
      join(modDir, "preview.png"),
      Buffer.concat([
        validPng.subarray(0, validPng.length - 12),
        textChunk,
        validPng.subarray(validPng.length - 12),
      ]),
    );
    const textAfterIdat = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(textAfterIdat.status, 0, textAfterIdat.stderr);
    rmSync(join(modDir, "preview.png"));
    writeFileSync(
      join(modDir, "preview.png"),
      Buffer.concat([
        validPng.subarray(0, validPng.length - 12),
        textChunk,
        emptyIdat,
        validPng.subarray(validPng.length - 12),
      ]),
    );
    const splitIdat = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(splitIdat.status, 1, splitIdat.stdout);
    assert.match(splitIdat.stderr, /preview[.]png: preview image must be a PNG file/);
    rmSync(join(modDir, "preview.png"));
    // An unknown critical chunk (uppercase first letter, "ABCD") between
    // IHDR and IDAT is a chunk a PNG decoder must refuse if it does not
    // understand it, so the preview is not a renderable PNG even though
    // IHDR, IDAT and IEND are all present and well formed.
    const unknownCritical = Buffer.from([
      0, 0, 0, 0, 0x41, 0x42, 0x43, 0x44, 0xdb, 0x17, 0x20, 0xa5,
    ]);
    writeFileSync(
      join(modDir, "preview.png"),
      Buffer.concat([validPng.subarray(0, 33), unknownCritical, validPng.subarray(33)]),
    );
    const pngUnknownCritical = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(pngUnknownCritical.status, 1, pngUnknownCritical.stdout);
    assert.match(pngUnknownCritical.stderr, /preview[.]png: preview image must be a PNG file/);
    rmSync(join(modDir, "preview.png"));
    // An unknown ancillary chunk (lowercase first letter, "abCD") may be
    // skipped safely, so the same preview stays valid.
    const unknownAncillary = Buffer.from([
      0, 0, 0, 0, 0x61, 0x62, 0x43, 0x44, 0x43, 0x68, 0xc9, 0x7b,
    ]);
    writeFileSync(
      join(modDir, "preview.png"),
      Buffer.concat([validPng.subarray(0, 33), unknownAncillary, validPng.subarray(33)]),
    );
    const pngUnknownAncillary = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(pngUnknownAncillary.status, 0, pngUnknownAncillary.stderr);
    rmSync(join(modDir, "preview.png"));
    // A VP8X canvas header with no VP8/VP8L image chunk after it
    // carries no image data.
    const vp8xOnly = Buffer.from([
      0x52, 0x49, 0x46, 0x46, 22, 0, 0, 0, 0x57, 0x45, 0x42, 0x50,
      0x56, 0x50, 0x38, 0x58, 10, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    ]);
    writeFileSync(join(modDir, "preview.webp"), vp8xOnly);
    const vp8xOnlyWebp = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(vp8xOnlyWebp.status, 1, vp8xOnlyWebp.stdout);
    assert.match(vp8xOnlyWebp.stderr, /preview[.]webp: preview image must be a WebP file/);
    rmSync(join(modDir, "preview.webp"));
    // A VP8X chunk naming a payload length other than the fixed 10 bytes
    // is not a VP8X header, even with a VP8L image chunk after it.
    writeFileSync(
      join(modDir, "preview.webp"),
      Buffer.from([
        0x52, 0x49, 0x46, 0x46, 30, 0, 0, 0, 0x57, 0x45, 0x42, 0x50,
        0x56, 0x50, 0x38, 0x58, 4, 0, 0, 0, 0, 0, 0, 0,
        0x56, 0x50, 0x38, 0x4c, 5, 0, 0, 0, 0x2f, 0, 0, 0, 0, 0,
      ]),
    );
    const shortVp8x = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(shortVp8x.status, 1, shortVp8x.stdout);
    assert.match(shortVp8x.stderr, /preview[.]webp: preview image must be a WebP file/);
    rmSync(join(modDir, "preview.webp"));
    // The same VP8X header followed by a VP8L image chunk is a preview.
    // The VP8L payload carries its full 5-byte header (1x1, version 0).
    writeFileSync(
      join(modDir, "preview.webp"),
      Buffer.concat([
        Buffer.from([0x52, 0x49, 0x46, 0x46, 36, 0, 0, 0]),
        vp8xOnly.subarray(8),
        Buffer.from([0x56, 0x50, 0x38, 0x4c, 5, 0, 0, 0, 0x2f, 0, 0, 0, 0, 0]),
      ]),
    );
    const vp8xWithImage = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(vp8xWithImage.status, 0, vp8xWithImage.stderr);
    rmSync(join(modDir, "preview.webp"));
    // The VP8X payload is exactly 10 bytes in the WebP spec (flags,
    // reserved, canvas width-1 and height-1). A 4-byte VP8X carries no
    // canvas size and a 16-byte one is not a header a decoder accepts,
    // even with a valid VP8L image chunk after either.
    for (const vp8xLength of [4, 16]) {
      const body = Buffer.concat([
        Buffer.from("WEBPVP8X"),
        Buffer.from([vp8xLength, 0, 0, 0]),
        Buffer.alloc(vp8xLength),
        Buffer.from([0x56, 0x50, 0x38, 0x4c, 1, 0, 0, 0, 0x2f, 0]),
      ]);
      const riff = Buffer.alloc(8);
      riff.write("RIFF");
      riff.writeUInt32LE(body.length, 4);
      writeFileSync(join(modDir, "preview.webp"), Buffer.concat([riff, body]));
      const badVp8xLength = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
        encoding: "utf8",
      });
      assert.equal(badVp8xLength.status, 1, `VP8X length ${vp8xLength}: ${badVp8xLength.stdout}`);
      assert.match(badVp8xLength.stderr, /preview[.]webp: preview image must be a WebP file/);
      rmSync(join(modDir, "preview.webp"));
    }
    // An animated WebP keeps its frame data inside ANMF, not at the top
    // level: VP8X (animation flag set) + ANIM + one ANMF frame whose
    // VP8L subchunk follows the 16-byte frame header. That is a preview.
    const animatedWebp = Buffer.from([
      0x52, 0x49, 0x46, 0x46, 74, 0, 0, 0, 0x57, 0x45, 0x42, 0x50,
      // VP8X: animation flag, 1x1 canvas.
      0x56, 0x50, 0x38, 0x58, 10, 0, 0, 0, 0x02, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      // ANIM: background colour + loop count.
      0x41, 0x4e, 0x49, 0x4d, 6, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      // ANMF: frame header (1x1, 100 ms) + VP8L subchunk (5-byte header).
      0x41, 0x4e, 0x4d, 0x46, 30, 0, 0, 0,
      0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 100, 0, 0, 0,
      0x56, 0x50, 0x38, 0x4c, 5, 0, 0, 0, 0x2f, 0, 0, 0, 0, 0,
    ]);
    writeFileSync(join(modDir, "preview.webp"), animatedWebp);
    const animated = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(animated.status, 0, animated.stderr);
    rmSync(join(modDir, "preview.webp"));
    // Every lossy frame in an animation gets the VP8 frame-tag check,
    // not just the first accepted image: in a mixed-codec animation
    // (VP8L, then two VP8 frames) a bad tag in either VP8 frame is
    // refused, and the same holds for the last frame of an all-lossy
    // animation. The valid animations are previews.
    const riffChunk = (type, payload) => {
      const head = Buffer.alloc(8);
      head.write(type);
      head.writeUInt32LE(payload.length, 4);
      return Buffer.concat([head, payload, Buffer.alloc(payload.length % 2)]);
    };
    const vp8Frame = (tag) =>
      riffChunk("ANMF", Buffer.concat([
        Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 100, 0, 0, 0]),
        riffChunk("VP8 ", Buffer.from(tag)),
      ]));
    const vp8lFrame = riffChunk("ANMF", Buffer.concat([
      Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 100, 0, 0, 0]),
      riffChunk("VP8L", Buffer.from([0x2f, 0, 0, 0, 0])),
    ]));
    const goodVp8 = [0x10, 0, 0, 0x9d, 0x01, 0x2a, 1, 0, 1, 0];
    const animation = (frames) => {
      const body = Buffer.concat([
        Buffer.from("WEBP"),
        riffChunk("VP8X", Buffer.from([0x02, 0, 0, 0, 0, 0, 0, 0, 0, 0])),
        riffChunk("ANIM", Buffer.alloc(6)),
        ...frames,
      ]);
      const riff = Buffer.alloc(8);
      riff.write("RIFF");
      riff.writeUInt32LE(body.length, 4);
      return Buffer.concat([riff, body]);
    };
    for (const [label, frames, status] of [
      ["mixed-codec valid", [vp8lFrame, vp8Frame(goodVp8), vp8Frame(goodVp8)], 0],
      ["mixed-codec show_frame clear in second frame",
        [vp8lFrame, vp8Frame([0x00, 0, 0, 0x9d, 0x01, 0x2a, 1, 0, 1, 0]), vp8Frame(goodVp8)], 1],
      ["mixed-codec reserved version in third frame",
        [vp8lFrame, vp8Frame(goodVp8), vp8Frame([0x1e, 0, 0, 0x9d, 0x01, 0x2a, 1, 0, 1, 0])], 1],
      ["all-lossy valid", [vp8Frame(goodVp8), vp8Frame(goodVp8), vp8Frame(goodVp8)], 0],
      ["all-lossy partition past chunk in third frame",
        [vp8Frame(goodVp8), vp8Frame(goodVp8), vp8Frame([0x10, 0xff, 0xff, 0x9d, 0x01, 0x2a, 1, 0, 1, 0])], 1],
    ]) {
      writeFileSync(join(modDir, "preview.webp"), animation(frames));
      const result = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
        encoding: "utf8",
      });
      assert.equal(result.status, status, `${label}: ${result.stdout} ${result.stderr}`);
      if (status === 1)
        assert.match(result.stderr, /preview[.]webp: preview image must be a WebP file/);
    }
    rmSync(join(modDir, "preview.webp"));
    // An ANMF frame with no image subchunk after its header is not a
    // preview, even with ANIM present.
    writeFileSync(
      join(modDir, "preview.webp"),
      Buffer.from([
        0x52, 0x49, 0x46, 0x46, 60, 0, 0, 0, 0x57, 0x45, 0x42, 0x50,
        0x56, 0x50, 0x38, 0x58, 10, 0, 0, 0, 0x02, 0, 0, 0, 0, 0, 0, 0, 0,
        0x41, 0x4e, 0x49, 0x4d, 6, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0x41, 0x4e, 0x4d, 0x46, 16, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 100, 0, 0, 0,
      ]),
    );
    const framelessAnimated = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(framelessAnimated.status, 1, framelessAnimated.stdout);
    assert.match(framelessAnimated.stderr, /preview[.]webp: preview image must be a WebP file/);
    rmSync(join(modDir, "preview.webp"));
    // Frame data inside ANMF only counts as image data for an animated
    // WebP: RFC 9649 requires the VP8X Animation flag and an ANIM chunk
    // (background colour + loop count, 6 bytes) before the frames. With
    // the flag clear a decoder ignores ANIM/ANMF and the still image has
    // no image data at all; with the flag set but ANIM missing or the
    // wrong size, the animation has no global parameters to render with.
    const flagClearAnimated = Buffer.from(animatedWebp);
    flagClearAnimated[20] = 0;
    const animMissing = Buffer.concat([
      Buffer.from([0x52, 0x49, 0x46, 0x46, 56, 0, 0, 0]),
      animatedWebp.subarray(8, 30),
      animatedWebp.subarray(44),
    ]);
    const animShort = Buffer.concat([
      Buffer.from([0x52, 0x49, 0x46, 0x46, 68, 0, 0, 0]),
      animatedWebp.subarray(8, 30),
      Buffer.from([0x41, 0x4e, 0x49, 0x4d, 4, 0, 0, 0, 0, 0, 0, 0]),
      animatedWebp.subarray(44),
    ]);
    for (const [label, bytes] of [
      ["animation flag clear", flagClearAnimated],
      ["ANIM missing", animMissing],
      ["ANIM not 6 bytes", animShort],
    ]) {
      writeFileSync(join(modDir, "preview.webp"), bytes);
      const result = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
        encoding: "utf8",
      });
      assert.equal(result.status, 1, `${label}: ${result.stdout}`);
      assert.match(result.stderr, /preview[.]webp: preview image must be a WebP file/);
    }
    rmSync(join(modDir, "preview.webp"));
    // The IHDR fields after the dimensions are defined values, not free
    // bytes: color type 1 does not exist, bit depth 4 is not allowed for
    // truecolor with alpha (type 6), compression/filter methods other
    // than 0 are undefined, and interlace is 0 or 1; width and height are
    // likewise bounded below 2^31, so setting either dimension's top byte
    // to 0x80 is invalid too. Each mutation keeps
    // the signature, IDAT and IEND, yet no decoder can render the file.
    for (const [offset, value] of [[25, 1], [25, 3], [24, 4], [26, 1], [27, 1], [28, 2], [16, 0x80], [20, 0x80]]) {
      const badIhdr = Buffer.from(validPng);
      badIhdr[offset] = value;
      fixIhdrCrc(badIhdr);
      writeFileSync(join(modDir, "preview.png"), badIhdr);
      const badIhdrResult = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
        encoding: "utf8",
      });
      assert.equal(badIhdrResult.status, 1, `IHDR byte ${offset}=${value}: ${badIhdrResult.stdout}`);
      assert.match(badIhdrResult.stderr, /preview[.]png: preview image must be a PNG file/);
    }
    rmSync(join(modDir, "preview.png"));
    // The same indexed-color header with a PLTE palette before IDAT is a
    // renderable preview and must still pass.
    const palettePng = Buffer.from(validPng);
    palettePng[25] = 3;
    fixIhdrCrc(palettePng);
    writeFileSync(
      join(modDir, "preview.png"),
      Buffer.concat([
        palettePng.subarray(0, 33),
        Buffer.from([0, 0, 0, 3, 0x50, 0x4c, 0x54, 0x45, 0, 0, 0, 0xa7, 0x7a, 0x3d, 0xda]),
        palettePng.subarray(33),
      ]),
    );
    const paletteResult = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(paletteResult.status, 0, paletteResult.stderr);
    rmSync(join(modDir, "preview.png"));
    // A PLTE chunk must also agree with the IHDR: PNG allows at most
    // one PLTE, forbids it for grayscale types 0 and 4, requires a
    // length that is a multiple of 3 (1-256 entries), and caps an
    // indexed (type 3) palette at 2^bitDepth entries. Each bad case
    // keeps a valid signature, IDAT and IEND, so only the palette
    // contradiction can refuse it.
    // PLTE is a critical chunk, so its stored CRC must match type+data
    // for a case to exercise the palette rule it names.
    const plteChunk = (entries) => {
      const chunk = Buffer.concat([
        Buffer.from([0, 0, 0, entries * 3, 0x50, 0x4c, 0x54, 0x45]),
        Buffer.alloc(entries * 3),
        Buffer.from([0, 0, 0, 0]),
      ]);
      let crc = 0xffffffff;
      for (let at = 4; at < 8 + entries * 3; at++)
        crc = pngCrcTable[(crc ^ chunk[at]) & 0xff] ^ (crc >>> 8);
      chunk.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 8 + entries * 3);
      return chunk;
    };
    const pltePng = ({ bitDepth = 8, colorType = 6, chunks = [plteChunk(1)] }) => {
      const png = Buffer.concat([
        validPng.subarray(0, 33),
        ...chunks,
        validPng.subarray(33),
      ]);
      png[24] = bitDepth;
      png[25] = colorType;
      return fixIhdrCrc(png);
    };
    for (const [name, png] of [
      ["PLTE on grayscale type 0", pltePng({ colorType: 0 })],
      ["PLTE on grayscale+alpha type 4", pltePng({ colorType: 4 })],
      [
        "3-entry PLTE at indexed bit depth 1",
        pltePng({ bitDepth: 1, colorType: 3, chunks: [plteChunk(3)] }),
      ],
      [
        "two PLTE chunks",
        pltePng({ colorType: 3, chunks: [plteChunk(1), plteChunk(1)] }),
      ],
      [
        "4-byte PLTE length",
        pltePng({
          chunks: [
            Buffer.concat([
              Buffer.from([0, 0, 0, 4, 0x50, 0x4c, 0x54, 0x45]),
              Buffer.alloc(4),
              Buffer.from([0, 0, 0, 0]),
            ]),
          ],
        }),
      ],
    ]) {
      writeFileSync(join(modDir, "preview.png"), png);
      const result = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
        encoding: "utf8",
      });
      assert.equal(result.status, 1, `${name}: ${result.stdout}${result.stderr}`);
      assert.match(result.stderr, /preview[.]png: preview image must be a PNG file/);
    }
    for (const [name, png] of [
      [
        "2-entry PLTE at indexed bit depth 1",
        pltePng({ bitDepth: 1, colorType: 3, chunks: [plteChunk(2)] }),
      ],
      ["suggested PLTE for truecolor type 2", pltePng({ colorType: 2 })],
    ]) {
      writeFileSync(join(modDir, "preview.png"), png);
      const result = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
        encoding: "utf8",
      });
      assert.equal(result.status, 0, `${name}: ${result.stderr}`);
    }
    rmSync(join(modDir, "preview.png"));
  // A tRNS chunk must agree with the IHDR too: PNG allows at most
  // one, forbids it for alpha types 4 and 6, fixes its length by
  // color type (2 bytes for grayscale, 6 for truecolor, at most one
  // alpha per palette entry for indexed), and places it after PLTE
  // and before IDAT. Each bad case keeps a valid signature, IDAT and
  // IEND, so only the transparency contradiction can refuse it.
  const trnsChunk = (length) =>
    Buffer.concat([
      Buffer.from([0, 0, 0, length, 0x74, 0x52, 0x4e, 0x53]),
      Buffer.alloc(length),
      Buffer.from([0, 0, 0, 0]),
    ]);
  const trnsAfterIdatPng = Buffer.concat([
    validPng.subarray(0, validPng.length - 12),
    trnsChunk(2),
    validPng.subarray(validPng.length - 12),
  ]);
  trnsAfterIdatPng[25] = 0;
  fixIhdrCrc(trnsAfterIdatPng);
  for (const [name, png] of [
    ["tRNS on truecolor+alpha type 6", pltePng({ colorType: 6, chunks: [trnsChunk(6)] })],
    ["tRNS on grayscale+alpha type 4", pltePng({ colorType: 4, chunks: [trnsChunk(2)] })],
    [
      "tRNS longer than the indexed palette",
      pltePng({ colorType: 3, chunks: [plteChunk(1), trnsChunk(2)] }),
    ],
    [
      "tRNS before PLTE on indexed type 3",
      pltePng({ colorType: 3, chunks: [trnsChunk(1), plteChunk(1)] }),
    ],
    ["1-byte tRNS on grayscale type 0", pltePng({ colorType: 0, chunks: [trnsChunk(1)] })],
    ["2-byte tRNS on truecolor type 2", pltePng({ colorType: 2, chunks: [trnsChunk(2)] })],
    [
      "two tRNS chunks",
      pltePng({ colorType: 0, chunks: [trnsChunk(2), trnsChunk(2)] }),
    ],
    ["tRNS after IDAT", trnsAfterIdatPng],
  ]) {
    writeFileSync(join(modDir, "preview.png"), png);
    const result = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(result.status, 1, `${name}: ${result.stdout}${result.stderr}`);
    assert.match(result.stderr, /preview[.]png: preview image must be a PNG file/);
  }
  for (const [name, png] of [
    [
      "tRNS within the indexed palette",
      pltePng({ colorType: 3, chunks: [plteChunk(1), trnsChunk(1)] }),
    ],
    ["2-byte tRNS on grayscale type 0", pltePng({ colorType: 0, chunks: [trnsChunk(2)] })],
    ["6-byte tRNS on truecolor type 2", pltePng({ colorType: 2, chunks: [trnsChunk(6)] })],
    [
      "tRNS after a suggested PLTE for truecolor type 2",
      pltePng({ colorType: 2, chunks: [plteChunk(1), trnsChunk(6)] }),
    ],
  ]) {
    writeFileSync(join(modDir, "preview.png"), png);
    const result = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(result.status, 0, `${name}: ${result.stderr}`);
  }
  rmSync(join(modDir, "preview.png"));
  // bKGD and hIST must agree with the palette and colour type: each
    // appears at most once, after PLTE and before IDAT; a bKGD names a
    // palette index for indexed colour, a 2-byte grey value for types
    // 0/4 and a 6-byte RGB value otherwise; an hIST holds one 2-byte
    // frequency per palette entry and needs a PLTE to describe.
    const pngChunk = (type, data) =>
      Buffer.concat([Buffer.from([0, 0, 0, data.length]), Buffer.from(type), Buffer.from(data), Buffer.from([0, 0, 0, 0])]);
    const afterIdat = (chunk) =>
      Buffer.concat([validPng.subarray(0, validPng.length - 12), chunk, validPng.subarray(validPng.length - 12)]);
    // PLTE must precede the first IDAT for every color type that
    // carries one, suggested palettes included: the case in the list
    // below is truecolor+alpha (type 6, the validPng default), so pin
    // the truecolor (type 2) suggested-palette placement too, with the
    // IHDR CRC recomputed so only the palette position can refuse it.
    const plteAfterIdatTruecolor = afterIdat(plteChunk(1));
    plteAfterIdatTruecolor[25] = 2;
    fixIhdrCrc(plteAfterIdatTruecolor);
    for (const [name, png] of [
      ["two bKGD chunks", pltePng({ chunks: [pngChunk("bKGD", Buffer.alloc(6)), pngChunk("bKGD", Buffer.alloc(6))] })],
      ["2-byte bKGD on truecolor+alpha", pltePng({ chunks: [pngChunk("bKGD", Buffer.alloc(2))] })],
      ["6-byte bKGD on grayscale", pltePng({ colorType: 0, chunks: [pngChunk("bKGD", Buffer.alloc(6))] })],
      ["bKGD index past the palette", pltePng({ colorType: 3, chunks: [plteChunk(1), pngChunk("bKGD", Buffer.from([1]))] })],
      ["bKGD before PLTE", pltePng({ colorType: 3, chunks: [pngChunk("bKGD", Buffer.from([0])), plteChunk(1)] })],
      ["bKGD after IDAT", afterIdat(pngChunk("bKGD", Buffer.alloc(6)))],
      ["two hIST chunks", pltePng({ colorType: 3, chunks: [plteChunk(1), pngChunk("hIST", Buffer.alloc(2)), pngChunk("hIST", Buffer.alloc(2))] })],
      ["hIST without PLTE", pltePng({ chunks: [pngChunk("hIST", Buffer.alloc(2))] })],
      ["hIST length not the palette entries", pltePng({ colorType: 3, chunks: [plteChunk(2), pngChunk("hIST", Buffer.alloc(2))] })],
      ["hIST before PLTE", pltePng({ colorType: 3, chunks: [pngChunk("hIST", Buffer.alloc(2)), plteChunk(1)] })],
      ["hIST after IDAT", Buffer.concat([validPng.subarray(0, 33), plteChunk(1), validPng.subarray(33, validPng.length - 12), pngChunk("hIST", Buffer.alloc(2)), validPng.subarray(validPng.length - 12)])],
      ["PLTE after IDAT", afterIdat(plteChunk(1))],
      ["PLTE after IDAT on truecolor type 2", plteAfterIdatTruecolor],
    ]) {
      writeFileSync(join(modDir, "preview.png"), png);
      const result = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], { encoding: "utf8" });
      assert.equal(result.status, 1, name + ": " + result.stdout + result.stderr);
      assert.match(result.stderr, /preview[.]png: preview image must be a PNG file/);
    }
    for (const [name, png] of [
      ["indexed PLTE with bKGD index and hIST", pltePng({ colorType: 3, chunks: [plteChunk(2), pngChunk("bKGD", Buffer.from([1])), pngChunk("hIST", Buffer.alloc(4))] })],
      ["grayscale bKGD", pltePng({ colorType: 0, chunks: [pngChunk("bKGD", Buffer.alloc(2))] })],
      ["suggested PLTE with hIST and bKGD", pltePng({ colorType: 2, chunks: [plteChunk(1), pngChunk("hIST", Buffer.alloc(2)), pngChunk("bKGD", Buffer.alloc(6))] })],
      ["truecolor+alpha bKGD without PLTE", pltePng({ chunks: [pngChunk("bKGD", Buffer.alloc(6))] })],
    ]) {
      writeFileSync(join(modDir, "preview.png"), png);
      const result = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], { encoding: "utf8" });
      assert.equal(result.status, 0, name + ": " + result.stderr);
      rmSync(join(modDir, "preview.png"));
    }
    // PNG allows exactly one IHDR, as the first chunk: a second IHDR
    // before or after IDAT is a file no decoder can render, however
    // valid the first header, IDAT and closing IEND look.
    for (const duplicateIhdrPng of [
      Buffer.concat([validPng.subarray(0, 33), validPng.subarray(8, 33), validPng.subarray(33)]),
      Buffer.concat([validPng.subarray(0, validPng.length - 12), validPng.subarray(8, 33), validPng.subarray(validPng.length - 12)]),
    ]) {
      writeFileSync(join(modDir, "preview.png"), duplicateIhdrPng);
      const duplicateIhdr = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
        encoding: "utf8",
      });
      assert.equal(duplicateIhdr.status, 1, duplicateIhdr.stdout);
      assert.match(duplicateIhdr.stderr, /preview[.]png: preview image must be a PNG file/);
      rmSync(join(modDir, "preview.png"));
    }
    // The IHDR chunk CRC (bytes 29-32, over the type and data) must
    // match: a CRC error in the critical IHDR chunk is one a decoder
    // must refuse, so one flipped CRC byte makes the preview
    // unrenderable however valid its signature, fields, IDAT and
    // closing IEND look.
    for (const crcOffset of [29, 32]) {
      const corruptCrc = Buffer.from(validPng);
      corruptCrc[crcOffset] ^= 0xff;
      writeFileSync(join(modDir, "preview.png"), corruptCrc);
      const corruptCrcResult = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
        encoding: "utf8",
      });
      assert.equal(corruptCrcResult.status, 1, `IHDR CRC byte ${crcOffset}: ${corruptCrcResult.stdout}`);
      assert.match(corruptCrcResult.stderr, /preview[.]png: preview image must be a PNG file/);
    }
    rmSync(join(modDir, "preview.png"));
    // An ancillary chunk's CRC stays unverified, as before: a tEXt
    // chunk storing a wrong CRC does not stop a decoder rendering
    // the image, so the preview still passes.
    writeFileSync(
      join(modDir, "preview.png"),
      Buffer.concat([
        validPng.subarray(0, 33),
        Buffer.from([0, 0, 0, 3, 0x74, 0x45, 0x58, 0x74, 0x61, 0x00, 0x62, 0, 0, 0, 0]),
        validPng.subarray(33),
      ]),
    );
    const ancillaryCrc = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(ancillaryCrc.status, 0, ancillaryCrc.stderr);
    rmSync(join(modDir, "preview.png"));
    // PLTE and IDAT are critical chunks like IHDR: a stored CRC that
    // disagrees with the type+data is one a decoder must refuse, so a
    // flipped IDAT CRC byte (or palette CRC) makes the preview
    // unrenderable however valid the rest of the file looks.
    const idatLength = validPng.readUInt32BE(33);
    const corruptIdatCrc = Buffer.from(validPng);
    corruptIdatCrc[41 + idatLength] ^= 0xff;
    const corruptPlteCrc = Buffer.concat([
      palettePng.subarray(0, 33),
      plteChunk(1),
      palettePng.subarray(33),
    ]);
    corruptPlteCrc[33 + 8 + 3] ^= 0xff;
    for (const [label, png] of [
      ["IDAT CRC", corruptIdatCrc],
      ["PLTE CRC", corruptPlteCrc],
    ]) {
      writeFileSync(join(modDir, "preview.png"), png);
      const result = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
        encoding: "utf8",
      });
      assert.equal(result.status, 1, `${label}: ${result.stdout}${result.stderr}`);
      assert.match(result.stderr, /preview[.]png: preview image must be a PNG file/);
    }
    rmSync(join(modDir, "preview.png"));
    // pHYs and tIME are singletons: pHYs is 9 bytes with a unit byte of
    // 0 or 1 and must precede IDAT; tIME is 7 bytes naming a real time
    // and may sit either side of IDAT. Duplicated or malformed copies
    // are refused however valid the IDAT and IEND look.
    const physChunk = (unit = 1) =>
      pngChunk("pHYs", [0, 0, 0x0e, 0xc2, 0, 0, 0x0e, 0xc2, unit]);
    const timeChunk = (fields = [0x07, 0xe9, 12, 14, 0, 44, 37]) =>
      pngChunk("tIME", fields);
    const pngWithChunks = (...chunks) =>
      Buffer.concat([validPng.subarray(0, 33), ...chunks, validPng.subarray(33)]);
    const pngWithLateChunks = (...chunks) =>
      Buffer.concat([
        validPng.subarray(0, validPng.length - 12),
        ...chunks,
        validPng.subarray(validPng.length - 12),
      ]);
    for (const [name, png] of [
      ["two pHYs chunks", pngWithChunks(physChunk(), physChunk())],
      ["pHYs after IDAT", pngWithLateChunks(physChunk())],
      ["8-byte pHYs", pngWithChunks(pngChunk("pHYs", [0, 0, 0, 1, 0, 0, 0, 1]))],
      ["pHYs unit 2", pngWithChunks(physChunk(2))],
      ["two tIME chunks", pngWithChunks(timeChunk(), timeChunk())],
      ["two late tIME chunks", pngWithLateChunks(timeChunk(), timeChunk())],
      ["6-byte tIME", pngWithChunks(pngChunk("tIME", [0x07, 0xe9, 12, 14, 0, 44]))],
      ...[[2, 0], [2, 13], [3, 0], [3, 32], [4, 24], [5, 60], [6, 61]].map(
        ([index, value]) => {
          const fields = [0x07, 0xe9, 12, 14, 0, 44, 37];
          fields[index] = value;
          return ["tIME field " + index + "=" + value, pngWithChunks(timeChunk(fields))];
        },
      ),
    ]) {
      writeFileSync(join(modDir, "preview.png"), png);
      const result = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
        encoding: "utf8",
      });
      assert.equal(result.status, 1, name + ": " + result.stdout + result.stderr);
      assert.match(result.stderr, /preview[.]png: preview image must be a PNG file/);
    }
    for (const [name, png] of [
      ["pHYs unit 0", pngWithChunks(physChunk(0))],
      ["pHYs unit 1", pngWithChunks(physChunk(1))],
      ["tIME before IDAT", pngWithChunks(timeChunk())],
      ["tIME after IDAT", pngWithLateChunks(timeChunk())],
      ["tIME leap second", pngWithChunks(timeChunk([0x07, 0xe9, 12, 31, 23, 59, 60]))],
      ["pHYs and tIME together", pngWithChunks(physChunk(), timeChunk())],
    ]) {
      writeFileSync(join(modDir, "preview.png"), png);
      const result = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
        encoding: "utf8",
      });
      assert.equal(result.status, 0, name + ": " + result.stderr);
    }
    rmSync(join(modDir, "preview.png"));
    // oFFs and sTER are singletons that must precede IDAT: oFFs is
  // 9 bytes with a unit byte of 0 or 1; sTER is 1 byte, mode 0 or 1.
  const offsChunk = (unit = 1) =>
    pngChunk("oFFs", [0, 0, 0, 1, 0, 0, 0, 2, unit]);
  const sterChunk = (mode = 0) => pngChunk("sTER", [mode]);
  for (const [name, png] of [
    ["two oFFs chunks", pngWithChunks(offsChunk(), offsChunk())],
    ["oFFs after IDAT", pngWithLateChunks(offsChunk())],
    ["8-byte oFFs", pngWithChunks(pngChunk("oFFs", [0, 0, 0, 1, 0, 0, 0, 1]))],
    ["oFFs unit 2", pngWithChunks(offsChunk(2))],
    ["two sTER chunks", pngWithChunks(sterChunk(), sterChunk())],
    ["sTER after IDAT", pngWithLateChunks(sterChunk())],
    ["2-byte sTER", pngWithChunks(pngChunk("sTER", [0, 0]))],
    ["sTER mode 2", pngWithChunks(sterChunk(2))],
  ]) {
    writeFileSync(join(modDir, "preview.png"), png);
    const result = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(result.status, 1, name + ": " + result.stdout + result.stderr);
    assert.match(result.stderr, /preview[.]png: preview image must be a PNG file/);
  }
  for (const [name, png] of [
    ["oFFs unit 0", pngWithChunks(offsChunk(0))],
    ["oFFs unit 1", pngWithChunks(offsChunk(1))],
    ["sTER mode 0", pngWithChunks(sterChunk(0))],
    ["sTER mode 1", pngWithChunks(sterChunk(1))],
    ["oFFs and sTER together", pngWithChunks(offsChunk(), sterChunk())],
  ]) {
    writeFileSync(join(modDir, "preview.png"), png);
    const result = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(result.status, 0, name + ": " + result.stderr);
  }
  rmSync(join(modDir, "preview.png"));
  // The image chunk type alone is not image data: a VP8L chunk whose
    // first byte is not the 0x2f lossless signature, a VP8L payload too
    // short to carry its 5-byte header (signature, image size, alpha
    // hint, version), a VP8L header whose version bits are nonzero, and
    // a VP8 chunk with no keyframe start code, are payloads no decoder
    // can render.
    for (const garbage of [
      Buffer.from([
        0x52, 0x49, 0x46, 0x46, 14, 0, 0, 0, 0x57, 0x45, 0x42, 0x50,
        0x56, 0x50, 0x38, 0x4c, 1, 0, 0, 0, 0x00, 0,
      ]),
      Buffer.from([
        0x52, 0x49, 0x46, 0x46, 16, 0, 0, 0, 0x57, 0x45, 0x42, 0x50,
        0x56, 0x50, 0x38, 0x4c, 4, 0, 0, 0, 0x2f, 0, 0, 0,
      ]),
      Buffer.from([
        0x52, 0x49, 0x46, 0x46, 18, 0, 0, 0, 0x57, 0x45, 0x42, 0x50,
        0x56, 0x50, 0x38, 0x4c, 5, 0, 0, 0, 0x2f, 0, 0, 0, 0x20, 0,
      ]),
      Buffer.from([
        0x52, 0x49, 0x46, 0x46, 22, 0, 0, 0, 0x57, 0x45, 0x42, 0x50,
        0x56, 0x50, 0x38, 0x20, 10, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      ]),
      // A VP8 frame tag (RFC 6386 section 9.1) whose show_frame bit is
      // clear, whose version is reserved (4-7), or whose first-partition
      // size runs past the chunk: libwebp refuses all three, and the
      // social media validator already requires the same fields.
      Buffer.from([
        0x52, 0x49, 0x46, 0x46, 22, 0, 0, 0, 0x57, 0x45, 0x42, 0x50,
        0x56, 0x50, 0x38, 0x20, 10, 0, 0, 0,
        0x00, 0, 0, 0x9d, 0x01, 0x2a, 1, 0, 1, 0,
      ]),
      Buffer.from([
        0x52, 0x49, 0x46, 0x46, 22, 0, 0, 0, 0x57, 0x45, 0x42, 0x50,
        0x56, 0x50, 0x38, 0x20, 10, 0, 0, 0,
        0x1e, 0, 0, 0x9d, 0x01, 0x2a, 1, 0, 1, 0,
      ]),
      Buffer.from([
        0x52, 0x49, 0x46, 0x46, 22, 0, 0, 0, 0x57, 0x45, 0x42, 0x50,
        0x56, 0x50, 0x38, 0x20, 10, 0, 0, 0,
        0x10, 0xff, 0xff, 0x9d, 0x01, 0x2a, 1, 0, 1, 0,
      ]),
    ]) {
      writeFileSync(join(modDir, "preview.webp"), garbage);
      const rejected = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
        encoding: "utf8",
      });
      assert.equal(rejected.status, 1, rejected.stdout);
      assert.match(rejected.stderr, /preview[.]webp: preview image must be a WebP file/);
      rmSync(join(modDir, "preview.webp"));
    }
    // A VP8 chunk carrying a keyframe header (start code, 1x1) is a preview.
    writeFileSync(
      join(modDir, "preview.webp"),
      Buffer.from([
        0x52, 0x49, 0x46, 0x46, 22, 0, 0, 0, 0x57, 0x45, 0x42, 0x50,
        0x56, 0x50, 0x38, 0x20, 10, 0, 0, 0,
        0x10, 0, 0, 0x9d, 0x01, 0x2a, 1, 0, 1, 0,
      ]),
    );
    const vp8Keyframe = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(vp8Keyframe.status, 0, vp8Keyframe.stderr);
    rmSync(join(modDir, "preview.webp"));
    writeFileSync(join(modDir, "preview.png"), Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64"));
    const signed = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(signed.status, 0, signed.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI validates HDR and EXIF chunks in a preview PNG", () => {
  const dir = mkdtempSync(join(tmpdir(), "mods-check-preview-hdr-exif-"));
  try {
    const modDir = join(dir, validStyle.id);
    mkdirSync(modDir);
    writeFileSync(join(modDir, "mod.json"), JSON.stringify(validStyle));
    const validPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    const chunk = (type, data) => {
      const bytes = Buffer.alloc(12 + data.length);
      bytes.writeUInt32BE(data.length, 0);
      bytes.write(type, 4, "ascii");
      data.copy(bytes, 8);
      return bytes;
    };
    const beforeIdat = (...chunks) =>
      Buffer.concat([validPng.subarray(0, 33), ...chunks, validPng.subarray(33)]);
    const afterIdat = (bytes) => Buffer.concat([
      validPng.subarray(0, validPng.length - 12), bytes,
      validPng.subarray(validPng.length - 12),
    ]);
    const cicp = chunk("cICP", Buffer.from([9, 13, 0, 1]));
    const mdcvData = Buffer.alloc(24);
    for (let i = 0; i < 8; i++) mdcvData.writeUInt16BE(10000, 2 * i);
    const mdcv = chunk("mDCV", mdcvData);
    const badMdcvData = Buffer.from(mdcvData);
    badMdcvData.writeUInt16BE(50001, 0);
    const clli = chunk("cLLI", Buffer.alloc(8));
    // Little-endian TIFF header ("II", 42, first IFD at offset 8) plus an
    // empty IFD entry count, so the IFD offset lies inside the chunk.
    const exif = chunk("eXIf", Buffer.from([0x49, 0x49, 42, 0, 8, 0, 0, 0, 0, 0]));
    for (const [label, png, status] of [
      ["cICP, mDCV, cLLI and eXIf before IDAT", beforeIdat(cicp, mdcv, clli, exif), 0],
      ["duplicate cICP", beforeIdat(cicp, cicp), 1],
      ["cICP after IDAT", afterIdat(cicp), 1],
      ["cICP matrix coefficients nonzero", beforeIdat(chunk("cICP", Buffer.from([9, 13, 1, 1]))), 1],
      ["cICP range flag 2", beforeIdat(chunk("cICP", Buffer.from([9, 13, 0, 2]))), 1],
      ["cICP truncated", beforeIdat(chunk("cICP", Buffer.from([9, 13, 0]))), 1],
      ["duplicate mDCV", beforeIdat(mdcv, mdcv), 1],
      ["mDCV chromaticity over 50000", beforeIdat(chunk("mDCV", badMdcvData)), 1],
      ["mDCV truncated", beforeIdat(chunk("mDCV", Buffer.alloc(23))), 1],
      ["duplicate cLLI", beforeIdat(clli, clli), 1],
      ["cLLI truncated", beforeIdat(chunk("cLLI", Buffer.alloc(7))), 1],
      ["duplicate eXIf", beforeIdat(exif, exif), 1],
      ["eXIf after IDAT", afterIdat(exif), 1],
      ["eXIf without a TIFF header", beforeIdat(chunk("eXIf", Buffer.alloc(10))), 1],
      ["eXIf IFD offset outside the chunk",
        beforeIdat(chunk("eXIf", Buffer.from([0x49, 0x49, 42, 0, 10, 0, 0, 0, 0, 0]))), 1],
    ["eXIf IFD offset leaving one byte",
      beforeIdat(chunk("eXIf", Buffer.from([0x49, 0x49, 42, 0, 9, 0, 0, 0, 0, 0]))), 1],
    ]) {
      writeFileSync(join(modDir, "preview.png"), png);
      const result = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
        encoding: "utf8",
      });
      assert.equal(result.status, status, label + ": " + result.stderr);
      rmSync(join(modDir, "preview.png"));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI rejects a preview PNG whose chunks do not end at the closing IEND", () => {
  const dir = mkdtempSync(join(tmpdir(), "mods-check-preview-walk-end-"));
  try {
    const modDir = join(dir, validStyle.id);
    mkdirSync(modDir);
    writeFileSync(join(modDir, "mod.json"), JSON.stringify(validStyle));
    const validPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    const beforeIend = validPng.subarray(0, validPng.length - 12);
    const iend = validPng.subarray(validPng.length - 12);
    // Zero-length tEXt chunk (length, type, CRC).
    const textChunk = Buffer.from([0, 0, 0, 0, 0x74, 0x45, 0x58, 0x74, 0, 0, 0, 0]);
    // Each file keeps a real IDAT and a closing IEND, so only the bytes
    // the chunk walk cannot account for before that IEND can refuse it.
    for (const [name, png] of [
      [
        "junk bytes between IDAT and IEND",
        Buffer.concat([beforeIend, Buffer.from("junkjunk"), iend]),
      ],
      [
        "one padding byte between IDAT and IEND",
        Buffer.concat([beforeIend, Buffer.from([0]), iend]),
      ],
      [
        "an early IEND before a tEXt chunk and the closing IEND",
        Buffer.concat([beforeIend, iend, textChunk, iend]),
      ],
      [
        "a tEXt header declaring data past the closing IEND",
        Buffer.concat([beforeIend, Buffer.from([0, 0, 0, 100, 0x74, 0x45, 0x58, 0x74]), iend]),
      ],
      [
        "a tEXt chunk declaring two data bytes but carrying one",
        Buffer.concat([beforeIend, Buffer.from([0, 0, 0, 2, 0x74, 0x45, 0x58, 0x74, 0x61]), iend]),
      ],
    ]) {
      writeFileSync(join(modDir, "preview.png"), png);
      const result = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
        encoding: "utf8",
      });
      assert.equal(result.status, 1, name + ": " + result.stdout);
      assert.match(result.stderr, /preview[.]png: preview image must be a PNG file/);
    }
    // A well-formed tEXt chunk after IDAT ends exactly at the closing
    // IEND, so the walk accounts for every byte and the preview passes.
    writeFileSync(join(modDir, "preview.png"), Buffer.concat([beforeIend, textChunk, iend]));
    const control = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
    });
    assert.equal(control.status, 0, control.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI walks a preview with many tiny chunks without a read per chunk", () => {
  // The PNG/WebP walks awaited one 8-byte file read per chunk header, so a
  // 4.8 MB preview carrying 400,000 zero-length ancillary chunks before
  // its IDAT took ~12 s to check (one awaited syscall per chunk) — a
  // contributor-supplied preview could stall the checker and CI with a
  // small file. Chunk headers must be served from a buffered window.
  const dir = mkdtempSync(join(tmpdir(), "mods-check-preview-walk-"));
  try {
    const modDir = join(dir, validStyle.id);
    mkdirSync(modDir);
    writeFileSync(join(modDir, "mod.json"), JSON.stringify(validStyle));
    const validPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    // Zero-length tEXt chunk (length, type, CRC); the walk does not verify
    // ancillary CRCs, it only steps over chunk headers to find the IDAT.
    const tinyPngChunk = Buffer.from([0, 0, 0, 0, 0x74, 0x45, 0x58, 0x74, 0, 0, 0, 0]);
    writeFileSync(
      join(modDir, "preview.png"),
      Buffer.concat([
        validPng.subarray(0, 33),
        Buffer.concat(Array.from({ length: 400_000 }, () => tinyPngChunk)),
        validPng.subarray(33),
      ]),
    );
    const png = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
      timeout: 5_000,
    });
    assert.equal(png.status, 0, png.stderr || String(png.error));
    rmSync(join(modDir, "preview.png"));
    // Same shape for WebP: VP8X, then 400,000 zero-length unknown chunks,
    // then the VP8L image chunk.
    const vp8x = Buffer.from([
      0x56, 0x50, 0x38, 0x58, 10, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    ]);
    const tinyWebpChunk = Buffer.from([0x58, 0x58, 0x58, 0x58, 0, 0, 0, 0]);
    // The VP8L payload carries its full 5-byte header (1x1, version 0);
    // a 1-byte payload names no image size and is not image data.
    const vp8l = Buffer.from([0x56, 0x50, 0x38, 0x4c, 5, 0, 0, 0, 0x2f, 0, 0, 0, 0, 0]);
    const body = Buffer.concat([
      Buffer.from("WEBP"),
      vp8x,
      Buffer.concat(Array.from({ length: 400_000 }, () => tinyWebpChunk)),
      vp8l,
    ]);
    const riff = Buffer.alloc(8);
    riff.write("RIFF", 0, "ascii");
    riff.writeUInt32LE(body.length, 4);
    writeFileSync(join(modDir, "preview.webp"), Buffer.concat([riff, body]));
    const webp = spawnSync(process.execPath, [join(here, "check.mjs"), join(modDir, "mod.json")], {
      encoding: "utf8",
      timeout: 5_000,
    });
    assert.equal(webp.status, 0, webp.stderr || String(webp.error));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI rejects duplicate JSON keys instead of validating only the last value", () => {
  const dir = mkdtempSync(join(tmpdir(), "mods-check-duplicate-keys-"));
  try {
    const modDir = join(dir, validStyle.id);
    mkdirSync(modDir);
    const file = join(modDir, "mod.json");
    const duplicated = JSON.stringify(validStyle).replace(
      '"kind":"caption-style"',
      '"kind":"clip-recipe","kind":"caption-style"',
    );
    assert.notEqual(duplicated, JSON.stringify(validStyle));
    writeFileSync(file, duplicated);
    const bad = spawnSync(process.execPath, [join(here, "check.mjs"), file], { encoding: "utf8" });
    assert.equal(bad.status, 1, bad.stdout);
    assert.match(bad.stderr, /duplicate key "kind"/);

    // Braces and quoted keys inside a string value are prose, not structure.
    const prose = structuredClone(validStyle);
    prose.description = 'Braces {"kind":1,"kind":2} in prose.';
    writeFileSync(file, JSON.stringify(prose));
    const good = spawnSync(process.execPath, [join(here, "check.mjs"), file], { encoding: "utf8" });
    assert.equal(good.status, 0, good.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI refuses an oversized manifest before reading it", () => {
  const dir = mkdtempSync(join(tmpdir(), "mods-check-oversized-"));
  try {
    const modDir = join(dir, validStyle.id);
    mkdirSync(modDir);
    const file = join(modDir, "mod.json");
    // Every manifest field is bounded (name 60, description 200, fixed
    // content shapes), so a manifest past 64 KiB is padding or an unbounded
    // string the checker would otherwise read, decode and parse whole.
    writeFileSync(file, JSON.stringify(validStyle) + " ".repeat(65_536));
    const bad = spawnSync(process.execPath, [join(here, "check.mjs"), file], { encoding: "utf8" });
    assert.equal(bad.status, 1, bad.stdout);
    assert.match(bad.stderr, /at most 65536 bytes/);

    writeFileSync(file, JSON.stringify(validStyle, null, 2));
    const good = spawnSync(process.execPath, [join(here, "check.mjs"), file], { encoding: "utf8" });
    assert.equal(good.status, 0, good.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("version cap is stated in the error, matching the hosted schema maximum", () => {
  const atCap = structuredClone(validStyle);
  atCap.version = 10000;
  assert.deepEqual(checkManifest(atCap), []);
  const overCap = structuredClone(validStyle);
  overCap.version = 10001;
  assert.deepEqual(checkManifest(overCap), [
    "mod.json.version: a whole number from 1 to 10000",
  ]);
});

test("CLI does not run when imported by an inline caller, but still runs preloaded as the entry point", () => {
  const dir = mkdtempSync(join(tmpdir(), "mods-check-cli-entry-"));
  try {
    const modDir = join(dir, validStyle.id);
    mkdirSync(modDir);
    const file = join(modDir, "mod.json");
    writeFileSync(file, JSON.stringify(validStyle));
    const script = join(here, "check.mjs");

    // An inline (-e) caller naming this file as argv[1] must not trigger validation.
    const inline = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", "import { pathToFileURL } from 'node:url'; await import(pathToFileURL(process.argv[1]).href);", script],
      { encoding: "utf8" },
    );
    assert.equal(inline.status, 0, inline.stderr);
    assert.equal(inline.stdout, "");

    // A preloaded run as the entry point still validates like a direct run.
    const preloaded = spawnSync(process.execPath, ["--import", script, script, file], { encoding: "utf8" });
    assert.equal(preloaded.status, 0, preloaded.stderr);
    assert.match(preloaded.stdout, /1 mod\(s\) are valid/);

    // A --entry-url entry arrives as a file: URL; preloaded that way the
    // checker must still emit its report, not exit 0 silently.
    const entryUrl = spawnSync(
      process.execPath,
      ["--import", script, "--entry-url", pathToFileURL(script).href, file],
      { encoding: "utf8" },
    );
    assert.equal(entryUrl.status, 0, entryUrl.stderr);
    assert.match(entryUrl.stdout, /1 mod\(s\) are valid/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI default scan rejects stray root files instead of skipping them", () => {
  const dir = mkdtempSync(join(tmpdir(), "mods-check-stray-file-"));
  try {
    copyFileSync(join(here, "check.mjs"), join(dir, "check.mjs"));
    const modDir = join(dir, validStyle.id);
    mkdirSync(modDir);
    writeFileSync(join(modDir, "mod.json"), JSON.stringify(validStyle));
    // A preview under the wrong name at the root belongs to no mod folder,
    // so it would silently never publish; only preview.png/preview.webp
    // were reported before, and any other root file was skipped.
    writeFileSync(join(dir, "cover.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    writeFileSync(join(dir, "notes.txt"), "todo\n");
    const result = spawnSync(process.execPath, [join(dir, "check.mjs")], {
      encoding: "utf8",
    });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /cover\.png: only mod folders, README\.md and the checker belong in mods\//);
    assert.match(result.stderr, /notes\.txt: only mod folders, README\.md and the checker belong in mods\//);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
