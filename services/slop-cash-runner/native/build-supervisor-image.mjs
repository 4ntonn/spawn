import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

async function main(args) {
  if (args.length !== 3 || !["--check", "--build"].includes(args[0]))
    throw new Error("usage: build-supervisor-image.mjs --check|--build APPROVED_BASE@sha256:DIGEST OUTPUT_TAG");
  const [mode, base, tag] = args;
  if (base.length > 1024 || !/^[a-z0-9][a-z0-9._:/-]*@sha256:[a-f0-9]{64}$/.test(base))
    throw new Error("SLOP_CASH_IMAGE_PIN_REQUIRED");
  if (!/^[a-z0-9][a-z0-9._:/-]{0,254}$/.test(tag))
    throw new Error("SLOP_CASH_IMAGE_TAG");
  const context = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const recipe = resolve(context, "Dockerfile.supervisor");
  const plan = {
    schema_version: "spawn.slop-cash.supervisor-image-build.v1",
    base_image: base,
    output_tag: tag,
    recipe_sha256: "sha256:" + createHash("sha256").update(await readFile(recipe)).digest("hex"),
    build_network: "none",
    dependency_bundle: "external_readonly_mount",
    installation_module: "external_required",
    approved_base_evidence_verified: false,
    execution_qualified: false,
    image_built: false,
    image_id: null,
  };
  if (mode === "--build") {
    await new Promise((fulfill, reject) => {
      const child = spawn("docker", ["build", "--network=none", "--file", recipe,
        "--build-arg", "BASE_IMAGE=" + base, "--tag", tag, context], { stdio: "inherit" });
      child.once("error", reject);
      child.once("exit", (code) => code === 0 ? fulfill() : reject(new Error("SLOP_CASH_IMAGE_BUILD_FAILED")));
    });
    const result = await promisify(execFile)("docker", ["image", "inspect", "--format", "{{.Id}}", tag],
      { encoding: "utf8", maxBuffer: 1024 * 1024 });
    const id = result.stdout.trim();
    if (!/^sha256:[a-f0-9]{64}$/.test(id)) throw new Error("SLOP_CASH_IMAGE_ID");
    plan.image_built = true;
    plan.image_id = id;
  }
  process.stdout.write(JSON.stringify(plan) + "\n");
}

await main(process.argv.slice(2)).catch((error) => {
  process.stderr.write(error instanceof Error ? error.message + "\n" : "SLOP_CASH_IMAGE_BUILD_FAILED\n");
  process.exitCode = 1;
});
