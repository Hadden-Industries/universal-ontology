import { createHash, randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  link,
  unlink,
  opendir,
  stat,
} from "node:fs/promises";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseOntologyQueryCatalogBytes,
  MAX_ONTOLOGY_QUERY_CATALOG_BYTE_LENGTH,
} from "universal-ontology-query/artifacts";
import { createFileSystemOntologyQueryArtifactRepository } from "universal-ontology-query/repositories/file-system";
import { resolveOutputPath } from "./build/sourceInventory.js";
import {
  inspectOntologyPublicationPath,
  sameOntologyPublicationPath,
  ontologyPublicationPathsOverlap,
  ontologyPublicationPathContains,
} from "./ontologyPublicationPathIdentity.js";

const digest = (value) => createHash("sha256").update(value).digest("hex");
const contains = (parent, child) =>
  parent === child ||
  child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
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
  return contains(resolve(defaultRepositoryRoot), resolve(outputDirectory)) ||
    (await ontologyPublicationPathContains(
      defaultRepositoryRoot,
      outputDirectory,
    ))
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
  cleanupActive,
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
      await cleanupActive?.();
    } catch (cleanup) {
      failure = recoveryError(failure, cleanup);
    }
    throw failure;
  }
}

async function releaseActiveToken(active, path, token) {
  let failure;
  try {
    const observed = JSON.parse(await readFile(path, "utf8"));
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
  await unlink(path);
}

async function exists(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  }
}

async function unlinkedOwnershipDirectory(root) {
  const control = directory(root);
  for (let path = control; path !== root; path = dirname(path)) {
    const observed = await exists(path);
    if (observed && (!observed.isDirectory() || observed.isSymbolicLink()))
      throw new Error(
        `Unverified linked or non-directory publication ownership path: ${path}`,
      );
  }
  return control;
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

async function hasLegacyCatalogStorage(root) {
  let handle;
  try {
    handle = await opendir(join(root, "catalogs"), { bufferSize: 16 });
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(error.code)) return false;
    throw error;
  }
  let entries = 0;
  for await (const entry of handle) {
    if (++entries > 50000)
      throw new Error("Legacy catalog storage exceeds bounded admission.");
    if (/^[a-f0-9]{64}\.json$/u.test(entry.name)) return true;
  }
  return false;
}

