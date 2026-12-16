#!/usr/bin/env node
// Validate the Backroom catalogue, examples and proposals. No dependencies.
//
//   node backrooms/check.mjs            # everything
//   node backrooms/check.mjs FILE...    # specific proposal files
//
// The rules mirror what SPAWN's room store accepts when a room is created,
// so a proposal that passes here can be provisioned without reshaping.
import { constants, realpathSync } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
// JSON text is UTF-8 (RFC 8259). A lossy decode would turn invalid bytes into U+FFFD and pass them.
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Parse JSON, rejecting duplicate object keys at any depth.
 * JSON.parse keeps only the last duplicate, so a template carrying two
 * "kind" (or "seed_id", or nested config) fields would be validated as the
 * second value while a reader that keeps the first sees a different room.
 * Same guard mods/check.mjs applies to mod manifests. */
export function parseManifestJson(text) {
  const value = JSON.parse(text);
  const stack = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      let end = i + 1;
      while (text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      const top = stack[stack.length - 1];
      if (top?.object && top.expectingKey) {
        const key = JSON.parse(text.slice(i, end + 1));
        if (top.keys.has(key)) throw new Error(`duplicate key "${key}"`);
        top.keys.add(key);
        top.expectingKey = false;
      }
      i = end;
    } else if (ch === "{") stack.push({ object: true, keys: new Set(), expectingKey: true });
    else if (ch === "[") stack.push({ object: false });
    else if (ch === "}" || ch === "]") stack.pop();
    else if (ch === ",") {
      const top = stack[stack.length - 1];
      if (top?.object) top.expectingKey = true;
    }
  }
  return value;
}

