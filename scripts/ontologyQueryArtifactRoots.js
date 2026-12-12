import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { assertOntologyQueryPublicationAllowed } from "./ontologyQueryPublicationOwnership.js";
import {
  inspectOntologyPublicationPath,
  ontologyPublicationPathsOverlap,
  sameOntologyPublicationPath,
} from "./ontologyPublicationPathIdentity.js";

const LOCAL_ONTOLOGY_QUERY_ARTIFACT_DIRECTORY = "query-artifacts";
export const LOCAL_ONTOLOGY_QUERY_ARTIFACT_ROOT = `${LOCAL_ONTOLOGY_QUERY_ARTIFACT_DIRECTORY}/v1`;
const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));

async function lexicalContains(parent, child) {
  if (
    parent === child ||
    child.startsWith(parent.endsWith(sep) ? parent : parent + sep)
  )
    return true;
  const path = relative(parent, child);
  const foldedPrefix =
    path === "" ||
    (!isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`));
  if (!foldedPrefix) return false;
  // Inspect the lexical prefix before any redirected descendant. A folded
  // spelling alone does not establish that it names the protected namespace.
  let ancestor = child;
  for (let depth = path.split(sep).filter(Boolean).length; depth > 0; depth--)
    ancestor = dirname(ancestor);
  const [protectedRoot, observedAncestor] = await Promise.all([
    inspectOntologyPublicationPath(parent),
    inspectOntologyPublicationPath(ancestor),
  ]);
  if (protectedRoot.kind === "missing" && observedAncestor.kind === "missing")
    return ontologyPublicationPathsOverlap(parent, ancestor);
  return sameOntologyPublicationPath(protectedRoot, observedAncestor);
}

async function assertSeparateTrees(
  outputDirectory,
  protectedDirectory,
  message,
) {
  // A junction can redirect a path while preserving its public/source route.
  // Keep that authored namespace protected alongside native target identity.
  const lexicalOutput = resolve(outputDirectory);
  const lexicalProtected = resolve(protectedDirectory);
  if (
    (await lexicalContains(lexicalProtected, lexicalOutput)) ||
    (await lexicalContains(lexicalOutput, lexicalProtected))
  )
    throw new Error(message);
  if (
    await ontologyPublicationPathsOverlap(outputDirectory, protectedDirectory)
  )
    throw new Error(message);
}

/** Refuse website writes into either the selected or default authored source tree. */
export async function assertWebsiteSourceOutputSeparation({
  outputDirectory,
  repositoryRoot: suppliedRoot,
  sourceDirectory,
}) {
  const root = suppliedRoot ?? repositoryRoot;
  for (const source of new Set([
    resolve(root, "src"),
    ...(sourceDirectory ? [resolve(sourceDirectory)] : []),
  ]))
    await assertSeparateTrees(
      outputDirectory,
      source,
      "Website output must be separate from the website source tree.",
    );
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
  await assertWebsiteSourceOutputSeparation({
    outputDirectory,
    repositoryRoot: root,
    sourceDirectory,
  });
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
