import { realpathSync } from "node:fs";
import { cp, lstat, mkdir, readFile, readdir, readlink, writeFile } from "node:fs/promises";
import { dirname, join, parse, resolve, relative, isAbsolute, sep } from "node:path";
import { fileURLToPath } from "node:url";

const template = resolve(dirname(fileURLToPath(import.meta.url)), "spawn");
// Only the platform separator splits a path into segments. On POSIX a
// backslash is an ordinary filename character, so splitting on it would
// invent `..` segments the OS never sees: `<template>/sub\..\..\evil` is a
// single directory inside the template, not a path escaping it, and must
// not canonicalize to somewhere outside.
const SEGMENT_SEPARATOR = sep === "\\" ? /[\\/]+/ : /\/+/;
export function registeredAppMapping(appId) {
  // OpenAI displays the registered app's technical ID with a `plugin_` prefix
  // (the browser URL shows `plugin_asdk_app_...`); the canonical ID stored in
  // .app.json is the bare `asdk_app_...` form the reference plugins use.
  const canonical =
    typeof appId === "string" && appId.startsWith("plugin_")
      ? appId.slice("plugin_".length)
      : appId;
  if (typeof canonical !== "string" || !/^asdk_app_[a-f0-9]{32}$/.test(canonical))
    throw new Error(
      "Use the verified canonical asdk_app ID from the intended SPAWN registration, not a link or plugin ID",
    );
  return { apps: { spawn: { id: canonical } } };
}

/**
 * Resolve symlinks component-by-component left-to-right (matching OS path
 * lookup) and retain any not-yet-created suffix. Expanding symlinks before
 * collapsing `..` prevents a `symlink/..` sequence in the input path or in a
 * dangling symlink target from resolving lexically to a different directory.
 */
async function canonicalPath(inputPath) {
  const MAX_SYMLINK_HOPS = 40;
  const raw = isAbsolute(inputPath)
    ? inputPath
    : `${process.cwd()}${sep}${inputPath}`;
  const parsedRoot = parse(raw).root;
  const queue = raw
    .slice(parsedRoot.length)
    .split(SEGMENT_SEPARATOR)
    .filter((segment) => segment.length > 0 && segment !== ".");
  let current = parsedRoot;
  let hops = 0;

  while (queue.length > 0) {
    const segment = queue.shift();
    if (segment === "..") {
      current = dirname(current);
      continue;
    }
    const next = join(current, segment);
    let linkStat = null;
    try {
      linkStat = await lstat(next);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (linkStat?.isSymbolicLink()) {
      if (++hops > MAX_SYMLINK_HOPS) {
        throw Object.assign(
          new Error("Too many symbolic links while resolving output path"),
          { code: "ELOOP" },
        );
      }
      const linkTarget = await readlink(next);
      const targetRoot = parse(linkTarget).root;
      const targetSegments = linkTarget
        .slice(targetRoot.length)
        .split(SEGMENT_SEPARATOR)
        .filter((part) => part.length > 0 && part !== ".");
      if (targetRoot) {
        current = targetRoot;
      }
      queue.unshift(...targetSegments);
      continue;
    }
    current = next;
  }
  return resolve(current);
}

export function isOutsideTemplate(
  templateDir,
  outputDir,
  pathOps = { relative, isAbsolute, sep },
) {
  // APFS and NTFS are case-insensitive, and APFS is also
  // normalization-insensitive, while canonicalPath retains the typed casing
  // of existing components. A case- or normalization-variant spelling of
  // the template directory is therefore the same directory there, and a
  // lexical relative() would read an output inside it as outside, letting
  // the template be copied into itself. Fold both sides before comparing;
  // on a case-sensitive filesystem this only refuses an output that differs
  // from a template ancestor by casing or normalization alone.
  // toLowerCase() alone is not simple case folding: ς, µ and ſ lowercase to
  // themselves while a case-insensitive filesystem equates them with Σ, Μ
  // and S, so fold those three onto σ, μ and s explicitly.
  const fold = (path) =>
    path
      .normalize("NFC")
      .toLowerCase()
      .replaceAll("\u03c2", "\u03c3")
      .replaceAll("\u00b5", "\u03bc")
      .replaceAll("\u017f", "s");
  const relation = pathOps.relative(fold(templateDir), fold(outputDir));
  return Boolean(
    relation &&
      (relation === ".." ||
        relation.startsWith(`..${pathOps.sep}`) ||
        pathOps.isAbsolute(relation)),
  );
}


/**
 * The template is copied with cp, which preserves symlinks as symlinks, and
 * the packaged manifest is then rewritten in place. A symlinked template
 * file would therefore be read from — and overwritten at — its target
 * outside the package, breaking the "never overwrite user files" promise
 * the output guards enforce. Refuse any symlink or non-regular entry in
 * the template before copying.
 */
async function assertTemplateHasNoLinks(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink())
      throw new Error(`Template must not contain symlinks: ${join(dir, entry.name)}`);
    if (entry.isDirectory()) await assertTemplateHasNoLinks(join(dir, entry.name));
    else if (!entry.isFile())
      throw new Error(`Template must contain only regular files: ${join(dir, entry.name)}`);
  }
}