export const ROLES_BY_KIND = {
  coding: ["builder", "reviewer"],
  research: ["researcher", "synthesizer"],
  art: ["artist"],
  video: ["director", "editor"],
  live_avatar: ["presenter"],
};
export const CAPABILITIES = [
  "text.generate",
  "research.cited_findings",
  "research.web_search",
  "coding.diff_review",
  "coding.repository_write",
  "art.image_generate",
  // The native pixel-grid output (spawn.pixel-grid.v1). It is one of the
  // five capabilities spawn_find_backrooms can search for, so an art room
  // that produces it must be able to declare it here.
  "art.pixel_grid",
  "video.render",
  "avatar.live_session",
  "avatar.image_generate",
  "media.upload",
];
/** Every room of a kind needs at least these capabilities. */
export const KIND_MINIMUM = {
  coding: ["text.generate", "coding.diff_review"],
  research: ["text.generate", "research.cited_findings"],
  art: ["art.image_generate"],
  video: ["video.render"],
  live_avatar: ["avatar.live_session"],
};
const SECRET = [
  /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/,
  /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/,
  /\bsk-[A-Za-z0-9_-]{20,}/,
  /\bwhsec_[A-Za-z0-9]{16,}/,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\b(?:xox[baprcs]|xapp|xwfp|xoxe(?:\.xox[bap])?)-[A-Za-z0-9](?:[A-Za-z0-9-]{8,}[A-Za-z0-9])/,
  /\bhooks\.slack(?:-gov)?\.com\/services\/T[A-Z0-9]{8,}\/B[A-Z0-9]{8,}\/[A-Za-z0-9]{20,}\b/i,
  /\b(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/[0-9]{17,20}\/[A-Za-z0-9_-]{50,}\b/i,
  /\bAIza[0-9A-Za-z_-]{35}/,
  /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43,}\b/,
  /\b\d{8,10}:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/,
  /\bhf_[A-Za-z0-9]{34,}/,
  /\bgsk_[A-Za-z0-9]{52,}/,
  /\bglpat-[A-Za-z0-9_-]{20,}/,
  /\bshpat_[0-9a-fA-F]{32,}/,
  /\bpypi-[A-Za-z0-9_-]{50,}/,
  /\bdo[opr]_v1_[0-9a-f]{64,}/,
  /\bdckr_(?:pat|oat)_[A-Za-z0-9_-]{20,}/,
  /\bnpm_[A-Za-z0-9]{36}(?![A-Za-z0-9])/,
  /\blin_api_[A-Za-z0-9]{20,}/,
  /\bpat[A-Za-z0-9]{14}\.[0-9a-f]{64}/,
  /\bpscale_(?:tkn|oauth|pw)_[A-Za-z0-9][A-Za-z0-9_=-]{31,}/,
  /\bPMAK-[0-9a-fA-F]{24}-[0-9a-fA-F]{34}\b/,
  /\bsbp_[a-z0-9_-]{40}\b/,
  /\bglsa_[A-Za-z0-9]{32}_[0-9a-fA-F]{8}\b/,
  /\brzp_(?:live|test)_[A-Za-z0-9]{14}\b/,
  /\bsntry[su]_[A-Za-z0-9_=-]{40,}/,
  /\bsq0(?:atp|csp)-[A-Za-z0-9_-]{22,}/,
  /\bdp\.(?:pt|st(?:\.[a-z0-9_-]{2,35})?|ct|scim|audit|sa|sc)\.[A-Za-z0-9]{40,44}\b/,
  /\br8_[A-Za-z0-9_-]{37}(?![A-Za-z0-9_-])/,
  /\bpplx-[A-Za-z0-9]{48}\b/,
  /\bre_[A-Za-z0-9]{32}\b/,
  /\bhv[sbr]\.[A-Za-z0-9_-]{24,}/,
  /\bxai-[A-Za-z0-9]{48,}\b/,
  /\bHRKU-[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/,
  /\bpul-[0-9a-f]{40}(?![0-9a-f])/,
  /\bCCIP(?:AT|RJ)_[A-Za-z0-9]{22}_[0-9a-f]{40}(?![0-9a-f])/i,
  /\bcsk-[A-Za-z0-9]{40,}\b/,
  /\bpcsk_[A-Za-z0-9_-]{40,}\b/,
  /\bops_eyJ(?=[A-Za-z0-9_+\/.=-]{100,})[A-Za-z0-9_+\/=-]+(?:\.[A-Za-z0-9_+\/=-]+)*/,
  /\bfigd_[A-Za-z0-9_-]{40,}\b/,
  /\bntn_[A-Za-z0-9]{40,}\b/,
  /\blsv2_(?:pt|sk)_[A-Za-z0-9_]{32,}\b/,
  /(?<![A-Za-z0-9])rnd_[A-Za-z0-9]{20,}/,
  /(?<![A-Za-z0-9])tvly-[A-Za-z0-9][A-Za-z0-9_-]{19,}/,
  /(?<![A-Za-z0-9])NRAK-[A-Za-z0-9]{27,}/,
  /\bnfp_[A-Za-z0-9]{32,}\b/,
  /\bgb_pat_[A-Za-z0-9]{20,}/,
  /\bduffel_(?:live|test)_[A-Za-z0-9_-]{20,}/,
  /\bshippo_(?:live|test)_[A-Za-z0-9_-]{20,}/,
  /\bpersona_(?:sandbox|production)_[A-Za-z0-9_-]{20,}/,
  /\bcreem_(?:test_|live_)?[A-Za-z0-9]{20,}/,
  /\bloops_ak_[A-Za-z0-9]{48}_[A-Za-z0-9]{6}\b/,
  /\bory_(?:pat|apikey|wak)_[A-Za-z0-9_-]{20,}/,
  /\bunkey_[A-Za-z0-9_-]{20,}/,
  /\bnyk_v[01]_[A-Za-z0-9_-]{20,}/,
  /\bAPP_USR-\d{9,}-\d{6}-[A-Za-z0-9]{16,}-\d+\b/,
  /\bIST\.eyJ[A-Za-z0-9_-]{20,}/,
  /\bmlsn\.[A-Za-z0-9_-]{20,}/,
  // HTTP auth scheme names are case-insensitive (RFC 9110 section 11.1),
  // so a lowercase bearer token is the same credential, and an
  // Authorization Basic value is the credential common.ts noSecrets
  // already refuses (exact redacted/placeholder markers still pass).
  /\bBearer\s+(?=[A-Za-z0-9._~+/=-]*\d)[A-Za-z0-9._~+/=-]{16,}/i,
  /\bAuthorization["']?\s*:\s*["']?Basic\s+(?!(?:redacted|placeholder|changeme|example)(?![A-Za-z0-9+/=_-]))[A-Za-z0-9+/=_-]{8,}/i,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  /api[-_]?key=[A-Za-z0-9-]{16,}/i,
  /\b(?:[A-Za-z0-9]+[_-])?(?:password|passwd|client[_ -]?secret)["']?\s*[:=]\s*(?:["](?!(?:redacted|placeholder|changeme|example)(?:["](?:\s|$|[,}\]])|$))(?:[^"\\]|\\.){8,}["]?|['](?!(?:redacted|placeholder|changeme|example)(?:['](?:\s|$|[,}\]])|$))(?:[^'\\]|\\.){8,}[']?|(?!(?:\[?redacted\]?|<redacted>|placeholder|changeme|example)(?:\s|$|[,}\]]))[^\s"']\S{7,})/i,
  // A bare JWT is the same session credential the Bearer clause above
  // refuses, minus the label (the shape common.ts noSecrets refuses):
  // the header segment of a JSON JOSE header always opens "eyJ" ({"), so
  // three long base64url segments are a credential shape, not prose.
  // Short or two-segment dotted strings still pass.
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}={0,2}(?![A-Za-z0-9_-])/,
];
const TEMPLATE_KEYS = [
  "seed_id", "template_version", "name", "description", "mapping_status", "kind", "purpose",
  "input_brief", "config", "roles", "contact_role", "output_sections", "deliverable_brief",
  "required_work_capabilities", "optional_work_capabilities",
];
const bytes = (value) => new TextEncoder().encode(value).length;

// Strip non-content fillers before normalization and trim the resulting
// edges. Mathematical operators and joiners carry meaning and stay distinct.
function keyInput(value) {
  return value.replace(/[\u2800\u115f\u1160\u3164\uffa0\u00ad\u034f\u180e\ufff9-\ufffb\u{13430}-\u{1343f}\u2060\ufeff\u200b]/gu, '').trim();
}

/** Room names compare case-insensitively after trimming and NFKC normalization:
 * canonically equivalent spellings (composed or decomposed "Café") are one name,
 * and so are compatibility spellings of the same letters ("ＶＥＳＰＥＲ-04"
 * in fullwidth, "①" for "1") — they read as the same catalogue name.
 * Internal whitespace runs collapse to one space too: "Neon  Room", a tab or
 * newline between the words, and a non-breaking space all render as the one
 * catalogue name "Neon Room", so they must not defeat the uniqueness rule. */
export function roomNameKey(name) {
  // toLowerCase is not Unicode full case folding: "STRASSE" and "straße"
  // lower to different strings, a word-final sigma lowers to ς while Σ
  // lowers to σ, and the Latin ligatures and long s do not lower at all.
  // Fold exactly those equivalences so case variants of one name share
  // a key: "FFI-04" and "ﬃ-04" are one name. This is deliberately not
  // complete Unicode case folding (for example Armenian և is not folded
  // to եւ); it covers the Latin/Greek equivalences above only.
  return keyInput(String(name))
    // Narrow the fold so different quantities stay different entries:
    // a vulgar fraction directly after a digit is a mixed number
    // (1\u00BD is one and a half, not 11/2), so mark the whole-number
    // boundary NFKC would erase, and a superscript or subscript is not
    // its baseline character (x\u00B2 is not x\u2082 or x2), so mark
    // its position. The private-use marks are stripped from the input
    // first so literal text cannot forge them; a standalone fraction
    // still folds to 1/2. The whole digit may itself be a spelling
    // that folds to the plain digit (circled, keycap, enclosed,
    // mathematical), so the boundary check covers those too.
    .replace(/[\ue000-\ue002]/gu, "")
    .replace(/[\ufeff\u034f]/gu, "")
    .replace(/([\p{Nd}\u24ea\u2460-\u2473\u3251-\u325f\u32b1-\u32bf\u00b9\u00b2\u00b3\u2070\u2074-\u2079\u2080-\u2089](?:\ufe0e|\ufe0f)?\u20e3?)(?=[\u00bc-\u00be\u2150-\u215e\u2189])/gu, "$1\ue000")
    .replace(/[\u00b9\u00b2\u00b3\u02b0-\u02b8\u02e0-\u02e4\u1d2c-\u1d61\u1d9b-\u1dbf\u2070\u2071\u2074-\u207f]/gu, "\ue001$&")
    .replace(/[\u1d62-\u1d6a\u2080-\u208e\u2090-\u209c]/gu, "\ue002$&")
    .normalize("NFKC").toLowerCase()
    .replaceAll("ß", "ss").replaceAll("ς", "σ").replaceAll("ſ", "s")
    .replaceAll("ﬀ", "ff").replaceAll("ﬁ", "fi").replaceAll("ﬂ", "fl")
    .replaceAll("ﬃ", "ffi").replaceAll("ﬄ", "ffl")
    .replaceAll("ﬅ", "st").replaceAll("ﬆ", "st").normalize("NFKC")
    // NFKC expands a vulgar fraction such as ½ to 1 + U+2044 + 2 and leaves
    // the keycap mark U+20E3 (with its U+FE0E/U+FE0F presentation selectors) behind;
    // both still read as the plain spelling, like the workflow-tag and
    // look-name keys, so fold them onto it.
    .replace(/[\u2044\u2215]/gu, "/")
    .replace(/[\ufe0e\ufe0f\u20e3\ufeff\u034f]/gu, "")
    .replace(/\s+/gu, " ");
}

/** Duplicate key for entries that identify a slot, section or shot
 * (research questions, output section headings, shot ids): they render
 * with whitespace collapsed, so internal whitespace runs — a double
 * space, a tab, a non-breaking space — are one key, like room names.
 * A compatibility respelling (fullwidth letters, a circled digit, a
 * vulgar fraction, a keycap) renders as the plain entry too, like the
 * room-name, workflow-tag and look-name keys, so NFKC folds it onto
 * the plain spelling; case stays distinct. */
function duplicateTextKey(value) {
  return keyInput(value)
    // Narrow the NFKC fold so different quantities stay different
    // entries: a vulgar fraction directly after a digit is a mixed
    // number (1\u00BD is one and a half, not 11/2), so mark the
    // whole-number boundary NFKC would erase; a superscript or
    // subscript is not its baseline character (x\u00B2 is not x\u2082
    // or x2), so mark which position it came from. The private-use
    // marks are stripped from the input first so literal text cannot
    // forge them. A standalone fraction still folds to 1/2.
    .replace(/[\ue000-\ue002]/gu, "")
    .replace(/[\ufeff\u034f]/gu, "")
    .replace(/([\p{Nd}\u24ea\u2460-\u2473\u3251-\u325f\u32b1-\u32bf\u00b9\u00b2\u00b3\u2070\u2074-\u2079\u2080-\u2089](?:\ufe0e|\ufe0f)?\u20e3?)(?=[\u00bc-\u00be\u2150-\u215e\u2189])/gu, "$1\ue000")
    .replace(/[\u00b9\u00b2\u00b3\u02b0-\u02b8\u02e0-\u02e4\u1d2c-\u1d61\u1d9b-\u1dbf\u2070\u2071\u2074-\u207f]/gu, "\ue001$&")
    .replace(/[\u1d62-\u1d6a\u2080-\u208e\u2090-\u209c]/gu, "\ue002$&")
    .normalize("NFKC")
    .replace(/[\u2044\u2215]/gu, "/")
    .replace(/[\ufe0e\ufe0f\u20e3\ufeff\u034f]/gu, "")
    .replace(/\s+/gu, " ");
}

function check(errors, where, condition, message) {
  if (!condition) errors.push(`${where}: ${message}`);
  return condition;
}
function exactKeys(errors, where, value, required, optional = []) {
  if (!check(errors, where, value && typeof value === "object" && !Array.isArray(value), "must be an object")) return false;
  for (const key of required) check(errors, where, Object.hasOwn(value, key), `missing "${key}"`);
  for (const key of Object.keys(value))
    check(errors, where, required.includes(key) || optional.includes(key), `unknown field "${key}"`);
  return true;
}
// Default-ignorable format characters and the blank-rendering fillers
// outside that property (U+2800 Braille blank, U+115F/U+3164/U+FFA0 Hangul
// fillers) survive trim(), so text made only of them passes a non-empty
// check yet renders blank in the listing — and two different blank room
// names would defeat the uniqueness rule. Strip them from a validation
// copy only, so joiners inside visible text keep working. Same rule
// mods/check.mjs applies to mod display text since #1314. Mn/Me combining
// marks strip too: a lone mark has no base character to render on, so a
// name of only combining marks is blank even though they are not
// Default_Ignorable — the same lone-mark rule mods/check.mjs and the
// work-preference visible-text check apply. Marks on a visible base keep
// working, since the base letter remains in the validation copy.
// U+FFF9-U+FFFB interlinear annotation anchors and U+13430-U+1343F
// Egyptian hieroglyph format controls render as nothing too but sit
// outside Default_Ignorable_Code_Point, so they need naming explicitly —
// the placeholder check below and mods/check.mjs already strip them.
// Identifier fields refuse them outright (checkInvisibleFormatCharacters);
// prose fields only reach this check, so without them a description of
// only anchors passed and displayed blank. Anchors around visible
// annotation text keep working, since that text remains in the copy.
function hasVisibleText(value) {
  return value.replace(/[\p{Default_Ignorable_Code_Point}\u2800\u115f\u3164\uffa0\uFFF9-\uFFFB\u{13430}-\u{1343F}\p{Mn}\p{Me}]/gu, "").trim().length > 0;
}
// U+200B can separate words in sentence or instruction prose (e.g. Thai).
// Names, headings and identifiers must reject it even within visible text.
function hasTextControl(value, allowWordBreak = false) {
  return /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\u2060\ufeff]/u.test(value)
    || (!allowWordBreak && value.includes("\u200b"));
}
// U+2061–U+2064 carry meaning in mathematical prose but render invisibly in identifiers.
function checkIdentifierOperators(errors, where, value) {
  if (typeof value === "string")
    check(errors, where, !/[\u2061-\u2064]/u.test(value), "must not contain invisible mathematical operators");
}
// The same display-spoof applies to the other purely invisible format
// characters with no shaping or bidi role in an identifier: U+00AD soft
// hyphen, U+034F combining grapheme joiner, U+180E Mongolian vowel
// separator, the deprecated U+206A-U+206F format controls, U+FFF9-U+FFFB
// interlinear annotation anchors, U+13430-U+1343F Egyptian hieroglyph
// format controls and the tag characters U+E0001/U+E0020-U+E007F render
// as nothing inside visible text, so "Neon\u00adRoom" displays as the
// catalogue name "NeonRoom" while roomNameKey keeps it a different key —
// two rooms would pass the uniqueness rule under one rendered name. Same
// set mods/check.mjs refuses in mod names.
// (U+200C/U+200D stay allowed: real scripts and emoji sequences need them.)
function checkInvisibleFormatCharacters(errors, where, value) {
  if (typeof value === "string")
    check(errors, where, !/[\u00ad\u034f\u180e\u206a-\u206f\ufff9-\ufffb\u{13430}-\u{1343F}\u{e0001}\u{e0020}-\u{e007f}]/u.test(value), "must not contain invisible format characters");
}
function text(errors, where, value, max, { required = true, allowWordBreak = false } = {}) {
  if (!check(errors, where, typeof value === "string", "must be a string")) return;
  if (required) check(errors, where, value.trim().length > 0, "must not be empty");
  // Optional prose may legitimately be empty, but a value that is present
  // must still render as something.
  if (required || value.trim().length > 0)
    check(errors, where, hasVisibleText(value), "must contain visible text");
  check(errors, where, bytes(value) <= max, `must be at most ${max} bytes`);
  // A lone surrogate (JSON "\ud800") is not a Unicode scalar value: UTF-8
  // encoding writes it as U+FFFD, so the room would carry a different text
  // than the template was validated with, and distinct lone surrogates
  // would collide on the same replacement character. Same guard
  // mods/check.mjs applies to mod display text.
  check(errors, where, value.isWellFormed(), "must not contain lone surrogates");
  // Private-use characters (category Co) have no agreed glyph: they need a
  // separately agreed font mapping, which the portable catalogue does not
  // carry, so "Neon\uE003Room" renders as the taken name "NeonRoom" (or
  // with a box) while roomNameKey keeps them distinct, and a name of only
  // private-use characters displays as nothing. Same rule mods/check.mjs
  // applies to mod display text.
  check(errors, where, !/\p{Co}/u.test(value), "must not contain private-use characters");
  check(errors, where, !hasTextControl(value, allowWordBreak), "must not contain control characters");
  check(errors, where, !SECRET.some((pattern) => pattern.test(value)), "looks like it contains a secret");
}
function nullableText(errors, where, value, max) {
  if (value !== null) text(errors, where, value, max);
}

function checkConfig(errors, where, kind, config) {
  switch (kind) {
    case "coding":
      if (!exactKeys(errors, where, config, ["kind", "language", "repository_label"])) return;
      nullableText(errors, where + ".language", config.language, 100);
      checkIdentifierOperators(errors, where + ".language", config.language);
      checkInvisibleFormatCharacters(errors, where + ".language", config.language);
      nullableText(errors, where + ".repository_label", config.repository_label, 200);
      checkIdentifierOperators(errors, where + ".repository_label", config.repository_label);
      checkInvisibleFormatCharacters(errors, where + ".repository_label", config.repository_label);
      break;
    case "research":
      if (!exactKeys(errors, where, config, ["kind", "questions", "citation_policy"])) return;
      if (check(errors, where + ".questions", Array.isArray(config.questions) && config.questions.length >= 1 && config.questions.length <= 16, "must be a list of 1-16 questions")) {
        // Questions identify research slots, so duplicates after trimming,
        // NFKC normalization and internal-whitespace collapsing (like shot
        // ids) would ask the same
        // question twice and waste a slot.
        const questionKeys = config.questions.map((question) =>
          typeof question === "string" ? duplicateTextKey(question) : question);
        check(errors, where + ".questions", new Set(questionKeys).size === questionKeys.length, "must be a list without duplicates");
        // Indexed, not forEach: forEach skips sparse holes, so a missing
        // question would pass unchecked.
        for (let i = 0; i < config.questions.length; i++) text(errors, `${where}.questions[${i}]`, config.questions[i], 2048, { allowWordBreak: true });
      }
      check(errors, where + ".citation_policy", config.citation_policy === "provided_sources_only", 'must be "provided_sources_only"');
      break;
    case "art":
      if (!exactKeys(errors, where, config, ["kind", "style_notes"])) return;
      text(errors, where + ".style_notes", config.style_notes, 8192, { required: false, allowWordBreak: true });
      break;
    case "video": {
      if (!exactKeys(errors, where, config, ["kind", "storyboard", "shots"], ["tool", "workspace_mode"])) return;
      text(errors, where + ".storyboard", config.storyboard, 16384, { required: false, allowWordBreak: true });
      if (config.tool !== undefined)
        check(errors, where + ".tool", ["clips", "memes", "affiliate"].includes(config.tool), 'must be "clips", "memes" or "affiliate"');
      if (config.workspace_mode !== undefined)
        check(errors, where + ".workspace_mode", config.workspace_mode === "clips", 'must be "clips"');
      if (!check(errors, where + ".shots", Array.isArray(config.shots) && config.shots.length >= 1 && config.shots.length <= 32, "must be a list of 1-32 shots")) return;
      const ids = new Set();
      for (let i = 0; i < config.shots.length; i++) {
        const shot = config.shots[i];
        const at = `${where}.shots[${i}]`;
        if (!exactKeys(errors, at, shot, ["shot_id", "description", "duration_seconds"])) continue;
        check(errors, at + ".shot_id", typeof shot.shot_id === "string" && Array.from(shot.shot_id.trim()).length >= 1 && Array.from(shot.shot_id).length <= 160, "must be 1-160 non-blank characters");
        if (typeof shot.shot_id === "string") {
          // A shot id is rendered in listings like template text, so the
          // same controls template text rejects would corrupt or spoof it
          // here; and a lone surrogate is stored as U+FFFD, a different id
          // than the one validated. The prose fields get these guards
          // through text(); a shot id is checked inline, so it needs them
          // here.
          checkIdentifierOperators(errors, at + ".shot_id", shot.shot_id);
          checkInvisibleFormatCharacters(errors, at + ".shot_id", shot.shot_id);
          check(errors, at + ".shot_id", hasVisibleText(shot.shot_id), "must contain visible text");
          check(errors, at + ".shot_id", !hasTextControl(shot.shot_id), "must not contain control characters");
          check(errors, at + ".shot_id", shot.shot_id.isWellFormed(), "must not contain lone surrogates");
          check(errors, at + ".shot_id", !SECRET.some((pattern) => pattern.test(shot.shot_id)), "looks like it contains a secret");
        }
        // Ids compare after trimming, NFKC normalization and internal-
        // whitespace collapsing, like room names:
        // "intro" and " intro " (or composed/decomposed spellings) are one id,
        // so two shots under them would be ambiguous to anything that trims.
        const shotKey = typeof shot.shot_id === "string" ? duplicateTextKey(shot.shot_id) : shot.shot_id;
        check(errors, at + ".shot_id", !ids.has(shotKey), "must be unique");
        ids.add(shotKey);
        text(errors, at + ".description", shot.description, 4096, { allowWordBreak: true });
        check(errors, at + ".duration_seconds",
          shot.duration_seconds === null || (typeof shot.duration_seconds === "number" && shot.duration_seconds >= 0.1 && shot.duration_seconds <= 600),
          "must be null or between 0.1 and 600");
      }
      break;
    }
    case "live_avatar":
      if (!exactKeys(errors, where, config, ["kind", "persona", "scene", "feed_mode"])) return;
      text(errors, where + ".persona", config.persona, 8192, { allowWordBreak: true });
      text(errors, where + ".scene", config.scene, 8192, { allowWordBreak: true });
      check(errors, where + ".feed_mode", config.feed_mode === "text", 'must be "text"');
      break;
  }
  check(errors, where + ".kind", config.kind === kind, `must match the room kind "${kind}"`);
}

/** Validate one Backroom template. `status` is the required mapping_status. */
export function checkTemplate(template, where, status) {
  const errors = [];
  if (!exactKeys(errors, where, template, TEMPLATE_KEYS)) return errors;
  check(errors, where + ".seed_id", typeof template.seed_id === "string" && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(template.seed_id) && template.seed_id.length <= 64,
    "must be lowercase letters, digits and single hyphens, at most 64 characters (for example \"spool-21\")");
  // A version past the safe-integer range cannot name one revision: JSON
  // 9007199254740993 parses to 9007199254740992, so two distinct template
  // versions would validate as the same one.
  check(errors, where + ".template_version", Number.isSafeInteger(template.template_version) && template.template_version >= 1, "must be a whole number, 1 or more");
  text(errors, where + ".name", template.name, 400);
  checkIdentifierOperators(errors, where + ".name", template.name);
  checkInvisibleFormatCharacters(errors, where + ".name", template.name);
  check(errors, where + ".name", typeof template.name === "string" && Array.from(template.name).length <= 100, "must be at most 100 characters");
  text(errors, where + ".description", template.description, 2048, { allowWordBreak: true });
  check(errors, where + ".mapping_status", template.mapping_status === status, `must be "${status}"`);
  const roles = typeof template.kind === "string" && Object.hasOwn(ROLES_BY_KIND, template.kind) ? ROLES_BY_KIND[template.kind] : undefined;
  if (!check(errors, where + ".kind", !!roles, `must be one of ${Object.keys(ROLES_BY_KIND).join(", ")}`)) return errors;
  text(errors, where + ".purpose", template.purpose, 4096, { allowWordBreak: true });
  text(errors, where + ".input_brief", template.input_brief, 16384, { allowWordBreak: true });
  if (typeof template.input_brief === "string")
    // \S is not enough: a bracket holding only blank-rendering characters
    // ("[\u200b]", "[\u2800]") matches \S yet names no field a customer can
    // see or fill in, the same reason a whitespace-only bracket is refused.
    // Default-ignorable format characters and the blank-rendering
    // characters outside that property (U+2800, U+115F/U+3164/U+FFA0,
    // U+FFF9-U+FFFB interlinear annotation anchors and U+13430-U+1343F
    // Egyptian hieroglyph format controls, as in mods/check.mjs) are
    // stripped from a validation copy of each bracket's contents; a
    // placeholder counts only when visible text remains, so such
    // characters inside a visible name stay allowed.
        // Lone Mn/Me
        // combining marks strip too, as in hasVisibleText above: a bracket
        // holding only marks names no field a customer can see or fill in.
    check(errors, where + ".input_brief",
      [...template.input_brief.matchAll(/\[([^\[\]\n]*)\]/g)].some((match) =>
        match[1].replace(/[\p{Default_Ignorable_Code_Point}\u2800\u115f\u3164\uffa0\uFFF9-\uFFFB\u{13430}-\u{1343F}\p{Mn}\p{Me}]/gu, "").trim().length > 0),
      "must contain at least one [placeholder]");
  text(errors, where + ".deliverable_brief", template.deliverable_brief, 16384, { allowWordBreak: true });
  checkConfig(errors, where + ".config", template.kind, template.config);
  if (check(errors, where + ".roles", Array.isArray(template.roles) && template.roles.length >= 1 && template.roles.length <= roles.length,
    `must list 1-${roles.length} roles from: ${roles.join(", ")}`)) {
    const seen = new Set();
    for (let i = 0; i < template.roles.length; i++) {
      const role = template.roles[i];
      const at = `${where}.roles[${i}]`;
      if (!exactKeys(errors, at, role, ["role", "instructions"])) continue;
      check(errors, at + ".role", roles.includes(role.role), `must be one of ${roles.join(", ")} for a ${template.kind} room`);
      check(errors, at + ".role", !seen.has(role.role), "must not repeat");
      seen.add(role.role);
      text(errors, at + ".instructions", role.instructions, 16384, { allowWordBreak: true });
    }
    check(errors, where + ".contact_role", seen.has(template.contact_role), "must be one of the room's roles");
  }
  if (check(errors, where + ".output_sections", Array.isArray(template.output_sections) && template.output_sections.length >= 1 && template.output_sections.length <= 12, "must list 1-12 sections")) {
    // Headings identify deliverable sections, so duplicates after trimming,
    // NFKC normalization and internal-whitespace collapsing (like shot ids)
    // would be ambiguous.
    const seenSections = new Set();
    for (let i = 0; i < template.output_sections.length; i++) {
      const section = template.output_sections[i];
      const previousErrors = errors.length;
      text(errors, `${where}.output_sections[${i}]`, section, 200);
      // Headings identify deliverable sections, so an invisible operator
      // would let "Summary\u2061" render as the existing "Summary" heading
      // while the duplicate check below keeps them distinct, like the
      // room-name and shot-id guards.
      checkIdentifierOperators(errors, `${where}.output_sections[${i}]`, section);
      checkInvisibleFormatCharacters(errors, `${where}.output_sections[${i}]`, section);
      if (typeof section !== "string" || errors.length !== previousErrors) continue;
      const sectionKey = duplicateTextKey(section);
      check(errors, `${where}.output_sections[${i}]`, !seenSections.has(sectionKey), "must not repeat a section heading");
      seenSections.add(sectionKey);
    }
  }
  const capabilityShapeOk = {};
  for (const field of ["required_work_capabilities", "optional_work_capabilities"]) {
    const list = template[field];
    // Only CAPABILITIES.length distinct known capabilities exist, so a longer
    // list is necessarily duplicate or unknown entries. Refuse it by length
    // before the duplicate Set and one error per entry: a 100,000-entry list
    // otherwise produced 100,000 errors (29 MB joined) from one template.
    capabilityShapeOk[field] = check(errors, `${where}.${field}`, Array.isArray(list) && list.length <= CAPABILITIES.length && new Set(list).size === list.length, "must be a list without duplicates");
    if (!capabilityShapeOk[field]) continue;
    for (const capability of list)
      check(errors, `${where}.${field}`, CAPABILITIES.includes(capability), `unknown capability "${capability}"; use one of ${CAPABILITIES.join(", ")}`);
  }
  // Cross-list checks scan the original arrays, so they must honor the same
  // shape/size gate: a rejected list never reaches the minimum or overlap
  // pass (an oversized list would otherwise be scanned entry by entry).
  if (capabilityShapeOk.required_work_capabilities) {
    for (const capability of KIND_MINIMUM[template.kind])
      check(errors, where + ".required_work_capabilities", template.required_work_capabilities.includes(capability), `a ${template.kind} room must require "${capability}"`);
  }
  if (capabilityShapeOk.required_work_capabilities && capabilityShapeOk.optional_work_capabilities) {
    for (const capability of template.optional_work_capabilities)
      check(errors, where + ".optional_work_capabilities", !template.required_work_capabilities.includes(capability), `"${capability}" is already required`);
  }
  return errors;
}

// Every sibling checker bounds its input before parsing (connector
// manifests 64 KiB, host catalog captures 8 MiB, mod manifests bounded
// too); the catalogue and proposal files here were read whole unbounded,
// so a padded multi-megabyte file was loaded and duplicate-scanned before
// any field cap ran. 8 MiB matches check-catalog's capture bound and is
// far above any template the field caps admit (~230 KiB decoded).
const MAX_JSON_BYTES = 8 * 1024 * 1024;
async function json(path) {
  let bytes;
  let handle;
  try {
    // Scanned proposals and explicitly named paths reject symlinks, but the
    // catalogue reaches json() by path alone: open no-follow (the sibling
    // checkers' pattern) so a symlinked catalogue cannot seed rooms from a
    // file outside catalogue/, and refuse non-regular files on the opened
    // handle, closing the lstat-to-open race for explicit paths too.
    // O_NONBLOCK is what lets that refusal happen for a FIFO: a plain
    // O_RDONLY open of a FIFO blocks until a writer appears, so isFile()
    // would never run. It is a no-op for regular files.
    handle = await open(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0),
    );
    const info = await handle.stat();
    if (!info.isFile()) throw new Error("must be a regular file, not a symlink or special file");
    if (info.size > MAX_JSON_BYTES) throw new Error(`must be at most ${MAX_JSON_BYTES} bytes`);
    const buf = Buffer.allocUnsafe(MAX_JSON_BYTES + 1);
    let offset = 0;
    while (offset < buf.length) {
      const { bytesRead } = await handle.read(buf, offset, buf.length - offset, null);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > MAX_JSON_BYTES) throw new Error(`must be at most ${MAX_JSON_BYTES} bytes`);
    bytes = buf.subarray(0, offset);
  } catch (error) {
    if (error.message === `must be at most ${MAX_JSON_BYTES} bytes`) throw error;
    if (error.code === "ELOOP") throw new Error("symlinks are not allowed");
    if (error.message === "must be a regular file, not a symlink or special file") throw error;
    throw new Error(`not valid JSON (${error.message})`);
  } finally {
    await handle?.close();
  }
  try {
    return parseManifestJson(utf8.decode(bytes));
  } catch (error) {
    throw new Error(`not valid JSON (${error.message})`);
  }
}
async function jsonFiles(dir, errors) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    errors.push(`${relative(here, dir)}: cannot read directory (${error.message})`);
    return [];
  }
  // A symlink is neither a file nor a directory here, so skipping it would
  // pass the check without reading the proposal. Report it, like mods/check.mjs.
  for (const entry of entries) {
    if (entry.isSymbolicLink())
      errors.push(`${relative(here, join(dir, entry.name))}: symlinks are not allowed`);
    // A proposal in a subdirectory is never collected below, so skipping the
    // directory would pass the check without reading it. Report it instead.
    else if (entry.isDirectory())
      errors.push(`${relative(here, join(dir, entry.name))}: subdirectories are not checked; put proposal files directly in ${basename(dir)}/`);
    // A regular file with any other name is never collected below either, so
    // skipping it would pass the check without reading the proposal. Report
    // it instead. README.md documents the directory itself.
    else if (entry.isFile() && !entry.name.endsWith(".json") && entry.name !== "README.md")
      errors.push(`${relative(here, join(dir, entry.name))}: only .json proposal files belong in ${basename(dir)}/`);
    // A FIFO, socket or device is none of the above and is never collected
    // below either, so skipping it would pass the check without reading it
    // (a FIFO named like a proposal would even block a reader). Report it.
    else if (!entry.isFile())
      errors.push(`${relative(here, join(dir, entry.name))}: only regular .json proposal files belong in ${basename(dir)}/`);
  }
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => entry.name)
    .sort()
    .map((name) => join(dir, name));
}

