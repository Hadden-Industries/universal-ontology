import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

function nativeIdentity(observed) {
  return observed.ino !== 0n
    ? { device: observed.dev.toString(), inode: observed.ino.toString() }
    : null;
}

/** Resolve existing components natively and retain the exact spelling of the rest. */
export async function inspectOntologyPublicationPath(path) {
  let ancestor = resolve(path);
  const unresolvedComponents = [];
  for (;;) {
    let entry;
    try {
      entry = await lstat(ancestor);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }

    if (entry) {
      let existingCanonicalPath;
      try {
        existingCanonicalPath = await realpath(ancestor);
      } catch (error) {
        if (error.code === "ENOENT" && entry.isSymbolicLink())
          throw new Error(
            "Output isolation cannot be established through a dangling path alias.",
            { cause: error },
          );
        throw error;
      }
      const observed = await lstat(existingCanonicalPath, { bigint: true });
      if (unresolvedComponents.length && !observed.isDirectory())
        throw new Error("A publication path has a non-directory ancestor.");
      const kind = unresolvedComponents.length
        ? "missing"
        : observed.isDirectory()
          ? "directory"
          : observed.isFile()
            ? "file"
            : "other";
      return {
        physicalPath: join(existingCanonicalPath, ...unresolvedComponents),
        existingCanonicalPath,
        ancestorIdentity: nativeIdentity(observed),
        unresolvedComponents,
        kind,
      };
    }

    const parent = dirname(ancestor);
    if (parent === ancestor)
      throw new Error(
        "The publication path has no observable filesystem root.",
      );
    unresolvedComponents.unshift(basename(ancestor));
    ancestor = parent;
  }
}

/** Compare native identity before trusting an alternate path to a writer. */
export function sameOntologyPublicationPath(left, right) {
  if (
    left.kind !== right.kind ||
    left.unresolvedComponents.length !== right.unresolvedComponents.length ||
    left.unresolvedComponents.some(
      (component, index) => component !== right.unresolvedComponents[index],
    )
  )
    return false;
  const leftIdentity = left.ancestorIdentity;
  const rightIdentity = right.ancestorIdentity;
  if (leftIdentity && rightIdentity)
    return (
      leftIdentity.device === rightIdentity.device &&
      leftIdentity.inode === rightIdentity.inode
    );
  return left.existingCanonicalPath === right.existingCanonicalPath;
}

function sameNativeAncestor(parent, path, identity, directory) {
  if (
    (parent.unresolvedComponents.length || parent.kind === "directory") &&
    directory &&
    parent.ancestorIdentity &&
    identity
  )
    return (
      parent.ancestorIdentity.device === identity.device &&
      parent.ancestorIdentity.inode === identity.inode
    );
  return parent.existingCanonicalPath === path;
}

const prefix = (parent, child, compare = (left, right) => left === right) =>
  parent.length <= child.length &&
  parent.every((part, index) => compare(part, child[index]));
const uppercaseName = (value) =>
  value.normalize("NFC").toUpperCase().normalize("NFC");
const lowercaseName = (value) =>
  value.normalize("NFC").toLowerCase().normalize("NFC");
const samePossibleName = (left, right) =>
  uppercaseName(left) === uppercaseName(right) ||
  lowercaseName(left) === lowercaseName(right);
function uncertain(message) {
  const error = new Error(message);
  error.code = "ONTOLOGY_PUBLICATION_PATH_UNCERTAIN";
  return error;
}

async function containment(parent, child) {
  let current = child.existingCanonicalPath;
  let identity = child.ancestorIdentity;
  const components = [...child.unresolvedComponents];
  let existingDepth = 0;
  let unverified = !parent.ancestorIdentity;
  for (;;) {
    if (
      sameNativeAncestor(
        parent,
        current,
        identity,
        existingDepth > 0 ||
          child.kind === "directory" ||
          child.unresolvedComponents.length > 0,
      )
    ) {
      if (prefix(parent.unresolvedComponents, components))
        return { contained: true };
      // Only genuinely unresolved components lack a native lookup decision.
      // Folded spellings identify uncertainty, never filesystem identity.
      const ambiguous =
        existingDepth === 0 &&
        parent.unresolvedComponents.length > 0 &&
        child.unresolvedComponents.length > 0 &&
        prefix(parent.unresolvedComponents, components, samePossibleName);
      return { contained: false, ambiguous };
    }
    if (!identity) unverified = true;
    const ancestor = dirname(current);
    if (ancestor === current) return { contained: false, unverified };
    components.unshift(basename(current));
    current = ancestor;
    const observed = await lstat(current, { bigint: true });
    if (!observed.isDirectory() || observed.isSymbolicLink())
      throw new Error("Publication ancestry changed during native inspection.");
    identity = nativeIdentity(observed);
    existingDepth++;
  }
}

/** Prove equal/native-ancestor membership, including bind aliases and exact missing suffixes.
 * Unobservable native identity or potentially equivalent unresolved names refuse admission.
 */
export async function ontologyPublicationPathContains(parentPath, childPath) {
  const [parent, child] = await Promise.all([
    inspectOntologyPublicationPath(parentPath),
    inspectOntologyPublicationPath(childPath),
  ]);
  const relation = await containment(parent, child);
  if (relation.ambiguous || relation.unverified)
    throw uncertain(
      "Publication containment cannot be verified for unresolved aliases or unavailable native identity.",
    );
  return relation.contained;
}

/** Inspect lexical ancestors that a redirect removes from the canonical chain. */
export async function ontologyPublicationPathTraverses(parentPath, childPath) {
  const [parent, deepest] = await Promise.all([
    inspectOntologyPublicationPath(parentPath),
    inspectOntologyPublicationPath(childPath),
  ]);
  let lexical = resolve(childPath);
  for (
    let remaining = deepest.unresolvedComponents.length;
    remaining > 0;
    remaining--
  )
    lexical = dirname(lexical);
  let physical = deepest.existingCanonicalPath;
  for (;;) {
    const ancestor = dirname(lexical);
    if (ancestor === lexical) return false;
    const observed = await inspectOntologyPublicationPath(ancestor);
    if (observed.kind === "missing")
      throw uncertain("Publication ancestry changed during native inspection.");

    // The full native overlap check already covers an unchanged ancestor
    // chain. Check the prefixes that disappear when a child is redirected.
    if (observed.physicalPath !== dirname(physical)) {
      const relation = await containment(parent, observed);
      if (relation.contained) return true;
      if (relation.ambiguous || relation.unverified)
        throw uncertain("Redirected publication ancestry cannot be verified.");
    }
    lexical = ancestor;
    physical = observed.physicalPath;
  }
}

/** Prove namespace overlap from native directory ancestry and exact missing suffixes.
 * Distinct file hard links remain distinct replaceable entries; folded names never prove identity.
 */
export async function ontologyPublicationPathsOverlap(leftPath, rightPath) {
  const [left, right] = await Promise.all([
    inspectOntologyPublicationPath(leftPath),
    inspectOntologyPublicationPath(rightPath),
  ]);
  const first = await containment(left, right);
  if (first.contained) return true;
  const second = await containment(right, left);
  if (second.contained) return true;
  if (
    first.ambiguous ||
    second.ambiguous ||
    first.unverified ||
    second.unverified
  )
    throw uncertain(
      "Publication separation cannot be verified for unresolved aliases or unavailable native identity.",
    );
  return false;
}
