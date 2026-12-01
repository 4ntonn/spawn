import { readFile } from "node:fs/promises";
import { materializePreparedSource } from "../src/source-materializer.ts";

const result = await materializePreparedSource({
  manifest: JSON.parse(await readFile(process.env.SLOP_CASH_MATERIALIZER_MANIFEST_PATH, "utf8")),
  source: {
    archive: await readFile(process.env.SLOP_CASH_SOURCE_ARCHIVE_PATH),
    files_manifest: await readFile(process.env.SLOP_CASH_MATERIALIZER_FILES_PATH),
  },
  destinationParent: process.env.SLOP_CASH_MATERIALIZER_DESTINATION,
  signal: new AbortController().signal,
});
process.stdout.write(JSON.stringify({ directory: result.directory, execution_admitted: result.execution_admitted }));
