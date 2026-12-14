#!/usr/bin/env node
// Validate SPAWN mods. No dependencies.
//
//   node mods/check.mjs            # every mods/<id>/mod.json
//   node mods/check.mjs FILE...    # specific manifests
//
// v1 mods are data only. These rules mirror the schemas SPAWN enforces when a
// room installs a mod, so a mod that passes here can be accepted unchanged.
import { realpathSync } from "node:fs";
import { lstat, open, readdir, readFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const KINDS = ["caption-style", "clip-recipe"];
export const LICENSES = ["Apache-2.0", "MIT", "CC0-1.0", "CC-BY-4.0"];
const ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const COLOR = /^#[0-9A-Fa-f]{6}$/;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const SECRET = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/,
  /\bsk-[A-Za-z0-9_-]{20,}/,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bBearer\s+(?=[A-Za-z0-9._~+/=-]*\d)[A-Za-z0-9._~+/=-]{16,}/,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  /api[-_]?key=[A-Za-z0-9-]{16,}/i,
];

function exact(errors, at, value, keys) {
  if (!value || typeof value !== "object" || Array.isArray(value)) { errors.push(`${at}: must be an object`); return false; }
  for (const key of keys) if (!Object.hasOwn(value, key)) errors.push(`${at}: missing "${key}"`);
  for (const key of Object.keys(value)) if (!keys.includes(key)) errors.push(`${at}: unknown field "${key}"`);
  return true;
}
const int = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
const num = (v, min, max) => typeof v === "number" && Number.isFinite(v) && v >= min && v <= max;
function text(errors, at, value, max, { allowWordBreak = false } = {}) {
  if (typeof value !== "string" || !value.trim()) return errors.push(`${at}: must be non-empty text`);
  // A limit in characters counts code points, like backrooms/check.mjs and the
  // zod schemas SPAWN validates with: an emoji is one character, not two.
  if (Array.from(value).length > max) errors.push(`${at}: at most ${max} characters`);
  if (/[<>]/.test(value)) errors.push(`${at}: no markup`);
  // Name and description are catalogue display text, not prose: a control
  // character (NUL, BEL, a newline) has no place in them and can corrupt
  // or spoof the listing they are rendered into. The bidi embedding,
  // override and isolate controls (U+202A-U+202E, U+2066-U+2069) spoof it
  // too: "\u202Eyalp" displays as "play". Same set spawn-token's
  // validateText refuses.
  // U+2028/U+2029 are line/paragraph separators: they break the catalogue
  // listing onto a new line exactly like the newline refused above, so
  // "Neon\u2028Karaoke" must not pass as single-line display text.
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u.test(value)) errors.push(`${at}: no control characters`);
  // Zero-width format characters are invisible in the catalogue too, and
  // trim() removes neither U+200B nor U+2060, so a name of only those
  // passes the non-empty check above yet displays blank; U+FEFF likewise
  // lets distinct manifests render as the same name. (U+200C/U+200D stay
  // allowed: real scripts and emoji sequences need them.) Exception: in a
  // visible description, U+200B is a word-break hint for scripts written
  // without spaces (Thai, Myanmar, Khmer, Japanese; Unicode 23.2), so it
  // is permitted there if visible text remains.
  const zeroWidth = allowWordBreak ? /[\u2060\ufeff]/u : /[\u200b\u2060\ufeff]/u;
  if (zeroWidth.test(value) || (allowWordBreak && !value.replaceAll("\u200b", "").trim())) errors.push(`${at}: no zero-width characters`);
  // The allowed joiners (U+200C/U+200D) and other default-ignorable format
  // characters render as nothing on their own, as do the blank fillers
  // outside that property (U+2800 Braille blank, U+115F/U+3164/U+FFA0 Hangul fillers, U+FFF9-U+FFFB
  // interlinear annotation anchors and U+13430-U+1343F Egyptian hieroglyph format controls): a name or
  // description made only of them passes the non-empty check above yet displays blank in the catalogue. Strip them
  // from a validation copy only, so joiners inside visible text (Persian
  // and Arabic shaping, emoji sequences) keep working. Same rule as
  // protocol's knowledge-release label guard.
  // A combining mark (\p{M}) with no base character renders as nothing
  // either, so a name of only lone marks displays blank; stripping marks
  // from the validation copy leaves the base letters of real text (and
  // scripts whose vowel signs are marks) standing.
  if (!value.replace(/[\p{Default_Ignorable_Code_Point}\p{M}\u2800\u115f\u3164\uffa0\uFFF9-\uFFFB\u{13430}-\u{1343F}]/gu, "").trim())
    errors.push(`${at}: must contain visible text`);
  // A lone surrogate (JSON "\ud800") is not a Unicode scalar value: UTF-8
  // encoding writes it as U+FFFD, so the catalogue would display a different
  // name than the manifest was validated with, and distinct lone surrogates
  // would collide on the same replacement character.
  if (!value.isWellFormed()) errors.push(`${at}: no lone surrogates`);
  if (SECRET.some((p) => p.test(value))) errors.push(`${at}: looks like it contains a secret`);
}

