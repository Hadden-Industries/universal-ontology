import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { assertOntologyQueryPublicationAllowed } from "./ontologyQueryPublicationOwnership.js";
import { createOntologyPublicationPathInspection } from "./ontologyPublicationPathIdentity.js";
import { resolveOutputPath } from "./build/sourceInventory.js";

const LOCAL_ONTOLOGY_QUERY_ARTIFACT_DIRECTORY = "query-artifacts";
export const LOCAL_ONTOLOGY_QUERY_ARTIFACT_ROOT = `${LOCAL_ONTOLOGY_QUERY_ARTIFACT_DIRECTORY}/v1`;
const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));

function lexicalContains(parent, child) {
  return (
    parent === child ||
    child.startsWith(parent.endsWith(sep) ? parent : parent + sep)
  );
}

async function assertSeparateTrees(
  outputDirectory,
  protectedDirectory,
  message,
  inspection,
) {
  // A junction can redirect a path while preserving its public/source route.
  // Keep that authored namespace protected alongside native target identity.
  const lexicalOutput = resolve(outputDirectory);
  const lexicalProtected = resolve(protectedDirectory);
  if (
    lexicalContains(lexicalProtected, lexicalOutput) ||
    lexicalContains(lexicalOutput, lexicalProtected) ||
    (await inspection.overlap(lexicalOutput, lexicalProtected)) ||
    (await inspection.traverses(lexicalProtected, lexicalOutput)) ||
    (await inspection.traverses(lexicalOutput, lexicalProtected))
  )
    throw new Error(message);
}

/** Refuse website writes into either the selected or default authored source tree. */
export async function assertWebsiteSourceOutputSeparation(
  { outputDirectory, repositoryRoot: suppliedRoot, sourceDirectory },
  inspection = createOntologyPublicationPathInspection(),
) {
  const root = suppliedRoot ?? repositoryRoot;
  for (const source of new Set([
    resolve(root, "src"),
    ...(sourceDirectory ? [resolve(sourceDirectory)] : []),
  ]))
    await assertSeparateTrees(
      outputDirectory,
      source,
      "Website output must be separate from the website source tree.",
      inspection,
    );
}

/** Refuse local publication into the public tree, including existing aliases.
 * Resolve missing suffixes through their existing ancestor before any writes.
 * Native directory aliases resolve through realpath; file hard links are never
 * overwritten by the immutable writer or the atomic discovery replacement.
 */
async function assertLocalDestination(
  {
    outputDirectory,
    repositoryRoot: suppliedRoot,
    sourceDirectory,
    checkPublicationOwnership = true,
  },
  inspection,
) {
  const root = suppliedRoot ?? repositoryRoot;
  sourceDirectory ??= resolve(root, "src");
  await assertSeparateTrees(
    outputDirectory,
    resolve(root, "dist"),
    "Local query output must be separate from the public dist tree.",
    inspection,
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
      inspection,
    );
  for (const websiteSource of new Set([
    resolve(root, "src"),
    resolve(sourceDirectory),
  ]))
    await assertSeparateTrees(
      outputDirectory,
      websiteSource,
      "Local query output must be separate from the website source tree.",
      inspection,
    );
  if (checkPublicationOwnership)
    await assertOntologyQueryPublicationAllowed({
      producer: "local",
      outputDirectory,
      repositoryRoot: suppliedRoot,
    });
}

export function assertLocalOntologyQueryDestination(options) {
  return assertLocalDestination(
    options,
    createOntologyPublicationPathInspection(),
  );
}

/** One read-only pass for the finite artifact inventory captured by the builder.
 * Invoke again after acquiring custody so no earlier observations authorize writes.
 */
export async function assertLocalOntologyQueryArtifactPaths({
  relativePaths,
  ...options
}) {
  const inspection = createOntologyPublicationPathInspection();
  for (const relativePath of relativePaths)
    await assertLocalDestination(
      {
        ...options,
        outputDirectory: resolveOutputPath(
          options.outputDirectory,
          relativePath,
        ),
        checkPublicationOwnership: false,
      },
      inspection,
    );
}

/** Website overrides must preserve the repository's enriched local tree. */
export async function assertPublicOntologyOutputDestination({
  outputDirectory,
  repositoryRoot: suppliedRoot,
  sourceDirectory,
  reportDirectory,
}) {
  const root = suppliedRoot ?? repositoryRoot;
  const inspection = createOntologyPublicationPathInspection();
  await assertWebsiteSourceOutputSeparation(
    {
      outputDirectory,
      repositoryRoot: root,
      sourceDirectory,
    },
    inspection,
  );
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
      inspection,
    );
  await assertOntologyQueryPublicationAllowed({
    producer: "website",
    outputDirectory,
    repositoryRoot: suppliedRoot,
    sourceDirectory,
    reportDirectory,
  });
}
