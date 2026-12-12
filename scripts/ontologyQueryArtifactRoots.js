import { lstat, realpath } from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  relative,
  resolve,
  sep,
} from "node:path";
import { fileURLToPath } from "node:url";
import { assertOntologyQueryPublicationAllowed } from "./ontologyQueryPublicationOwnership.js";

const LOCAL_ONTOLOGY_QUERY_ARTIFACT_DIRECTORY = "query-artifacts";
export const LOCAL_ONTOLOGY_QUERY_ARTIFACT_ROOT = `${LOCAL_ONTOLOGY_QUERY_ARTIFACT_DIRECTORY}/v1`;
const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));

async function resolveExistingAncestor(path) {
  try {
    return await realpath(path);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    let entry;
    try {
      entry = await lstat(path);
    } catch (inspectionError) {
      if (inspectionError.code !== "ENOENT") throw inspectionError;
    }
    // A dangling link is an existing filesystem decision, not a missing path
    // suffix. Refuse it instead of inventing a physical location beneath its
    // lexical parent; later mkdir calls could otherwise make the alias live.
    if (entry?.isSymbolicLink())
      throw new Error(
        "Output isolation cannot be established through a dangling path alias.",
        { cause: error },
      );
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
  const lexicalOutput = resolve(outputDirectory);
  const lexicalProtected = resolve(protectedDirectory);
  if (
    contains(lexicalProtected, lexicalOutput) ||
    contains(lexicalOutput, lexicalProtected)
  )
    throw new Error(message);
  const [output, protectedRoot] = await Promise.all([
    resolveExistingAncestor(lexicalOutput),
    resolveExistingAncestor(lexicalProtected),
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
  repositoryRoot: suppliedRoot,
  sourceDirectory,
  checkPublicationOwnership = true,
}) {
  const root = suppliedRoot ?? repositoryRoot;
  sourceDirectory ??= resolve(root, "src");
  await assertSeparateTrees(
    outputDirectory,
    resolve(root, "dist"),
    "Local query output must be separate from the public dist tree.",
  );
  // Aliases can originate below dist as well as at the local output. Preserve
  // the public query coordinates even when either directory resolves elsewhere.
  for (const publicQueryPath of [
    "dist/query",
    "dist/query/v1",
    "dist/query/v1/catalog.json",
  ])
    await assertSeparateTrees(
      outputDirectory,
      resolve(root, publicQueryPath),
      "Local query output must be separate from the public dist tree.",
    );
  for (const websiteSource of new Set([
    resolve(root, "src"),
    resolve(sourceDirectory),
  ]))
    await assertSeparateTrees(
      outputDirectory,
      websiteSource,
      "Local query output must be separate from the website source tree.",
    );
  if (checkPublicationOwnership)
    await assertOntologyQueryPublicationAllowed({
      producer: "local",
      outputDirectory,
      repositoryRoot: suppliedRoot,
    });
}

/** Website overrides must preserve the repository's enriched local tree. */
export async function assertPublicOntologyOutputDestination({
  outputDirectory,
  repositoryRoot: suppliedRoot,
  sourceDirectory,
}) {
  const root = suppliedRoot ?? repositoryRoot;
  // The lexical parent protects every local profile; each established profile
  // also needs its own physical comparison when it redirects outside the parent.
  for (const localPath of [
    LOCAL_ONTOLOGY_QUERY_ARTIFACT_DIRECTORY,
    LOCAL_ONTOLOGY_QUERY_ARTIFACT_ROOT,
    `${LOCAL_ONTOLOGY_QUERY_ARTIFACT_DIRECTORY}/working`,
  ])
    await assertSeparateTrees(
      outputDirectory,
      resolve(root, localPath),
      "Website output must be separate from the local query artifact tree.",
    );
  await assertOntologyQueryPublicationAllowed({
    producer: "website",
    outputDirectory,
    repositoryRoot: suppliedRoot,
    sourceDirectory,
  });
}
