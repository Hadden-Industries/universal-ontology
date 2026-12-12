import { realpath } from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  relative,
  resolve,
  sep,
} from "node:path";
import { fileURLToPath } from "node:url";

export const LOCAL_ONTOLOGY_QUERY_ARTIFACT_ROOT = "query-artifacts/v1";
const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));

async function resolveExistingAncestor(path) {
  try {
    return await realpath(path);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    const parent = dirname(path);
    if (parent === path) throw error;
    return resolve(await resolveExistingAncestor(parent), basename(path));
  }
}

function contains(parent, child) {
  const path = relative(parent, child);
  return (
    path === "" ||
    (!isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`))
  );
}

async function assertSeparateTrees(
  outputDirectory,
  protectedDirectory,
  message,
) {
  const [output, protectedRoot] = await Promise.all([
    resolveExistingAncestor(resolve(outputDirectory)),
    resolveExistingAncestor(resolve(protectedDirectory)),
  ]);
  if (contains(protectedRoot, output) || contains(output, protectedRoot))
    throw new Error(message);
}

/** Refuse local publication into the public tree, including existing aliases.
 * Resolve missing suffixes through their existing ancestor before any writes.
 * Native directory aliases resolve through realpath; file hard links are never
 * overwritten by the immutable writer or the atomic discovery replacement.
 */
export async function assertLocalOntologyQueryDestination({
  outputDirectory,
  repositoryRoot: root = repositoryRoot,
}) {
  await assertSeparateTrees(
    outputDirectory,
    resolve(root, "dist"),
    "Local query output must be separate from the public dist tree.",
  );
}

/** Website overrides must preserve the repository's enriched local tree. */
export async function assertPublicOntologyOutputDestination({
  outputDirectory,
  repositoryRoot: root = repositoryRoot,
}) {
  await assertSeparateTrees(
    outputDirectory,
    resolve(root, LOCAL_ONTOLOGY_QUERY_ARTIFACT_ROOT),
    "Website output must be separate from the local query artifact tree.",
  );
}