/** Package only: does not install, register, authenticate or change host settings. */
export async function prepareRegistered(appId, outputDirectory) {
  const mapping = registeredAppMapping(appId);
  if (typeof outputDirectory !== "string" || !outputDirectory.trim())
    throw new Error("Output directory must be a non-empty path");
  const output = resolve(outputDirectory);
  const canonicalTemplate = await canonicalPath(template);
  const canonicalLogicalOutput = await canonicalPath(output);
  const canonicalPhysicalOutput = await canonicalPath(outputDirectory);
  if (
    !isOutsideTemplate(canonicalTemplate, canonicalLogicalOutput) ||
    !isOutsideTemplate(canonicalTemplate, canonicalPhysicalOutput)
  )
    throw new Error("Output must be outside the template");
  await assertTemplateHasNoLinks(template);
  await mkdir(dirname(output), { recursive: true });
  await mkdir(output); // Fail if it already exists. Never overwrite user files.
  await cp(template, output, { recursive: true });
  const path = resolve(output, ".codex-plugin/plugin.json");
  const manifest = JSON.parse(await readFile(path, "utf8"));
  manifest.apps = "./.app.json";
  await writeFile(path, JSON.stringify(manifest, null, 2) + "\n");
  await writeFile(
    resolve(output, ".app.json"),
    JSON.stringify(mapping, null, 2) + "\n",
  );
  return {
    status: "packaged_not_installed",
    format: "codex-compatibility",
    installed: false,
  };
}

function isCliEntry(entryArg = process.argv[1]) {
  // Only a true main short-circuits: a preloaded module keeps main === false when Node then
  // runs it as the entry point, so false must fall through to the realpath comparison.
  // An inline (-e) caller naming this file must not trigger the CLI body.
  if (typeof import.meta.main === "boolean" && import.meta.main) return true;
  if (!entryArg || process.execArgv.some((arg) => /^(?:-[ep]+|--eval|--print)(?:=|$)/.test(arg))) return false;
  // A --entry-url entry arrives as a file: URL, not a filesystem path.
  // fileURLToPath drops the query/hash, but a suffixed instance
  // (prepare-registered.mjs?v=2) is a different module from the plain entry
  // instance, so compare suffixes too or both instances run the CLI body
  // and the second fails with EEXIST after the first packaged successfully.
  // Node drops empty delimiters, so a bare "?" or "#" still matches the
  // plain module. Mirrors isCliEntry in connectors/check-connector.mjs.
  const moduleUrl = new URL(import.meta.url);
  let entryPath = entryArg;
  let entrySuffix = "";
  if (entryPath.startsWith("file:")) {
    try {
      const url = new URL(entryPath);
      entrySuffix = url.search + url.hash;
      entryPath = fileURLToPath(url);
    } catch { return false; }
  }
  if (moduleUrl.search + moduleUrl.hash !== entrySuffix) return false;
  const self = fileURLToPath(moduleUrl);
  const entry = resolve(entryPath);
  try {
    return realpathSync(self) === realpathSync(entry);
  } catch {
    return self === entry;
  }
}

if (isCliEntry()) {
  try {
    if (process.argv.length !== 4)
      throw new Error(
        "Usage: node connectors/openai/prepare-registered.mjs VERIFIED_CANONICAL_APP_ID NEW_OUTPUT_DIRECTORY",
      );
    console.log(
      JSON.stringify(await prepareRegistered(process.argv[2], process.argv[3])),
    );
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