async function catalogAt(root, conventional = false) {
  const path = join(root, "catalog.json");
  const entry = await exists(path);
  if (!entry) return undefined;
  if (!entry.isFile() || entry.isSymbolicLink())
    throw new Error("Unverified linked or nonregular legacy catalog.");
  if (entry.size > MAX_ONTOLOGY_QUERY_CATALOG_BYTE_LENGTH) {
    const handle = await open(path, "r");
    try {
      const prefix = Buffer.alloc(4096);
      const { bytesRead } = await handle.read(prefix, 0, prefix.length, 0);
      const text = prefix.subarray(0, bytesRead).toString("utf8");
      if (
        /"queryArtifactKind"\s*:/u.test(text) ||
        ((conventional || /"queryArtifactFormatVersion"\s*:\s*2/u.test(text)) &&
          (await hasLegacyCatalogStorage(root)))
      )
        throw new Error(
          "Oversized legacy query catalog cannot establish publication ownership.",
        );
      return undefined;
    } finally {
      await handle.close();
    }
  }
  const repository = createFileSystemOntologyQueryArtifactRepository({
    queryRoot: root,
  });
  const bytes = await repository.readOntologyQueryCatalog();
  let probe;
  try {
    probe = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch (error) {
    if (
      /"queryArtifactKind"\s*:/u.test(Buffer.from(bytes).toString("utf8")) ||
      ((conventional ||
        /"queryArtifactFormatVersion"\s*:\s*2/u.test(
          Buffer.from(bytes).toString("utf8"),
        )) &&
        (await hasLegacyCatalogStorage(root)))
    )
      throw new Error("Unverified legacy query catalog bytes.", {
        cause: error,
      });
    return undefined;
  }
  if (probe?.queryArtifactKind !== "universal_ontology_query_catalog") {
    if (
      probe?.queryArtifactFormatVersion === 2 &&
      Array.isArray(probe.releases) &&
      (await hasLegacyCatalogStorage(root))
    )
      throw new Error("Unverified incomplete legacy query catalog.");
    return undefined;
  }
  return { document: parseOntologyQueryCatalogBytes(bytes), bytes, repository };
}

const websiteLocations = (root) => [
  root,
  join(root, "query"),
  join(root, "query/v1"),
  join(root, "query/v1/catalog.json"),
];

async function knownProducer(path, records) {
  const owners = new Set();
  for (const record of records)
    if (await ontologyPublicationPathContains(record.root, path))
      owners.add(record.producer);
  if (owners.size > 1)
    throw new Error("Conflicting publication ownership evidence.");
  return owners.values().next().value;
}

/** Stream legacy output metadata; never materialize an unbounded file tree.
 * Valid query catalogs are already bounded to1MiB by their native format.
 * Fifty thousand entries matches the repository's native census admission;
 * exhausting migration proof refuses ownership rather than truncating it.
 */
async function* nestedCatalogRoots(root) {
  let entries = 0;
  const visited = new Set();
  async function* walk(directory) {
    let metadata;
    try {
      metadata = await stat(directory, { bigint: true });
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      return;
    }
    if (!metadata.isDirectory()) return;
    const key =
      metadata.dev && metadata.ino
        ? `${metadata.dev}:${metadata.ino}`
        : (await inspectOntologyPublicationPath(directory)).physicalPath;
    if (visited.has(key)) return;
    visited.add(key);
    // Native lookup honors case aliases on filesystems that provide them.
    // Directory enumeration spelling is not discovery-path identity.
    if (await exists(join(directory, "catalog.json"))) yield directory;
    for await (const entry of await opendir(directory, { bufferSize: 16 })) {
      if (++entries > 50000)
        throw new Error(
          "Legacy publication inventory exceeds bounded admission; select an independent output root.",
        );
      if (entry.isSymbolicLink())
        throw new Error(
          "Unverified linked legacy publication data; select an independent output root.",
        );
      if (entry.isDirectory()) yield* walk(join(directory, entry.name));
    }
  }
  yield* walk(root);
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

async function checkLegacy(producer, target, root, records) {
  if (producer === "website") {
    const conventional = join(target, "query/v1");
    for await (const catalogRoot of nestedCatalogRoots(target)) {
      const known = await knownProducer(catalogRoot, records);
      if (known === "local")
        throw new Error(
          "Website output conflicts with an owned local catalog tree.",
        );
      if (known === "website") continue;
      const isConventional = sameOntologyPublicationPath(
        await inspectOntologyPublicationPath(conventional),
        await inspectOntologyPublicationPath(catalogRoot),
      );
      const catalog = await catalogAt(catalogRoot, isConventional);
      if (!catalog) continue;
      if (isConventional && (await hasWebsiteLayout(target, catalog))) continue;
      throw new Error(
        "Website output conflicts with an existing local or unverified query catalog; preserve it and select an independent output root.",
      );
    }
    return;
  }
  for (let ancestor = target; ; ancestor = dirname(ancestor)) {
    const catalogRoot = join(ancestor, "query/v1");
    let route;
    try {
      route = await exists(join(catalogRoot, "catalog.json"));
    } catch (error) {
      if (error.code !== "ENOTDIR") throw error;
    }
    // Recorded scopes were checked against the actual destination above.
    // A guessed ancestor cannot enlarge an authoritative disjoint owner, and
    // an absent route supplies no legacy publication evidence at all.
    if (route && !(await knownProducer(catalogRoot, records))) {
      const catalog = await catalogAt(catalogRoot, true);
      if (catalog && !isLocalCatalog(catalog.document))
        throw new Error(
          "Local query output conflicts with an existing website or unverified query route; select an independent root.",
        );
    }
    if (ancestor === root || dirname(ancestor) === ancestor) break;
  }
}

async function inspectAdmission(
  {
    producer,
    outputDirectory,
    repositoryRoot,
    sourceDirectory,
    reportDirectory,
  },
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
  const control = await unlinkedOwnershipDirectory(root);
  if (await ontologyPublicationPathsOverlap(outputDirectory, control))
    throw new Error("Publication output overlaps private ownership metadata.");
  if (
    reportDirectory != null &&
    (await ontologyPublicationPathContains(control, reportDirectory))
  )
    throw new Error(
      "Full ontology report directory overlaps private ownership metadata.",
    );
  if (
    producer === "website" &&
    sourceDirectory &&
    (await ontologyPublicationPathsOverlap(sourceDirectory, control))
  )
    throw new Error("Website source tree overlaps private ownership metadata.");
  const records = await claims(root);
  let recognized = false;
  let claimRoot = target.physicalPath;
  for (const record of records) {
    const candidateLocations =
      producer === "website"
        ? websiteLocations(outputDirectory)
        : [outputDirectory];
    const recordLocations =
      record.producer === "website"
        ? websiteLocations(record.root)
        : [record.root];
    let intersects = false;
    for (const candidate of candidateLocations) {
      for (const location of recordLocations)
        if (await ontologyPublicationPathsOverlap(candidate, location)) {
          intersects = true;
          break;
        }
      if (intersects) break;
    }
    if (!intersects) continue;
    if (record.producer !== producer)
      throw new Error(
        `Publication output conflicts with an owned ${record.producer} output tree.`,
      );
    if (
      sameOntologyPublicationPath(
        await inspectOntologyPublicationPath(record.root),
        target,
      )
    ) {
      recognized = true;
      claimRoot = record.root;
    }
    if (
      checkActive &&
      (await exists(join(directory(root), `${digest(record.root)}.active`)))
    )
      throw new Error(
        "Publication output already has an active writer; preserve its ownership metadata.",
      );
  }
  if (!recognized)
    await checkLegacy(producer, target.physicalPath, root, records);
  return { root, target: target.physicalPath, claimRoot };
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
  if (!initial) return { release: async () => {}, retain: async () => {} };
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
  let cleanupActive;
  let primary;
  try {
    await mutex.writeFile(
      `${JSON.stringify({ token: mutexToken, pid: process.pid })}\n`,
    );
    mutexWritten = true;
    const admitted = await inspectAdmission(options, true);
    const key = digest(admitted.claimRoot);
    activePath = join(controls, `${key}.active`);
    active = await open(activePath, "wx");
    const token = randomUUID();
    cleanupActive = () => releaseActiveToken(active, activePath, token);
    await active.writeFile(`${JSON.stringify({ token, pid: process.pid })}\n`);
    const record = {
      version: 1,
      producer: options.producer,
      root: admitted.claimRoot,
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
    return {
      async release() {
        const owned = cleanupActive;
        cleanupActive = undefined;
        await owned?.();
      },
      async retain() {
        if (!cleanupActive) return;
        // Keep the token file for recovery after closing its handle.
        cleanupActive = undefined;
        await active.close();
      },
    };
  } catch (error) {
    primary = error;
    const owned = cleanupActive;
    cleanupActive = undefined;
    try {
      if (owned) await owned();
      else await active?.close();
    } catch (cleanup) {
      primary = recoveryError(primary, cleanup);
    }
    // Fully written owned tokens are disposed after failed admission. Partial,
    // changed or unreadable evidence stays protected and the primary survives.
    throw primary;
  } finally {
    await releaseAdmissionMutex(
      mutex,
      mutexPath,
      mutexToken,
      mutexWritten,
      primary,
      cleanupActive,
    );
  }
}