function captionStyle(errors, at, c) {
  const keys = ["enabled", "font", "font_size", "text_color", "highlight_color", "outline_color", "outline_width", "shadow",
    "x_pct", "y_pct", "words_per_group", "uppercase", "animation", "animation_ms"];
  if (!exact(errors, at, c, keys)) return;
  const rule = (ok, field, message) => { if (!ok) errors.push(`${at}.${field}: ${message}`); };
  rule(typeof c.enabled === "boolean", "enabled", "true or false");
  rule(["sans", "condensed", "mono"].includes(c.font), "font", '"sans", "condensed" or "mono"');
  rule(int(c.font_size, 40, 112), "font_size", "a whole number from 40 to 112");
  for (const field of ["text_color", "highlight_color", "outline_color"])
    rule(typeof c[field] === "string" && COLOR.test(c[field]), field, 'a color like "#FF3EA5"');
  rule(int(c.outline_width, 0, 10), "outline_width", "a whole number from 0 to 10");
  rule(int(c.shadow, 0, 6), "shadow", "a whole number from 0 to 6");
  rule(num(c.x_pct, 10, 90), "x_pct", "from 10 to 90 (percent across)");
  rule(num(c.y_pct, 10, 90), "y_pct", "from 10 to 90 (percent down)");
  rule(int(c.words_per_group, 1, 4), "words_per_group", "a whole number from 1 to 4");
  rule(typeof c.uppercase === "boolean", "uppercase", "true or false");
  rule(["none", "pop", "fade", "rise"].includes(c.animation), "animation", '"none", "pop", "fade" or "rise"');
  rule(int(c.animation_ms, 80, 400), "animation_ms", "a whole number from 80 to 400");
}
function clipRecipe(errors, at, c) {
  if (!exact(errors, at, c, ["base", "clips"])) return;
  if (!["clip-one", "three-clips", "walkthrough"].includes(c.base)) errors.push(`${at}.base: "clip-one", "three-clips" or "walkthrough"`);
  // One recipe clip becomes one Creator clip node, and the pipeline caps clip
  // nodes at 4 (CREATOR_LIMITS.clips in protocol/src/api/creatorPipelineSchemas.ts).
  if (!Array.isArray(c.clips) || c.clips.length < 1 || c.clips.length > 4) return errors.push(`${at}.clips: 1 to 4 clips`);
  for (let i = 0; i < c.clips.length; i++) {
    const clip = c.clips[i];
    const where = `${at}.clips[${i}]`;
    if (!exact(errors, where, clip, ["length_ms", "aspect", "framing"])) continue;
    if (!int(clip.length_ms, 3000, 60000)) errors.push(`${where}.length_ms: a whole number of milliseconds from 3000 to 60000`);
    if (!["9:16", "1:1", "16:9"].includes(clip.aspect)) errors.push(`${where}.aspect: "9:16", "1:1" or "16:9"`);
    if (!["contain", "cover"].includes(clip.framing)) errors.push(`${where}.framing: "contain" or "cover"`);
  }
}

/** Parse a manifest, rejecting duplicate object keys at any depth.
 * JSON.parse keeps only the last duplicate, so a manifest carrying two
 * "kind" (or "id", or nested content) fields would be validated as the
 * second value while a reader that keeps the first sees a different mod. */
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

/** Validate one manifest object. Returns a list of problems (empty when valid). */
export function checkManifest(m, at = "mod.json") {
  const errors = [];
  if (!exact(errors, at, m, ["schema_version", "id", "version", "kind", "name", "description", "author", "license", "content"])) return errors;
  if (m.schema_version !== "spawn.mod.v1") errors.push(`${at}.schema_version: must be "spawn.mod.v1"`);
  if (typeof m.id !== "string" || !ID.test(m.id) || m.id.length > 64) errors.push(`${at}.id: lowercase letters, digits and single hyphens, at most 64 characters`);
  if (!int(m.version, 1, 10000)) errors.push(`${at}.version: a whole number from 1 to 10000`);
  if (!KINDS.includes(m.kind)) errors.push(`${at}.kind: one of ${KINDS.join(", ")}`);
  text(errors, `${at}.name`, m.name, 60);
  // U+2061-U+2064 carry meaning in mathematical prose but render invisibly
  // in a catalogue name, so "Neon\u2061Karaoke" would display as a different
  // name than the one validated. backrooms/check.mjs refuses them in room
  // names for the same reason; the description is prose and keeps them.
  if (typeof m.name === "string" && /[\u2061-\u2064]/u.test(m.name))
    errors.push(`${at}.name: no invisible mathematical operators`);
  // The same display-spoof applies to the other purely invisible format
  // characters with no shaping or bidi role in a name: U+00AD soft hyphen,
  // U+034F combining grapheme joiner, U+180E Mongolian vowel separator, U+13430-U+1343F
  // render as nothing inside visible text, so "Neon\u00adKaraoke" displays
  // as a different catalogue name than the one validated, and distinct
  // manifests collide on the same rendered name. (U+200C/U+200D stay
  // allowed above: real scripts and emoji sequences need them.)
  if (typeof m.name === "string" && /[\u00ad\u034f\u180e\u206a-\u206f\ufff9-\ufffb\u{13430}-\u{1343F}\u{e0001}\u{e0020}-\u{e007f}]/u.test(m.name))
    errors.push(`${at}.name: no invisible format characters`);
  text(errors, `${at}.description`, m.description, 200, { allowWordBreak: true });
  if (typeof m.author !== "string" || !/^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/.test(m.author)) errors.push(`${at}.author: your GitHub handle`);
  if (!LICENSES.includes(m.license)) errors.push(`${at}.license: one of ${LICENSES.join(", ")}`);
  if (m.kind === "caption-style") captionStyle(errors, `${at}.content`, m.content);
  if (m.kind === "clip-recipe") clipRecipe(errors, `${at}.content`, m.content);
  return errors;
}

