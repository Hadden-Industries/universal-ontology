import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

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
        ancestorIdentity:
          observed.dev && observed.ino
            ? {
                device: observed.dev.toString(),
                inode: observed.ino.toString(),
              }
            : null,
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
