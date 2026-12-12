import { createHash, randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  link,
  unlink,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseOntologyQueryCatalogBytes } from "universal-ontology-query/artifacts";
import { createFileSystemOntologyQueryArtifactRepository } from "universal-ontology-query/repositories/file-system";
import { resolveOutputPath } from "./build/sourceInventory.js";
import { inspectOntologyPublicationPath } from "./ontologyPublicationPathIdentity.js";

const digest = (value) => createHash("sha256").update(value).digest("hex");
const contains = (parent, child) =>
  parent === child ||
  child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
const nativeContains = (parent, child) => {
  const path = relative(parent, child);
  return (
    path === "" ||
    (!isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`))
  );
};
const overlap = (left, right) => {
  if (
    contains(left.physicalPath, right.physicalPath) ||
    contains(right.physicalPath, left.physicalPath)
  )
    return true;
  // Missing Windows components may later resolve to the same case-insensitive
  // tree. Conflicts stay conservative; permitted overrides use strict identity.
  return (
    process.platform === "win32" &&
    (left.unresolvedComponents.length || right.unresolvedComponents.length) &&
    (nativeContains(left.physicalPath, right.physicalPath) ||
      nativeContains(right.physicalPath, left.physicalPath))
  );
};
const directory = (root) =>
  join(root, ".sdlc/runtime/ontology-query-publications");
const defaultRepositoryRoot = fileURLToPath(new URL("../", import.meta.url));

/** Omitted authority coordinates only destinations inside this checkout. */
export async function resolveOntologyQueryPublicationRepositoryRoot({
  outputDirectory,
  repositoryRoot,
}) {
  if (repositoryRoot)
    return (await inspectOntologyPublicationPath(repositoryRoot)).physicalPath;
  const root = await inspectOntologyPublicationPath(defaultRepositoryRoot);
  const target = await inspectOntologyPublicationPath(outputDirectory);
  return nativeContains(
    resolve(defaultRepositoryRoot),
    resolve(outputDirectory),
  ) || nativeContains(root.physicalPath, target.physicalPath)
    ? root.physicalPath
    : undefined;
}

function recoveryError(primary, recovery) {
  return new AggregateError(
    [primary, recovery],
    `${primary.message}; publication recovery inspection failed: ${recovery.message}`,
    { cause: primary },
  );
}

/** Keep a primary producer failure visible when custody release also fails. */
export async function releaseOntologyQueryPublication(publication, primary) {
  try {
    await publication.release();
  } catch (error) {
    throw primary ? recoveryError(primary, error) : error;
  }
}

async function releaseAdmissionMutex(
  mutex,
  path,
  token,
  written,
  primary,
  active,
) {
  try {
    await mutex.close();
    if (written) {
      const observed = JSON.parse(await readFile(path, "utf8"));
      if (observed.token !== token)
        throw new Error(
          "Publication admission identity changed; ownership evidence retained.",
        );
      await unlink(path);
    }
  } catch (error) {
    let failure = primary ? recoveryError(primary, error) : error;
    try {
      if (active?.fd >= 0) await active.close();
    } catch (cleanup) {
      failure = recoveryError(failure, cleanup);
    }
    throw failure;
  }
}

async function exists(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  }
}

async function claims(root) {
  let entries;
  try {
    entries = await readdir(directory(root));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return [];
  }
  const result = [];
  for (const name of entries.filter((entry) => entry.endsWith(".json"))) {
    const path = join(directory(root), name);
    const stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1048576)
      throw new Error(`Unverified publication ownership record: ${path}`);
    const record = JSON.parse(await readFile(path, "utf8"));
    if (
      record.version !== 1 ||
      !["local", "website"].includes(record.producer) ||
      typeof record.root !== "string" ||
      !isAbsolute(record.root) ||
      name !== `${digest(record.root)}.json`
    )
      throw new Error(`Unverified publication ownership record: ${path}`);
    result.push(record);
  }
  return result;
}

async function catalogAt(root) {
  if (!(await exists(join(root, "catalog.json")))) return undefined;
  const repository = createFileSystemOntologyQueryArtifactRepository({
    queryRoot: root,
  });
  const bytes = await repository.readOntologyQueryCatalog();
  return { document: parseOntologyQueryCatalogBytes(bytes), bytes, repository };
}

function isLocalCatalog(catalog) {
  return catalog.releases.some(
    (release) =>
      release.ownershipPolicySha256 !== null ||
      release.importCoverage.catalogSha256 !== null ||
      release.versionTag === "working",
  );
}

async function hasWebsiteLayout(root, catalog) {
  if (
    isLocalCatalog(catalog.document) ||
    !(await exists(join(root, "ontology.html")))?.isFile()
  )
    return false;
  try {
    const immutable = await catalog.repository.readOntologyQueryCatalog({
      catalogSha256: digest(catalog.bytes),
    });
    if (!Buffer.from(immutable).equals(Buffer.from(catalog.bytes)))
      return false;
    for (const release of catalog.document.releases) {
      const source = await exists(
        resolveOutputPath(root, release.sourceArtifactRelativePath),
      );
      if (!source?.isFile() || source.isSymbolicLink()) return false;
    }
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

async function checkLegacy(producer, target, root) {
  if (producer === "website") {
    if (await catalogAt(target))
      throw new Error(
        "Website output conflicts with an existing direct query catalog; preserve it and select an independent output root.",
      );
    const catalog = await catalogAt(join(target, "query/v1"));
    if (catalog && !(await hasWebsiteLayout(target, catalog)))
      throw new Error(
        "Website output conflicts with an existing local or unverified query catalog; preserve it and select an independent output root.",
      );
    return;
  }
  for (let ancestor = target; ; ancestor = dirname(ancestor)) {
    const catalog = await catalogAt(join(ancestor, "query/v1"));
    if (catalog && !isLocalCatalog(catalog.document))
      throw new Error(
        "Local query output conflicts with an existing website or unverified query route; select an independent root.",
      );
    if (ancestor === root || dirname(ancestor) === ancestor) break;
  }
}

async function inspectAdmission(
  { producer, outputDirectory, repositoryRoot, sourceDirectory },
  checkActive,
) {
  if (!["local", "website"].includes(producer))
    throw new TypeError("Unknown publication producer.");
  const root = await resolveOntologyQueryPublicationRepositoryRoot({
    outputDirectory,
    repositoryRoot,
  });
  if (!root) return undefined;
  const target = await inspectOntologyPublicationPath(outputDirectory);
  if (!["directory", "missing"].includes(target.kind))
    throw new Error("Publication output must be a directory.");
  const control = await inspectOntologyPublicationPath(directory(root));
  if (overlap(target, control))
    throw new Error("Publication output overlaps private ownership metadata.");
  if (
    producer === "website" &&
    sourceDirectory &&
    overlap(await inspectOntologyPublicationPath(sourceDirectory), control)
  )
    throw new Error("Website source tree overlaps private ownership metadata.");
  const records = await claims(root);
  let recognized = false;
  for (const record of records) {
    const other = await inspectOntologyPublicationPath(record.root);
    if (!overlap(target, other)) continue;
    if (record.producer !== producer)
      throw new Error(
        `Publication output conflicts with an owned ${record.producer} output tree.`,
      );
    if (other.physicalPath === target.physicalPath) recognized = true;
    if (
      checkActive &&
      (await exists(join(directory(root), `${digest(record.root)}.active`)))
    )
      throw new Error(
        "Publication output already has an active writer; preserve its ownership metadata.",
      );
  }
  if (!recognized) await checkLegacy(producer, target.physicalPath, root);
  return { root, target: target.physicalPath };
}

/** Read-only companion-root admission; absence of activation is never owner proof. */
export function assertOntologyQueryPublicationAllowed(options) {
  return inspectAdmission(options, false);
}

/** Claim a producer tree before its first product write.
 * A short native exclusive file serializes admission; opposite producer claims
 * persist privately across failures. Only this invocation's active token is
 * released. Contention fails promptly; stale metadata is retained for recovery.
 */
export async function beginOntologyQueryPublication(options) {
  const initial = await inspectAdmission(options, false);
  if (!initial) return { release: async () => {} };
  const root = initial.root;
  const controls = directory(root);
  await mkdir(controls, { recursive: true });
  const mutexPath = join(controls, "admission.lock");
  let mutex;
  try {
    mutex = await open(mutexPath, "wx");
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    throw new Error(
      "Publication admission is busy; preserve ownership evidence and retry after the current admission completes.",
      { cause: error },
    );
  }
  const mutexToken = randomUUID();
  let mutexWritten = false;
  let active;
  let activePath;
  let primary;
  try {
    await mutex.writeFile(
      `${JSON.stringify({ token: mutexToken, pid: process.pid })}\n`,
    );
    mutexWritten = true;
    const admitted = await inspectAdmission(options, true);
    const key = digest(admitted.target);
    activePath = join(controls, `${key}.active`);
    active = await open(activePath, "wx");
    const token = randomUUID();
    await active.writeFile(`${JSON.stringify({ token, pid: process.pid })}\n`);
    const record = {
      version: 1,
      producer: options.producer,
      root: admitted.target,
    };
    const recordPath = join(controls, `${key}.json`);
    if (!(await exists(recordPath))) {
      const temporary = join(controls, `${key}.${token}.pending`);
      try {
        const handle = await open(temporary, "wx");
        try {
          await handle.writeFile(`${JSON.stringify(record, null, 2)}\n`);
          await handle.sync();
        } finally {
          await handle.close();
        }
        // Native link installation is atomic and refuses an unexpected
        // existing record; it cannot overwrite another observer's new bytes.
        await link(temporary, recordPath);
      } finally {
        await unlink(temporary).catch((error) => {
          if (error.code !== "ENOENT") throw error;
        });
      }
    }
    let released = false;
    return {
      async release() {
        if (released) return;
        released = true;
        let failure;
        try {
          const observed = JSON.parse(await readFile(activePath, "utf8"));
          if (observed.token !== token)
            throw new Error(
              "Publication writer identity changed; ownership evidence retained.",
            );
        } catch (error) {
          failure = error;
        }
        try {
          await active.close();
        } catch (error) {
          failure = failure ? recoveryError(failure, error) : error;
        }
        if (failure) throw failure;
        await unlink(activePath);
      },
    };
  } catch (error) {
    primary = error;
    try {
      await active?.close();
    } catch (cleanup) {
      primary = recoveryError(primary, cleanup);
    }
    // Admission failures can leave incomplete custody evidence. Never remove
    // an existing active file that this invocation failed to acquire.
    throw primary;
  } finally {
    await releaseAdmissionMutex(
      mutex,
      mutexPath,
      mutexToken,
      mutexWritten,
      primary,
      active,
    );
  }
}