// PNG chunk CRCs are the standard CRC-32 (polynomial 0xedb88320) over the
// chunk type and data, the same check the sibling PNG validator in
// protocol/spawn-backend/src/social/media-export.ts applies to every chunk.
const PNG_CRC_TABLE = Uint32Array.from({ length: 256 }, (_, initial) => {
  let value = initial;
  for (let bit = 0; bit < 8; bit++)
    value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});
function pngCrc32(bytes, state = 0xffffffff) {
  let crc = state;
  for (const byte of bytes) crc = PNG_CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return crc;
}
const pngCrc32Final = (state) => (state ^ 0xffffffff) >>> 0;

// The chunk type alone is not image data: a VP8L chunk must start with
// the 0x2f lossless signature byte, and a VP8 chunk must start with a
// keyframe header (frame-type bit clear, show_frame set, a defined
// version, a first-partition size inside the chunk, the 9d 01 2a start
// code, and non-zero 14-bit width/height -- the frame-tag fields the
// social media validator already requires). Anything else is a payload no WebP
// decoder can render, however well-formed the RIFF framing around it is.
function webpImageChunkOk(type, data, length) {
  // The VP8L header is 5 bytes: the 0x2f signature, 14-bit width-1 and
  // height-1, the alpha hint bit, and a 3-bit version that must be 0
  // (the top 3 bits of byte 4). A shorter payload names no image size,
  // and a nonzero version is an error every decoder must refuse, so
  // neither is image data.
  if (type === "VP8L")
    return length >= 5 && data.length >= 5 && data[0] === 0x2f && (data[4] & 0xe0) === 0;
  if (type !== "VP8 " || length < 10 || data.length < 10) return false;
  // Frame tag (RFC 6386 section 9.1): 1 bit frame type, 3 bits
  // version (0-3 defined), 1 bit show_frame, 19 bits first-partition
  // size. A hidden frame, a reserved version or a partition running
  // past the chunk is a bitstream libwebp refuses to decode.
  const tag = data[0] | (data[1] << 8) | (data[2] << 16);
  return (tag & 1) === 0 &&
    (tag & 0x10) !== 0 &&
    ((tag >>> 1) & 7) <= 3 &&
    tag >>> 5 <= length - 10 &&
    data[3] === 0x9d && data[4] === 0x01 && data[5] === 0x2a &&
    (data.readUInt16LE(6) & 0x3fff) > 0 &&
    (data.readUInt16LE(8) & 0x3fff) > 0;
}