async function main() {
  const errors = [];
  const catalogueWhere = "catalogue/platform-rooms.v1.json";
  let catalogue;
  let catalogueParsed = false;
  try {
    // O_NOFOLLOW in json() covers only the final component, so a catalogue/
    // directory replaced by a symlink would still seed rooms from the
    // outside directory it points at; refuse the linked directory itself.
    if ((await lstat(join(here, "catalogue"))).isSymbolicLink())
      throw new Error("symlinks are not allowed");
    catalogue = await json(join(here, catalogueWhere));
    catalogueParsed = true;
  } catch (error) {
    errors.push(`${catalogueWhere}: ${error.message}`);
  }
  const taken = { ids: new Set(), names: new Set() };
  if (
    catalogueParsed &&
    check(errors, catalogueWhere, !!catalogue && typeof catalogue === "object" && !Array.isArray(catalogue), "must be an object") &&
    // The catalogue is the seeded platform rooms (six in v1): an emptied
    // or truncated templates list must fail here, not pass as a valid
    // catalogue of zero rooms and seed nothing.
    check(errors, `${catalogueWhere} templates`,
      Array.isArray(catalogue.templates) && catalogue.templates.length >= 1,
      "must be a list of at least one room")
  ) {
    check(errors, `${catalogueWhere}.schema_version`, catalogue.schema_version === "spawn.platform-room-seeds.v1",
      'must be "spawn.platform-room-seeds.v1"');
    // The catalogue policy is the safety posture of every seeded room
    // (private, idle, no automatic runs or provider calls). Validating only
    // schema_version and templates would let a flipped policy pass unseen.
    exactKeys(errors, catalogueWhere, catalogue,
      ["schema_version", "catalogue_id", "catalogue_version", "source", "policy", "templates"]);
    check(errors, `${catalogueWhere}.catalogue_id`,
      typeof catalogue.catalogue_id === "string" && catalogue.catalogue_id.trim().length > 0,
      "must be non-empty text");
    if (typeof catalogue.catalogue_id === "string") {
      // An id is rendered in listings like template text, so the same
      // controls template text rejects would corrupt or spoof it here; and
      // a lone surrogate is stored as U+FFFD, a different id than the one
      // validated. The prose fields get these guards through text(); the
      // catalogue id is checked inline in main(), like shot_id in
      // checkTemplate, so it needs them here.
      checkIdentifierOperators(errors, `${catalogueWhere}.catalogue_id`, catalogue.catalogue_id);
      checkInvisibleFormatCharacters(errors, `${catalogueWhere}.catalogue_id`, catalogue.catalogue_id);
      check(errors, `${catalogueWhere}.catalogue_id`, hasVisibleText(catalogue.catalogue_id), "must contain visible text");
      check(errors, `${catalogueWhere}.catalogue_id`, !hasTextControl(catalogue.catalogue_id), "must not contain control characters");
      check(errors, `${catalogueWhere}.catalogue_id`, catalogue.catalogue_id.isWellFormed(), "must not contain lone surrogates");
      check(errors, `${catalogueWhere}.catalogue_id`, !SECRET.some((pattern) => pattern.test(catalogue.catalogue_id)), "looks like it contains a secret");
    }
    check(errors, `${catalogueWhere}.catalogue_version`,
      Number.isSafeInteger(catalogue.catalogue_version) && catalogue.catalogue_version >= 1,
      "must be a whole number, 1 or more");
    // The source pin is the provenance of the seeded rooms: a missing or
    // malformed path/commit/hash would let the catalogue claim a source it
    // was never checked against.
    if (exactKeys(errors, `${catalogueWhere}.source`, catalogue.source,
      ["path", "commit", "sha256"])) {
      text(errors, `${catalogueWhere}.source.path`, catalogue.source.path, 512);
      // The pin is an identifier like catalogue_id: an invisible operator
      // would make it render as a different path than the one validated.
      checkIdentifierOperators(errors, `${catalogueWhere}.source.path`, catalogue.source.path);
      checkInvisibleFormatCharacters(errors, `${catalogueWhere}.source.path`, catalogue.source.path);
      // The pin names a file in the source repository. An absolute path, a
      // ".." escape, a backslash spelling or a URL does not identify that
      // file, so the catalogue would claim a provenance nobody can check.
      if (typeof catalogue.source.path === "string")
        check(errors, `${catalogueWhere}.source.path`,
          !catalogue.source.path.startsWith("/") &&
          !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(catalogue.source.path) &&
          !catalogue.source.path.includes("\\") &&
          catalogue.source.path.split("/").every((part) => part !== "" && part !== "." && part !== ".."),
          "must be a repository-relative path");
      check(errors, `${catalogueWhere}.source.commit`,
        typeof catalogue.source.commit === "string" &&
          /^[0-9a-f]{40}$/.test(catalogue.source.commit),
        "must be a 40-character lowercase Git commit");
      check(errors, `${catalogueWhere}.source.sha256`,
        typeof catalogue.source.sha256 === "string" &&
          /^[0-9a-f]{64}$/.test(catalogue.source.sha256),
        "must be a 64-character lowercase SHA-256 digest");
    }
    const expectedPolicy = {
      initial_state: "idle",
      initial_visibility: "private",
      automatic_runs: false,
      automatic_schedules: false,
      automatic_provider_calls: false,
      public_contact: "requires_core_and_s2_binding",
      commissioning: "requires_current_offer_quote_and_authorization",
      commercial_terms: null,
    };
    if (exactKeys(errors, `${catalogueWhere}.policy`, catalogue.policy, Object.keys(expectedPolicy)))
      for (const [field, expected] of Object.entries(expectedPolicy))
        check(errors, `${catalogueWhere}.policy.${field}`, catalogue.policy[field] === expected,
          `must be ${JSON.stringify(expected)}`);
    catalogue.templates.forEach((template, i) => {
      errors.push(...checkTemplate(template, `${catalogueWhere} templates[${i}]`, "editable_proposed_default"));
      if (!template || typeof template !== "object" || Array.isArray(template)) return;
      // The catalogue is the store list: two entries under one seed_id or
      // name leave one room unreachable by that key, so the catalogue itself
      // needs the same uniqueness check proposals get below.
      if (typeof template.seed_id === "string") {
        check(errors, `${catalogueWhere} templates[${i}].seed_id`, !taken.ids.has(template.seed_id), `"${template.seed_id}" is already used`);
        taken.ids.add(template.seed_id);
      }
      if (typeof template.name === "string") {
        check(errors, `${catalogueWhere} templates[${i}].name`, !taken.names.has(roomNameKey(template.name)), `the name "${template.name}" is already used`);
        taken.names.add(roomNameKey(template.name));
      }
    });
  }
  const args = process.argv.slice(2);
  const proposals = args.length ? args : [...(await jsonFiles(join(here, "examples"), errors)), ...(await jsonFiles(join(here, "proposals"), errors))];
  for (const rawPath of proposals) {
    const path = resolve(rawPath);
    const where = relative(here, path);
    // Explicit paths bypass jsonFiles(), so apply its symlink rule here too:
    // readFile() would otherwise follow a linked proposal outside the repo.
    let stat = null;
    try { stat = await lstat(path); } catch { /* json() reports unreadable paths */ }
    if (stat?.isSymbolicLink()) {
      errors.push(`${where}: symlinks are not allowed`);
      continue;
    }
    // Explicit paths bypass jsonFiles(), so apply its regular-file rule
  // here too: readFile() on a FIFO would block instead of validating.
  if (stat && !stat.isFile()) {
    errors.push(`${where}: proposal must be a regular file`);
    continue;
  }
  let template;
    try {
      template = await json(path);
    } catch (error) {
      errors.push(`${where}: ${error.message}`);
      continue;
    }
    errors.push(...checkTemplate(template, where, "proposed"));
    // A non-object JSON value is already reported by checkTemplate. The
    // field checks below assume an object and would throw on null/[]/42.
    if (!template || typeof template !== "object" || Array.isArray(template)) continue;
    // Examples skip the file-name check, but their seed_id and name are
    // taken: a proposal that copies an example verbatim would otherwise
    // pass as a new room, even though README requires seed_id "not be taken".
    // Only this checker's own examples/ directory is exempt. Compare real
    // paths so a symlinked directory alias still recognises examples/.
    let isExample = false;
    try {
      isExample = realpathSync(dirname(path)) === realpathSync(join(here, "examples"));
    } catch { /* unreadable paths were already reported above */ }
    if (typeof template.seed_id === "string") {
      if (!isExample) check(errors, where, basename(path) === `${template.seed_id}.json`, `file name must be "${template.seed_id}.json"`);
      check(errors, where + ".seed_id", !taken.ids.has(template.seed_id), `"${template.seed_id}" is already used`);
      taken.ids.add(template.seed_id);
    }
    if (typeof template.name === "string") {
      check(errors, where + ".name", !taken.names.has(roomNameKey(template.name)), `the name "${template.name}" is already used`);
      taken.names.add(roomNameKey(template.name));
    }
  }
  if (errors.length) {
    console.error(errors.map((error) => "✗ " + error).join("\n"));
    console.error(`\n${errors.length} problem(s).`);
    process.exitCode = 1;
    return;
  }
  console.log(`✓ catalogue (${catalogue.templates.length} rooms) and ${proposals.length} proposal file(s) are valid.`);
}

// Node resolves symlinks for import.meta.url but keeps process.argv[1] as
// typed, so a symlinked bin shim or a checkout reached through a directory
// alias compared unequal here and the checker exited 0 without validating
// anything. Compare real paths instead, like mods/check.mjs does.
function isCliEntry(entryArg) {
  if (import.meta.main === true) return true;
  if (!entryArg || process.execArgv.some(arg => /^(?:-[ep]+|--eval|--print)(?:=|$)/.test(arg))) return false;
  const moduleUrl = new URL(import.meta.url);
  let entryPath = entryArg, entrySuffix = '';
  if (entryArg.startsWith('file:')) {
    try {
      const url = new URL(entryArg);
      entrySuffix = url.search + url.hash;
      entryPath = fileURLToPath(url);
    } catch { return false; }
  }
  if (moduleUrl.search + moduleUrl.hash !== entrySuffix) return false;
  const self = fileURLToPath(moduleUrl), entry = resolve(entryPath);
  try { return realpathSync(self) === realpathSync(entry); } catch { return self === entry; }
}
if (isCliEntry(process.argv[1])) await main();