async function manifests(errors) {
  const out = [];
  for (const entry of await readdir(here, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) {
      errors.push(`${entry.name}: symlinks are not allowed in mods/`);
      continue;
    }
    if (entry.isDirectory()) out.push(join(here, entry.name, "mod.json"));
    else if (entry.isFile() && entry.name.endsWith(".json"))
      errors.push(`${entry.name}: mod manifests belong in mods/<id>/mod.json, not directly in mods/`);
    else if (entry.isFile() && ["preview.png", "preview.webp"].includes(entry.name))
      errors.push(`${entry.name}: preview images belong in mods/<id>/, not directly in mods/`);
    // Any other regular file at the root is never collected either: a
    // "cover.png" preview under the wrong name, or a stray notes file,
    // would pass the scan without ever publishing or being checked.
    // Only the directory's own README and checker belong here, like
    // backrooms/check.mjs reports every non-proposal file. A FIFO,
    // socket or device is none of the above and is skipped the same way.
    else if (entry.isFile() && !["README.md", "check.mjs", "check.test.mjs"].includes(entry.name))
      errors.push(`${entry.name}: only mod folders, README.md and the checker belong in mods/`);
    else if (!entry.isFile())
      errors.push(`${entry.name}: only mod folders, README.md and the checker belong in mods/`);
  }
  return out.sort();
}
async function main() {
  const errors = [];
  const files = process.argv.length > 2 ? process.argv.slice(2) : await manifests(errors);
  const ids = new Set();
  for (const file of files) {
    const fullPath = resolve(file);
    const dir = dirname(fullPath);
    const at = relative(here, fullPath);
    if (basename(fullPath) !== "mod.json") {
      errors.push(`${at}: mod manifest must be named "mod.json"`);
      continue;
    }
    let stat;
    try { stat = await lstat(fullPath); } catch (error) { errors.push(`${at}: cannot read manifest (${error.message})`); continue; }
    if (stat.isSymbolicLink()) {
      errors.push(`${at}: symlinks are not allowed`);
      continue;
    }
    if (!stat.isFile()) {
      errors.push(`${at}: mod manifest must be a regular file`);
      continue;
    }
    // Every manifest field is bounded (name 60, description 200, fixed
    // content shapes; a real manifest is about a kilobyte), so refuse an
    // oversized file from its stat instead of reading, decoding and
    // parsing it whole. 64 KiB leaves generous room for formatting.
    if (stat.size > 65_536) {
      errors.push(`${at}: mod manifest must be at most 65536 bytes`);
      continue;
    }
    let manifest;
    // JSON text is UTF-8 (RFC 8259). A lossy decode would turn invalid bytes into U+FFFD and pass them.
    try { manifest = parseManifestJson(utf8.decode(await readFile(fullPath))); } catch (error) { errors.push(`${at}: not valid JSON (${error.message})`); continue; }
    errors.push(...checkManifest(manifest, at));
    // A non-object JSON value is already reported by checkManifest. The
    // field checks below assume an object and would throw on null/[]/42.
    if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) continue;
    if (typeof manifest.id === "string" && ID.test(manifest.id)) {
      if (basename(dir) !== manifest.id) errors.push(`${at}: the folder name must be the mod id "${manifest.id}"`);
      if (ids.has(manifest.id)) errors.push(`${at}: "${manifest.id}" is already used`);
      ids.add(manifest.id);
    }
    const entries = await readdir(dir, { withFileTypes: true });
    const previews = entries.filter(
      (entry) => entry.isFile() && ["preview.png", "preview.webp"].includes(entry.name),
    );
    if (previews.length > 1) errors.push(`${at}: v1 mods contain only one preview image`);
    for (const preview of previews) {
      // The extension is not evidence of an image: an empty or text file
      // named preview.png would publish as a broken catalogue preview. The
      // magic bytes alone are not evidence either: a file holding only the
      // 8-byte PNG signature (or the 12-byte RIFF/WEBP header) is a
      // truncated image no decoder can render, so require the first chunk
      // header too, and for PNG the closing IEND chunk at the end of file.
      let header = Buffer.alloc(0);
      let hasPngIdat = false;
  let pngChunkWalkEnd = -1;
      let hasPngPlte = false;
      let pngPlteCount = 0;
      let pngPlteLength = 0;
      let pngTrnsCount = 0;
      let pngTrnsLength = 0;
      let pngTrnsMisplaced = false;
      let pngPlteMisplaced = false;
      let pngBkgdCount = 0;
      let pngBkgdLength = 0;
      let pngBkgdIndex = 0;
      let pngBkgdMisplaced = false;
      let pngHistCount = 0;
      let pngHistLength = 0;
      let pngHistMisplaced = false;
      let hasPngDuplicateIhdr = false;
      let sawPngIdat = false;
      let pngIdatEnded = false;
      let hasPngSplitIdat = false;
      let hasPngBadChunkType = false;
      let pngPhysCount = 0;
      let pngPhysOk = true;
      let pngTimeCount = 0;
      let pngTimeOk = true;
      let pngOffsCount = 0;
      let pngOffsOk = true;
      let pngSterCount = 0;
      let pngSterOk = true;
      let hasPngBadProfileChunk = false;
      let hasPngBadCriticalCrc = false;
      let hasPngEarlyIend = false;
      const pngProfileChunkCounts = { iCCP: 0, sBIT: 0 };
      let hasPngBadTextChunk = false;
      const pngSuggestedPalettes = new Set();
      let hasWebpImageChunk = false;
      let hasBadWebpFrame = false;
      let tail = Buffer.alloc(0);
      let size = 0;
      try {
        const handle = await open(join(dir, preview.name), "r");
        try {
          size = (await handle.stat()).size;
          // Serve the header, tail and chunk-header reads below from one
          // sliding 64 KiB window. Awaiting an 8-byte file read per chunk
          // header made a 4.8 MB preview with 400,000 zero-length
          // ancillary chunks take over 5 s to check (one awaited syscall
          // per chunk), so a small contributor-supplied preview could
          // stall the checker and CI. The window slides on a jump over
          // chunk data, so a large preview is still never loaded whole,
          // and every read returns exactly the bytes the direct read did
          // (short at end of file).
          let windowStart = -1;
          let windowBytes = Buffer.alloc(0);
          const readAt = async (offset, length) => {
            if (offset < windowStart || offset + length > windowStart + windowBytes.length) {
              const want = Math.max(65_536, length);
              const buffer = Buffer.alloc(want);
              let filled = 0;
              while (filled < want) {
                const { bytesRead } = await handle.read(buffer, filled, want - filled, offset + filled);
                if (bytesRead === 0) break;
                filled += bytesRead;
              }
              windowStart = offset;
              windowBytes = buffer.subarray(0, filled);
            }
            return windowBytes.subarray(offset - windowStart, offset - windowStart + length);
          };
          header = await readAt(0, 33);
          if (size >= 12) tail = await readAt(size - 12, 12);
          // A PNG signature + IHDR + IEND carries no image data: require a
          // non-empty IDAT chunk before the closing IEND, walking chunk
          // headers from just after IHDR (offset 33) so ancillary chunks may
          // precede it.
          if (preview.name === "preview.png" && header.length >= 33) {
            let offset = 33;
            while (offset + 8 <= size - 12) {
              const chunk = await readAt(offset, 8);
              if (chunk.length < 8) break;
              const chunkLength = chunk.readUInt32BE(0); const chunkType = chunk.toString("ascii", 4, 8);
              // The complete chunk (header, declared data, CRC) must end
              // before the closing IEND; a truncated IDAT is not image data.
              if (offset + 12 + chunkLength > size - 12) {
                if (Object.hasOwn(pngProfileChunkCounts, chunkType)) hasPngBadProfileChunk = true;
                if (["tEXt", "zTXt", "iTXt", "sPLT"].includes(chunkType)) hasPngBadTextChunk = true;
                break;
              }
              // PNG chunk types are four ASCII letters, and the case of the
              // first letter is the ancillary bit: an unknown chunk with an
              // uppercase first letter is critical, and a decoder that does
              // not understand it must refuse the image, however valid the
              // IHDR, IDAT and IEND look. Unknown ancillary chunks
              // (lowercase first letter) may be skipped safely.
              if (!/^[A-Za-z]{4}$/.test(chunkType) ||
                  (/^[A-Z]/.test(chunkType) &&
                    !["IHDR", "PLTE", "IDAT", "IEND"].includes(chunkType))) {
                hasPngBadChunkType = true;
              }
              // IEND ends the PNG datastream: an IDAT after it is outside
              // the image, so it cannot supply the image data required
              // above, however the file ends.
              if (chunkType === "IEND") { if (offset !== size - 12) hasPngEarlyIend = true; break; }
              // PLTE and IDAT are critical chunks like IHDR: a stored CRC
              // that disagrees with the type+data is one a decoder must
              // refuse, so verify it (in window-sized slices, never loading
              // a large IDAT whole) instead of publishing a corrupt preview.
              // Ancillary chunk CRCs stay unverified, as before.
              if (chunkType === "PLTE" || chunkType === "IDAT") {
                let crc = pngCrc32(chunk.subarray(4, 8));
                for (let done = 0; done < chunkLength; done += 65_536) {
                  const slice = await readAt(offset + 8 + done, Math.min(65_536, chunkLength - done));
                  if (slice.length === 0) { hasPngBadCriticalCrc = true; break; }
                  crc = pngCrc32(slice, crc);
                }
                const stored = await readAt(offset + 8 + chunkLength, 4);
                if (stored.length < 4 || pngCrc32Final(crc) !== stored.readUInt32BE(0))
                  hasPngBadCriticalCrc = true;
              }
              // Indexed color (type 3) is meaningless without its palette:
              // PLTE must precede IDAT, hold whole RGB triples, and name at
              // most 256 entries.
          // tRNS must follow PLTE, so a PLTE after tRNS misplaces it.
              // PNG allows exactly one IHDR, as the first chunk (already
              // checked above): a second one anywhere before the closing
              // IEND, before or after IDAT, is not a renderable preview.
              // Keep walking past IDAT so a duplicate after it is seen too.
              if (chunkType === "IHDR") {
                hasPngDuplicateIhdr = true;
              }
              if (chunkType === "PLTE") {
                // PNG allows at most one PLTE chunk (and it must precede the
                // first IDAT), forbids it for color types 0 and 4, and caps
                // its entries at 2^bitDepth for indexed color type 3; record
                // every PLTE so the isPng conjunction below can refuse a
                // palette that contradicts the IHDR instead of only noting a
                // well-sized one.
                pngPlteCount += 1;
                pngPlteLength = chunkLength;
                if (pngTrnsCount > 0) pngTrnsMisplaced = true;
                if (hasPngIdat || sawPngIdat || pngBkgdCount > 0 || pngHistCount > 0) pngPlteMisplaced = true;
                if (!hasPngIdat && chunkLength > 0 && chunkLength % 3 === 0 && chunkLength <= 768) {
                  hasPngPlte = true;
                }
              }
              if (chunkType === "tRNS") {
                // PNG allows at most one tRNS, after PLTE and before IDAT.
                // Its length is fixed by color type (checked below), so
                // record every one instead of only noting a well-sized one.
                pngTrnsCount += 1;
                pngTrnsLength = chunkLength;
                if (sawPngIdat) pngTrnsMisplaced = true;
              }
              // bKGD and hIST describe the palette, so either after IDAT is
              // misplaced (a PLTE after either is marked misplaced above);
              // their lengths are checked against the palette and colour
              // type in the isPng conjunction below.
              if (chunkType === "bKGD") {
                pngBkgdCount += 1;
                pngBkgdLength = chunkLength;
                pngBkgdIndex = chunkLength > 0 ? (await readAt(offset + 8, 1))[0] ?? 0 : 0;
                if (hasPngIdat || sawPngIdat) pngBkgdMisplaced = true;
              }
              if (chunkType === "hIST") {
                pngHistCount += 1;
                pngHistLength = chunkLength;
                if (hasPngIdat || sawPngIdat) pngHistMisplaced = true;
              }
              // pHYs and tIME are singletons. pHYs (9 bytes: two pixel counts
              // and a unit byte, 0 or 1) must precede IDAT; tIME (7 bytes) may
              // sit either side of IDAT, but its fields must be a real time.
              if (chunkType === "pHYs") {
                pngPhysCount += 1;
                if (hasPngIdat || sawPngIdat || chunkLength !== 9) pngPhysOk = false;
                else {
                  const data = await readAt(offset + 8, 9);
                  if (data.length < 9 || data[8] > 1) pngPhysOk = false;
                }
              }
              if (chunkType === "tIME") {
                pngTimeCount += 1;
                if (chunkLength !== 7) pngTimeOk = false;
                else {
                  const data = await readAt(offset + 8, 7);
                  if (
                    data.length < 7 ||
                    data[2] < 1 || data[2] > 12 ||
                    data[3] < 1 || data[3] > 31 ||
                    data[4] > 23 || data[5] > 59 || data[6] > 60
                  )
                    pngTimeOk = false;
                }
              }
              if (chunkType === "oFFs") {
                pngOffsCount += 1;
                if (hasPngIdat || sawPngIdat || chunkLength !== 9) pngOffsOk = false;
                else {
                  const data = await readAt(offset + 8, 9);
                  if (data.length < 9 || data[8] > 1) pngOffsOk = false;
                }
              }
              if (chunkType === "sTER") {
                pngSterCount += 1;
                if (hasPngIdat || sawPngIdat || chunkLength !== 1) pngSterOk = false;
                else {
                  const data = await readAt(offset + 8, 1);
                  if (data.length < 1 || data[0] > 1) pngSterOk = false;
                }
              }
              if (Object.hasOwn(pngProfileChunkCounts, chunkType)) {
                pngProfileChunkCounts[chunkType] += 1;
                const data = await readAt(offset + 8, Math.min(chunkLength, 82));
                const sbitLength = { 0: 1, 2: 3, 3: 3, 4: 2, 6: 4 }[header[25]];
                const iccpNameEnd = data.indexOf(0);
                const iccpOk =
                  chunkType !== "iCCP" ||
                  (iccpNameEnd >= 1 &&
                    iccpNameEnd <= 79 &&
                    chunkLength > iccpNameEnd + 2 &&
                    data[iccpNameEnd + 1] === 0 &&
                    [...data.subarray(0, iccpNameEnd)].every(
                      (b, i, a) =>
                        (b >= 32 && b <= 126 || b >= 161) &&
                        !(b === 32 && (i === 0 || i === a.length - 1 || a[i - 1] === 32)),
                    ));
                const sbitOk =
                  chunkType !== "sBIT" ||
                  (chunkLength === sbitLength &&
                    [...data].every((b) => b >= 1 && b <= (header[25] === 3 ? 8 : header[24])));
                if (
                  pngProfileChunkCounts[chunkType] > 1 ||
                  pngPlteCount > 0 ||
                  hasPngIdat ||
                  sawPngIdat ||
                  !iccpOk ||
                  !sbitOk
                )
                  hasPngBadProfileChunk = true;
              }
              if (["tEXt", "zTXt", "iTXt", "sPLT"].includes(chunkType)) {
                // Text chunks and sPLT (ISO/IEC 15948) open with a 1-79
                // byte printable Latin-1 keyword (the palette name for
                // sPLT): no leading, trailing or consecutive spaces, then
                // a null separator. The sibling PNG validator in
                // protocol/spawn-backend/src/social/media-export.ts refuses
                // malformed ones, so a preview whose zTXt names a
                // compression method no decoder can inflate, or whose
                // sPLT entries are ragged, must not publish as valid here
                // either. Read the keyword from the first 80 bytes; a
                // separator past that is an over-long keyword.
                const head = await readAt(offset + 8, Math.min(chunkLength, 80));
                const separator = head.indexOf(0);
                const keyword = separator === -1 ? head : head.subarray(0, separator);
                let textOk =
                  separator >= 1 &&
                  separator <= 79 &&
                  [...keyword].every((byte) => (byte >= 32 && byte <= 126) || byte >= 161) &&
                  keyword[0] !== 32 &&
                  keyword[keyword.length - 1] !== 32 &&
                  ![...keyword].some((byte, i) => byte === 32 && keyword[i + 1] === 32);
                const body = offset + 8 + separator + 1;
                const bodyLength = chunkLength - separator - 1;
                if (textOk && chunkType === "zTXt") {
                  // One compression-method byte (0 = deflate) and text.
                  const method = bodyLength > 0 ? (await readAt(body, 1))[0] : undefined;
                  textOk = bodyLength >= 2 && method === 0;
                } else if (textOk && chunkType === "iTXt") {
                  // Compression flag (0/1), compression method (0), a
                  // null-terminated language tag, a null-terminated UTF-8
                  // translated keyword, then UTF-8 text (compressed text
                  // is DEFLATE data and cannot be UTF-8-checked directly).
                  // Scan in slices so a large iTXt is never loaded whole.
                  const decoder = new TextDecoder("utf-8", { fatal: true });
                  let stage = 0;
                  let flag = -1;
                  textOk = bodyLength >= 2;
                  for (let done = 0; textOk && done < bodyLength; done += 65_536) {
                    const slice = await readAt(body + done, Math.min(65_536, bodyLength - done));
                    if (slice.length === 0) { textOk = false; break; }
                    let at = 0;
                    if (stage === 0) {
                      flag = slice[0];
                      textOk = flag <= 1 && slice[1] === 0;
                      stage = 1;
                      at = 2;
                      if (!textOk) break;
                    }
                    while (textOk && at < slice.length && stage < 3) {
                      const nul = slice.indexOf(0, at);
                      const end = nul === -1 ? slice.length : nul;
                      if (stage === 2) {
                        try { decoder.decode(slice.subarray(at, end), { stream: nul === -1 }); }
                        catch { textOk = false; break; }
                      }
                      if (nul === -1) at = slice.length;
                      else { stage += 1; at = nul + 1; }
                    }
                    if (textOk && stage === 3 && flag === 0 && at < slice.length) {
                      try { decoder.decode(slice.subarray(at), { stream: done + slice.length < bodyLength }); }
                      catch { textOk = false; }
                    }
                  }
                  textOk = textOk && stage === 3;
                } else if (textOk && chunkType === "sPLT") {
                  // A suggested palette precedes IDAT, its name is unique
                  // among sPLT chunks, and the entries after the 8/16
                  // sample-depth byte are whole 6-byte (8-bit) or 10-byte
                  // (16-bit) RGBA+frequency records.
                  const depth = bodyLength > 0 ? (await readAt(body, 1))[0] : 0;
                  const entry = depth === 8 ? 6 : depth === 16 ? 10 : 0;
                  const name = keyword.toString("latin1");
                  textOk =
                    !sawPngIdat &&
                    entry > 0 &&
                    bodyLength - 1 >= entry &&
                    (bodyLength - 1) % entry === 0 &&
                    !pngSuggestedPalettes.has(name);
                  if (textOk) pngSuggestedPalettes.add(name);
                }
                if (!textOk) hasPngBadTextChunk = true;
              }
              if (chunkType === "IDAT") {
                if (pngIdatEnded) hasPngSplitIdat = true;
                sawPngIdat = true;
                if (chunkLength > 0) hasPngIdat = true;
              } else if (sawPngIdat) {
                pngIdatEnded = true;
              }
              offset += 12 + chunkLength;
            }
        pngChunkWalkEnd = offset;
          }
          // A lone VP8X canvas header carries no image data: walk the
          // subchunks after it (RIFF chunks pad to even sizes) and require
          // a VP8/VP8L image chunk with in-bounds, non-zero data. In an
          // animated WebP the image chunk is not at the top level: it sits
          // inside an ANMF frame chunk, after the 16-byte frame header
          // (and an optional ALPH subchunk), so descend into ANMF too.
          // The VP8X payload is exactly 10 bytes (flags, reserved bytes
          // and the canvas size); a chunk naming any other length is not
          // a VP8X header a decoder can read, whatever follows it.
          // Frame data only counts for an animated image, though: RFC 9649
          // requires the VP8X Animation flag and an ANIM chunk (the
          // 6-byte background colour + loop count) before the frames.
          // With the flag clear a decoder ignores ANIM/ANMF, so a still
          // image whose only image data sits in ANMF renders nothing.
          if (
            preview.name === "preview.webp" &&
            header.length >= 20 &&
            header.toString("ascii", 12, 16) === "VP8X" &&
            header.readUInt32LE(16) === 10
          ) {
            const vp8xLength = header.readUInt32LE(16);
            const animationFlag = (header[20] & 0x02) !== 0;
            let sawAnim = false;
            let offset = 20 + vp8xLength + (vp8xLength % 2);
            while (offset + 8 <= size) {
              const chunk = await readAt(offset, 8);
              if (chunk.length < 8) break;
              const chunkLength = chunk.readUInt32LE(4);
              if (offset + 8 + chunkLength > size) break;
              const chunkType = chunk.toString("ascii", 0, 4);
              if (["VP8 ", "VP8L"].includes(chunkType)) {
                const head = await readAt(offset + 8, Math.min(10, chunkLength));
                if (webpImageChunkOk(chunkType, head, chunkLength))
                  hasWebpImageChunk = true;
              }
              if (chunkType === "ANIM" && chunkLength === 6) sawAnim = true;
              // Finish the frame walk: every ANMF frame in an animation
              // must carry a valid image subchunk, so a lossy frame
              // after an accepted VP8L/VP8 frame still gets its VP8
              // frame-tag check. Per-frame validity stays separate
              // from the file-wide image flag -- one good frame does
              // not excuse a later frame no decoder can render.
              if (chunkType === "ANMF" && animationFlag && sawAnim) {
                let frameOk = false;
                if (chunkLength >= 16) {
                  const frameEnd = offset + 8 + chunkLength;
                  let subOffset = offset + 8 + 16;
                  while (subOffset + 8 <= frameEnd) {
                    const subChunk = await readAt(subOffset, 8);
                    if (subChunk.length < 8) break;
                    const subLength = subChunk.readUInt32LE(4);
                    if (subOffset + 8 + subLength > frameEnd) break;
                    const subType = subChunk.toString("ascii", 0, 4);
                    if (["VP8 ", "VP8L"].includes(subType)) {
                      const head = await readAt(subOffset + 8, Math.min(10, subLength));
                      if (webpImageChunkOk(subType, head, subLength)) frameOk = true;
                      else {
                        frameOk = false;
                        hasBadWebpFrame = true;
                      }
                    }
                    subOffset += 8 + subLength + (subLength % 2);
                  }
                }
                if (frameOk) hasWebpImageChunk = true;
                else hasBadWebpFrame = true;
              }
              offset += 8 + chunkLength + (chunkLength % 2);
            }
          }
        } finally { await handle.close(); }
      } catch (error) {
        errors.push(`${relative(here, join(dir, preview.name))}: cannot read preview image (${error.message})`);
        continue;
      }
      // The IHDR fields after the dimensions are not free bytes either: the
      // PNG spec defines color types 0/2/3/4/6 with specific bit depths per
      // type, compression and filter methods 0 only, and interlace 0 or 1.
      // A preview naming e.g. color type 1, or bit depth 4 for truecolor
      // with alpha, is a file no decoder can render, however plausible its
      // signature, IDAT and IEND look. The chunk CRC closing the IHDR
      // (bytes 29-32, over the type and data at bytes 12-28) is checked
      // for the same reason: a CRC error in the critical IHDR chunk is
      // one a PNG decoder must refuse, so a preview whose stored CRC
      // disagrees with its type+data would publish broken. The other
      // critical chunks (PLTE, IDAT) get the same check in the walk
      // above; ancillary chunk CRCs stay unverified, as before.
      const pngBitDepths = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
      const isPng = preview.name === "preview.png" && header.length >= 33 &&
        header.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) &&
        header.readUInt32BE(8) === 13 && header.toString("ascii", 12, 16) === "IHDR" &&
        pngCrc32Final(pngCrc32(header.subarray(12, 29))) === header.readUInt32BE(29) &&
        hasPngIdat && pngChunkWalkEnd === size - 12 && !hasPngDuplicateIhdr && !hasPngSplitIdat && !hasPngBadChunkType && !hasPngBadProfileChunk && !hasPngBadCriticalCrc && !hasPngEarlyIend && !hasPngBadTextChunk &&
        pngPhysCount <= 1 &&
        pngPhysOk &&
        pngTimeCount <= 1 &&
        pngTimeOk &&
        pngOffsCount <= 1 &&
        pngOffsOk &&
        pngSterCount <= 1 &&
        pngSterOk &&
        (header[25] !== 3 || hasPngPlte) &&
        !pngPlteMisplaced &&
          !pngBkgdMisplaced &&
          !pngHistMisplaced &&
          pngBkgdCount <= 1 &&
          (pngBkgdCount === 0 ||
            (header[25] === 3
              ? pngBkgdLength === 1 && pngBkgdIndex < pngPlteLength / 3
              : pngBkgdLength === (header[25] === 0 || header[25] === 4 ? 2 : 6))) &&
          pngHistCount <= 1 &&
          (pngHistCount === 0 || (pngPlteCount === 1 && pngHistLength === (pngPlteLength / 3) * 2)) &&
          pngPlteCount <= 1 &&
        (pngPlteCount === 0 ||
          (pngPlteLength > 0 &&
            pngPlteLength % 3 === 0 &&
            pngPlteLength <= 768 &&
            header[25] !== 0 &&
            header[25] !== 4 &&
            (header[25] !== 3 || pngPlteLength / 3 <= 2 ** header[24]))) &&
        pngTrnsCount <= 1 &&
        !pngTrnsMisplaced &&
        (pngTrnsCount === 0 ||
          (header[25] === 0 && pngTrnsLength === 2) ||
          (header[25] === 2 && pngTrnsLength === 6) ||
          (header[25] === 3 &&
            pngTrnsLength >= 1 &&
            pngTrnsLength <= pngPlteLength / 3)) &&
        header.readUInt32BE(16) > 0 && header.readUInt32BE(16) < 0x80000000 &&
        header.readUInt32BE(20) > 0 && header.readUInt32BE(20) < 0x80000000 &&
        (pngBitDepths[header[25]] ?? []).includes(header[24]) &&
        header[26] === 0 && header[27] === 0 && header[28] <= 1 &&
        tail.equals(Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]));
      // A 16-byte RIFF/WEBP/VP8 header has no chunk-size field or image data.
      const isWebp = preview.name === "preview.webp" && header.length >= 20 &&
        header.toString("ascii", 0, 4) === "RIFF" && header.toString("ascii", 8, 12) === "WEBP" &&
        header.readUInt32LE(4) === size - 8 &&
        header.readUInt32LE(16) > 0 &&
        20 + header.readUInt32LE(16) <= size &&
        (webpImageChunkOk(header.toString("ascii", 12, 16), header.subarray(20), header.readUInt32LE(16)) ||
          // The VP8X payload is fixed by the WebP spec at exactly 10 bytes
          // (flags, reserved, canvas width-1 and height-1): a shorter chunk
          // carries no canvas size and a longer one is not a VP8X header a
          // decoder accepts, however valid the image chunk after it is.
          (header.toString("ascii", 12, 16) === "VP8X" && header.readUInt32LE(16) === 10 && hasWebpImageChunk && !hasBadWebpFrame));
      if (!isPng && !isWebp)
        errors.push(`${relative(here, join(dir, preview.name))}: preview image must be a ${preview.name.endsWith(".png") ? "PNG" : "WebP"} file`);
    }
    for (const entry of entries)
      if (!entry.isFile() || !["mod.json", "preview.png", "preview.webp"].includes(entry.name))
        errors.push(`${relative(here, join(dir, entry.name))}: v1 mods contain only mod.json and an optional preview image`);
  }
  if (errors.length) {
    console.error(errors.map((e) => "✗ " + e).join("\n") + `\n\n${errors.length} problem(s).`);
    process.exitCode = 1;
    return;
  }
  console.log(`✓ ${files.length} mod(s) are valid.`);
}
function isCliEntry(entryArg = process.argv[1]) {
  // Only a true main short-circuits: a preloaded module keeps main === false when Node then
  // runs it as the entry point, so false must fall through to the realpath comparison.
  // An inline (-e) caller naming this file must not trigger the CLI body.
  if (typeof import.meta.main === "boolean" && import.meta.main) return true;
  if (!entryArg || process.execArgv.some((arg) => /^(?:-[ep]+|--eval|--print)(?:=|$)/.test(arg))) return false;
  // A --entry-url entry arrives as a file: URL, not a filesystem path.
  let entryPath = entryArg;
  if (entryPath.startsWith("file:")) {
    try { entryPath = fileURLToPath(entryPath); } catch { return false; }
  }
  const self = fileURLToPath(import.meta.url);
  const entry = resolve(entryPath);
  try {
    return realpathSync(self) === realpathSync(entry);
  } catch {
    return self === entry;
  }
}
if (isCliEntry()) await main();   
