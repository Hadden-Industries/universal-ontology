import { randomUUID } from "node:crypto";
import { Buffer } from "node:buffer";
import * as nodeFileSystem from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import process from "node:process";

import {
  calculateSha256,
  verifyCanonicalArtifactReference,
} from "./ontologyQueryArtifactCanonicalBytes.js";
import { OntologyQueryArtifactCacheInitializationError } from "./ontologyQueryArtifactCacheInitializationErrors.js";
import {
  MAX_ONTOLOGY_QUERY_CHANNEL_LAST_KNOWN_GOOD_STATE_BYTE_LENGTH,
  parseOntologyQueryChannelLastKnownGoodStateBytes,
  serializeCanonicalOntologyQueryChannelLastKnownGoodState,
} from "./ontologyQueryPersistentCacheSchemas.js";
import {
  SHA_256_HEXADECIMAL_PATTERN,
  SHA_256_FILE_NAME_PATTERN as ARTIFACT_FILE_NAME_PATTERN,
} from "./ontologyQueryDigest.js";
import { DEFAULT_MAXIMUM_PERSISTENT_QUERY_ARTIFACT_CACHE_BYTE_SIZE } from "./ontologyQueryArtifactLimits.js";
import { ONTOLOGY_QUERY_ARTIFACT_CHANNEL_NAME_VALUES } from "./ontologyQueryChannelManifestSchemas.js";

const SAFE_RANDOM_IDENTIFIER_PATTERN = /^[A-Za-z0-9-]{1,128}$/u;

const CHANNEL_STATE_FILE_NAME_PATTERN = /^state-(\d{16})\.json$/u;
const ARTIFACT_DIGEST_DIRECTORY_NAME_PATTERN = /^[0-9a-f]{2}$/u;

const LEASE_OWNER_FILE_NAME = "owner.json";
const MAXIMUM_LEASE_OWNER_FILE_BYTE_LENGTH = 4_096;

function createInitializationError(safeErrorCode, cause) {
  return new OntologyQueryArtifactCacheInitializationError(safeErrorCode, {
    cause,
  });
}

function requireSha256(value, fieldName) {
  if (typeof value !== "string" || !SHA_256_HEXADECIMAL_PATTERN.test(value)) {
    throw new TypeError(
      `${fieldName} must be a lowercase SHA-256 hexadecimal digest.`,
    );
  }

  return value;
}

function requirePositiveSafeInteger(value, fieldName) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`${fieldName} must be a positive safe integer.`);
  }

  return value;
}

function copyBytes(bytes) {
  if (bytes instanceof ArrayBuffer) {
    return Buffer.from(new Uint8Array(bytes));
  }

  if (ArrayBuffer.isView(bytes)) {
    return Buffer.from(
      new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    );
  }

  throw new TypeError("bytes must be an ArrayBuffer or an ArrayBuffer view.");
}

function requireRandomIdentifier(randomIdentifier) {
  const value = randomIdentifier();

  if (
    typeof value !== "string" ||
    !SAFE_RANDOM_IDENTIFIER_PATTERN.test(value)
  ) {
    throw new TypeError(
      "randomIdentifier must return 1 to 128 ASCII letters, digits, or hyphens.",
    );
  }

  return value;
}

function requireOntologyQueryArtifactChannelName(value) {
  if (!ONTOLOGY_QUERY_ARTIFACT_CHANNEL_NAME_VALUES.includes(value)) {
    throw new TypeError(
      'ontologyQueryArtifactChannelName must be "stable" or "development".',
    );
  }

  return value;
}

function requireNonNegativeFiniteNumber(value, fieldName) {
  if (!Number.isFinite(value) || value < 0) {
    throw new TypeError(`${fieldName} must be a non-negative finite number.`);
  }

  return value;
}

function requireWallClockDate(wallClockTime) {
  const value = wallClockTime();

  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new TypeError("wallClockTime must return a valid Date.");
  }

  return value;
}

function waitForDelay(milliseconds, signal) {
  signal?.throwIfAborted();

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(finish, milliseconds);

    function finish() {
      signal?.removeEventListener("abort", handleAbort);
      resolve();
    }

    function handleAbort() {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", handleAbort);
      reject(
        signal.reason ??
          new DOMException("The operation was aborted.", "AbortError"),
      );
    }

    signal?.addEventListener("abort", handleAbort, { once: true });

    if (signal?.aborted) {
      handleAbort();
    }
  });
}

function isMissingPathError(error) {
  return error?.code === "ENOENT";
}

function isTransientWindowsRenameError(error, platform) {
  return (
    isWindowsPlatform(platform) &&
    ["EACCES", "EBUSY", "EPERM"].includes(error?.code)
  );
}

function isWindowsPlatform(platform) {
  return platform === "win32";
}

function assertContainedPath(rootPath, candidatePath) {
  const relativePath = relative(rootPath, candidatePath);

  if (
    relativePath === ".." ||
    relativePath.startsWith(`..${sep}`) ||
    isAbsolute(relativePath)
  ) {
    throw new Error("A managed cache path escaped its owned root.");
  }
}

function verifyManagedStats({
  stats,
  expectedType,
  platform,
  effectiveUserId,
}) {
  if (stats.isSymbolicLink()) {
    throw new Error("A managed cache entry is a symbolic link.");
  }

  const hasExpectedType =
    expectedType === "directory" ? stats.isDirectory() : stats.isFile();

  if (!hasExpectedType) {
    throw new Error("A managed cache entry has an unexpected object type.");
  }

  if (!isWindowsPlatform(platform)) {
    if (effectiveUserId === undefined || stats.uid !== effectiveUserId) {
      throw new Error("A managed cache entry has the wrong effective owner.");
    }

    // eslint-disable-next-line no-bitwise -- POSIX permission masks are bit fields.
    if ((stats.mode & 0o022) !== 0) {
      throw new Error(
        "A managed cache entry is writable by group or other users.",
      );
    }
  }
}

async function readStatsIfPresent(fileSystem, path) {
  try {
    return await fileSystem.lstat(path);
  } catch (error) {
    if (isMissingPathError(error)) {
      return null;
    }

    throw error;
  }
}

async function ensureManagedDirectory({
  path,
  recursive = false,
  fileSystem,
  platform,
  effectiveUserId,
}) {
  let stats = await readStatsIfPresent(fileSystem, path);

  if (!stats) {
    let created = false;

    try {
      const firstCreatedPath = await fileSystem.mkdir(path, {
        recursive,
        mode: 0o700,
      });
      created = recursive ? firstCreatedPath !== undefined : true;
    } catch (error) {
      if (error?.code !== "EEXIST") {
        throw error;
      }
    }

    if (created && !isWindowsPlatform(platform)) {
      // `mode` is filtered by umask. Tightening a directory created by this
      // invocation establishes the exact required owner-only mode without
      // changing permissions on a pre-existing path.
      await fileSystem.chmod(path, 0o700);
    }

    stats = await fileSystem.lstat(path);
  }

  verifyManagedStats({
    stats,
    expectedType: "directory",
    platform,
    effectiveUserId,
  });
}

/** Read names only. Resolving unknown entry types in readdir can lose all siblings on one miss. */
async function listChildNamesIfPresent(fileSystem, path) {
  try {
    return await fileSystem.readdir(path);
  } catch (error) {
    if (isMissingPathError(error)) return [];
    throw error;
  }
}

/** Validate surviving children and account for every mandatory directory reached by this walk. */
async function verifyManagedTree({
  rootPath,
  directoryPath,
  pendingRequiredDirectories,
  fileSystem,
  platform,
  effectiveUserId,
}) {
  assertContainedPath(rootPath, directoryPath);
  const names = pendingRequiredDirectories.delete(directoryPath)
    ? await fileSystem.readdir(directoryPath)
    : await listChildNamesIfPresent(fileSystem, directoryPath);

  for (const name of names) {
    const entryPath = join(directoryPath, name);
    assertContainedPath(rootPath, entryPath);
    const stats = await readStatsIfPresent(fileSystem, entryPath);

    // Another cache can remove its completed probe or temporary artifact after
    // enumeration. Required directories still outstanding will fail the walk.
    if (!stats) {
      continue;
    }

    if (stats.isDirectory() && !stats.isSymbolicLink()) {
      verifyManagedStats({
        stats,
        expectedType: "directory",
        platform,
        effectiveUserId,
      });
      await verifyManagedTree({
        rootPath,
        directoryPath: entryPath,
        pendingRequiredDirectories,
        fileSystem,
        platform,
        effectiveUserId,
      });
      continue;
    }

    verifyManagedStats({
      stats,
      expectedType: "file",
      platform,
      effectiveUserId,
    });
  }
}

async function removeManagedDirectoryTree({
  rootPath,
  directoryPath,
  fileSystem,
  platform,
  effectiveUserId,
}) {
  assertContainedPath(rootPath, directoryPath);
  const directoryStats = await readStatsIfPresent(fileSystem, directoryPath);

  if (!directoryStats) {
    return;
  }

  verifyManagedStats({
    stats: directoryStats,
    expectedType: "directory",
    platform,
    effectiveUserId,
  });

  for (const entry of await fileSystem.readdir(directoryPath, {
    withFileTypes: true,
  })) {
    const entryPath = join(directoryPath, entry.name);
    assertContainedPath(rootPath, entryPath);
    const entryStats = await fileSystem.lstat(entryPath);

    if (entryStats.isDirectory() && !entryStats.isSymbolicLink()) {
      await removeManagedDirectoryTree({
        rootPath,
        directoryPath: entryPath,
        fileSystem,
        platform,
        effectiveUserId,
      });
      continue;
    }

    verifyManagedStats({
      stats: entryStats,
      expectedType: "file",
      platform,
      effectiveUserId,
    });
    await fileSystem.unlink(entryPath);
  }

  await fileSystem.rmdir(directoryPath);
}

async function writeFlushedPrivateFile({
  path,
  content,
  fileSystem,
  platform,
  effectiveUserId,
}) {
  const fileHandle = await fileSystem.open(path, "wx", 0o600);
  let operationError;

  try {
    if (!isWindowsPlatform(platform)) {
      await fileHandle.chmod(0o600);
    }

    await fileHandle.writeFile(content);
    await fileHandle.sync();
  } catch (error) {
    operationError = error;
  }

  try {
    await fileHandle.close();
  } catch (error) {
    operationError ??= error;
  }

  if (operationError) {
    throw operationError;
  }

  const stats = await fileSystem.lstat(path);
  verifyManagedStats({
    stats,
    expectedType: "file",
    platform,
    effectiveUserId,
  });
  return stats;
}

async function unlinkIfPresent(fileSystem, path) {
  try {
    await fileSystem.unlink(path);
  } catch (error) {
    if (!isMissingPathError(error)) {
      throw error;
    }
  }
}

function haveSameFileIdentity(leftStats, rightStats) {
  return leftStats.dev === rightStats.dev && leftStats.ino === rightStats.ino;
}

function getArtifactPath({ artifactSha256DirectoryPath, expectedSha256 }) {
  const digestDirectoryPath = join(
    artifactSha256DirectoryPath,
    expectedSha256.slice(0, 2),
  );

  return {
    digestDirectoryPath,
    artifactPath: join(digestDirectoryPath, `${expectedSha256}.json`),
  };
}

/** Return an identity-checked handle owned by the caller, or null if the file vanished. */
async function openManagedRegularFile({
  path,
  fileSystem,
  platform,
  effectiveUserId,
  openFlags = "r",
}) {
  const pathStats = await readStatsIfPresent(fileSystem, path);

  if (!pathStats) {
    return null;
  }

  verifyManagedStats({
    stats: pathStats,
    expectedType: "file",
    platform,
    effectiveUserId,
  });

  let fileHandle;
  try {
    fileHandle = await fileSystem.open(path, openFlags);
  } catch (error) {
    // Eviction can win after lstat. Only absence has the same meaning as a miss.
    if (isMissingPathError(error)) return null;
    throw error;
  }

  try {
    const openedStats = await fileHandle.stat();
    verifyManagedStats({
      stats: openedStats,
      expectedType: "file",
      platform,
      effectiveUserId,
    });

    // Comparing identities closes the lstat/open substitution window: a path
    // replaced by a link or another object is never accepted merely because
    // the object reached through it happens to contain digest-matching bytes.
    if (!haveSameFileIdentity(pathStats, openedStats)) {
      throw new Error("A managed cache file changed while it was opened.");
    }

    return { fileHandle, openedStats };
  } catch (error) {
    await fileHandle.close().catch(() => {});
    throw error;
  }
}

async function quarantineArtifactFile({
  artifactPath,
  artifactStats,
  expectedSha256,
  quarantineDirectoryPath,
  fileSystem,
  platform,
  effectiveUserId,
  randomIdentifier,
}) {
  const currentStats = await readStatsIfPresent(fileSystem, artifactPath);

  if (!currentStats || !haveSameFileIdentity(currentStats, artifactStats)) {
    return false;
  }

  verifyManagedStats({
    stats: currentStats,
    expectedType: "file",
    platform,
    effectiveUserId,
  });

  for (let attempt = 0; attempt < 8; attempt += 1) {
    const quarantinePath = join(
      quarantineDirectoryPath,
      `artifact-${expectedSha256}-${requireRandomIdentifier(randomIdentifier)}.json`,
    );

    try {
      // The already-probed hard-link operation gives quarantine the same
      // no-clobber guarantee as installation. Only after proving the linked
      // object is the corrupt object we read do we unlink the canonical name.
      await fileSystem.link(artifactPath, quarantinePath);
    } catch (error) {
      if (error?.code === "EEXIST") {
        continue;
      }

      if (isMissingPathError(error)) {
        return false;
      }

      throw error;
    }

    const quarantineStats = await fileSystem.lstat(quarantinePath);

    if (!haveSameFileIdentity(quarantineStats, artifactStats)) {
      await fileSystem.unlink(quarantinePath);
      return false;
    }

    try {
      await fileSystem.unlink(artifactPath);
    } catch (error) {
      if (!isMissingPathError(error)) {
        throw error;
      }
    }

    return true;
  }

  throw new Error("Unable to allocate a unique artifact quarantine name.");
}

async function readVerifiedArtifactFile({
  artifactPath,
  expectedByteLength,
  expectedSha256,
  quarantineDirectoryPath,
  fileSystem,
  platform,
  effectiveUserId,
  randomIdentifier,
  wallClockTime,
  signal,
}) {
  signal?.throwIfAborted();
  let openedFile;

  try {
    openedFile = await openManagedRegularFile({
      path: artifactPath,
      fileSystem,
      platform,
      effectiveUserId,
      openFlags: "r+",
    });
  } catch (error) {
    throw createInitializationError("UNSAFE_CACHE_DIRECTORY", error);
  }

  if (!openedFile) {
    return null;
  }

  const { fileHandle, openedStats } = openedFile;
  let bytes;
  let verified;

  try {
    bytes = await fileHandle.readFile();
    signal?.throwIfAborted();
    verified =
      bytes.byteLength === expectedByteLength &&
      (await calculateSha256(bytes)) === expectedSha256;

    if (verified) {
      // File-handle timestamps persist LRU recency without reopening a path
      // that another process could substitute after verification.
      const accessTime = wallClockTime();
      await fileHandle.utimes(accessTime, accessTime).catch(() => {});
    }
  } finally {
    await fileHandle.close();
  }

  if (verified) {
    return bytes;
  }

  signal?.throwIfAborted();
  await quarantineArtifactFile({
    artifactPath,
    artifactStats: openedStats,
    expectedSha256,
    quarantineDirectoryPath,
    fileSystem,
    platform,
    effectiveUserId,
    randomIdentifier,
  });
  return null;
}

async function removeInvocationTemporaryFile(fileSystem, temporaryPath) {
  try {
    await fileSystem.unlink(temporaryPath);
  } catch (error) {
    if (!isMissingPathError(error)) {
      throw error;
    }
  }
}

async function runNoClobberHardLinkCapabilityProbe({
  temporaryDirectoryPath,
  fileSystem,
  platform,
  effectiveUserId,
  randomIdentifier,
}) {
  const identifier = requireRandomIdentifier(randomIdentifier);
  const sourcePath = join(
    temporaryDirectoryPath,
    `capability-probe-${identifier}-source`,
  );
  const linkedPath = join(
    temporaryDirectoryPath,
    `capability-probe-${identifier}-linked`,
  );
  const sentinelPath = join(
    temporaryDirectoryPath,
    `capability-probe-${identifier}-sentinel`,
  );
  const sourceBytes = Buffer.from(
    "ontology-query-cache-hard-link-source",
    "utf8",
  );
  const sentinelBytes = Buffer.from(
    "ontology-query-cache-collision-sentinel",
    "utf8",
  );
  let failure;
  let failureCode = "UNSAFE_CACHE_DIRECTORY";

  try {
    await writeFlushedPrivateFile({
      path: sourcePath,
      content: sourceBytes,
      fileSystem,
      platform,
      effectiveUserId,
    });
    await writeFlushedPrivateFile({
      path: sentinelPath,
      content: sentinelBytes,
      fileSystem,
      platform,
      effectiveUserId,
    });

    failureCode = "UNSUPPORTED_CACHE_FILE_SYSTEM";
    await fileSystem.link(sourcePath, linkedPath);

    if (
      !Buffer.from(await fileSystem.readFile(linkedPath)).equals(sourceBytes)
    ) {
      throw new Error("The hard-link capability probe changed source bytes.");
    }

    let collisionError;

    try {
      await fileSystem.link(sourcePath, sentinelPath);
    } catch (error) {
      collisionError = error;
    }

    if (collisionError?.code !== "EEXIST") {
      throw new Error(
        "The hard-link capability probe did not preserve an existing destination.",
        { cause: collisionError },
      );
    }

    if (
      !Buffer.from(await fileSystem.readFile(sentinelPath)).equals(
        sentinelBytes,
      )
    ) {
      throw new Error(
        "The hard-link capability probe modified its collision sentinel.",
      );
    }
  } catch (error) {
    failure = error;
  }

  let cleanupError;

  for (const path of [linkedPath, sourcePath, sentinelPath]) {
    try {
      await unlinkIfPresent(fileSystem, path);
    } catch (error) {
      cleanupError ??= error;
    }
  }

  if (cleanupError) {
    throw createInitializationError("UNSAFE_CACHE_DIRECTORY", cleanupError);
  }

  if (failure) {
    throw createInitializationError(failureCode, failure);
  }
}

/**
 * Create and verify the private on-disk namespace for one artifact base URL.
 * No path-derived platform exception is allowed to escape this trust boundary.
 */
export async function createPersistentOntologyQueryArtifactCache({
  ontologyQueryArtifactCacheDirectoryPath,
  ontologyQueryArtifactBaseUrlSha256,
  maximumPersistentQueryArtifactCacheByteSize = DEFAULT_MAXIMUM_PERSISTENT_QUERY_ARTIFACT_CACHE_BYTE_SIZE,
  writeOperationalEvent = () => {},
  fileSystem = nodeFileSystem,
  platform = process.platform,
  effectiveUserId = typeof process.geteuid === "function"
    ? process.geteuid()
    : undefined,
  randomIdentifier = randomUUID,
  wallClockTime = () => new Date(),
  monotonicTimeMilliseconds = () => performance.now(),
  leaseAcquisitionTimeoutMilliseconds = 15_000,
  leaseStaleAfterMilliseconds = 30_000,
  leaseHeartbeatIntervalMilliseconds = 5_000,
  leaseRetryDelayMilliseconds = 50,
}) {
  requireSha256(
    ontologyQueryArtifactBaseUrlSha256,
    "ontologyQueryArtifactBaseUrlSha256",
  );
  requirePositiveSafeInteger(
    maximumPersistentQueryArtifactCacheByteSize,
    "maximumPersistentQueryArtifactCacheByteSize",
  );
  requireNonNegativeFiniteNumber(
    leaseAcquisitionTimeoutMilliseconds,
    "leaseAcquisitionTimeoutMilliseconds",
  );
  requireNonNegativeFiniteNumber(
    leaseStaleAfterMilliseconds,
    "leaseStaleAfterMilliseconds",
  );
  requireNonNegativeFiniteNumber(
    leaseHeartbeatIntervalMilliseconds,
    "leaseHeartbeatIntervalMilliseconds",
  );
  requireNonNegativeFiniteNumber(
    leaseRetryDelayMilliseconds,
    "leaseRetryDelayMilliseconds",
  );

  if (typeof monotonicTimeMilliseconds !== "function") {
    throw new TypeError("monotonicTimeMilliseconds must be a function.");
  }

  if (typeof writeOperationalEvent !== "function") {
    throw new TypeError("writeOperationalEvent must be a function.");
  }

  if (
    typeof ontologyQueryArtifactCacheDirectoryPath !== "string" ||
    !isAbsolute(ontologyQueryArtifactCacheDirectoryPath)
  ) {
    throw createInitializationError(
      "UNSAFE_CACHE_DIRECTORY",
      new TypeError("The cache root must be absolute."),
    );
  }

  const cacheRootPath = resolve(ontologyQueryArtifactCacheDirectoryPath);
  const repositoryRootPath = join(
    cacheRootPath,
    "repositories",
    ontologyQueryArtifactBaseUrlSha256,
  );
  const managedDirectoryPaths = [
    cacheRootPath,
    join(cacheRootPath, "repositories"),
    repositoryRootPath,
    join(repositoryRootPath, "artifacts"),
    join(repositoryRootPath, "artifacts", "sha256"),
    join(repositoryRootPath, "channels"),
    join(repositoryRootPath, "channels", "stable"),
    join(repositoryRootPath, "channels", "development"),
    join(repositoryRootPath, "locks"),
    join(repositoryRootPath, "locks", "artifacts"),
    join(repositoryRootPath, "locks", "channels"),
    join(repositoryRootPath, "quarantine"),
    join(repositoryRootPath, "temporary"),
  ];

  try {
    for (let index = 0; index < managedDirectoryPaths.length; index += 1) {
      const path = managedDirectoryPaths[index];
      assertContainedPath(cacheRootPath, path);
      await ensureManagedDirectory({
        path,
        recursive: index === 0,
        fileSystem,
        platform,
        effectiveUserId,
      });
    }

    const pendingRequiredDirectories = new Set(managedDirectoryPaths);
    await verifyManagedTree({
      rootPath: cacheRootPath,
      directoryPath: cacheRootPath,
      pendingRequiredDirectories,
      fileSystem,
      platform,
      effectiveUserId,
    });
    // A case-preserving volume can enumerate a different spelling. Let the
    // filesystem resolve the configured name without folding distinct POSIX paths.
    for (const path of pendingRequiredDirectories) {
      verifyManagedStats({
        stats: await fileSystem.lstat(path),
        expectedType: "directory",
        platform,
        effectiveUserId,
      });
      await fileSystem.readdir(path);
    }
  } catch (error) {
    if (error instanceof OntologyQueryArtifactCacheInitializationError) {
      throw error;
    }

    throw createInitializationError("UNSAFE_CACHE_DIRECTORY", error);
  }

  const temporaryDirectoryPath = join(repositoryRootPath, "temporary");
  const artifactSha256DirectoryPath = join(
    repositoryRootPath,
    "artifacts",
    "sha256",
  );
  const quarantineDirectoryPath = join(repositoryRootPath, "quarantine");
  const artifactLeaseParentDirectoryPath = join(
    repositoryRootPath,
    "locks",
    "artifacts",
  );
  const channelLeaseParentDirectoryPath = join(
    repositoryRootPath,
    "locks",
    "channels",
  );
  // One owner accounts for the shared byte budget, independent of population
  // and publication. Its temporary claims leave with the sweep lease.
  const sweepPath = join(artifactLeaseParentDirectoryPath, "eviction.lease");
  await runNoClobberHardLinkCapabilityProbe({
    temporaryDirectoryPath,
    fileSystem,
    platform,
    effectiveUserId,
    randomIdentifier,
  });

  function parseLeaseOwnerBytes(bytes) {
    if (bytes.byteLength > MAXIMUM_LEASE_OWNER_FILE_BYTE_LENGTH) {
      return null;
    }

    try {
      const owner = JSON.parse(Buffer.from(bytes).toString("utf8"));
      const propertyNames = Object.keys(owner ?? {}).sort();

      if (
        propertyNames.length !== 4 ||
        propertyNames[0] !== "leaseOwnerFormatVersion" ||
        propertyNames[1] !== "leaseOwnerKind" ||
        propertyNames[2] !== "ownerProcessId" ||
        propertyNames[3] !== "ownerToken" ||
        owner.leaseOwnerKind !== "universal_ontology_query_cache_lease_owner" ||
        owner.leaseOwnerFormatVersion !== 1 ||
        !Number.isSafeInteger(owner.ownerProcessId) ||
        owner.ownerProcessId < 0 ||
        !SAFE_RANDOM_IDENTIFIER_PATTERN.test(owner.ownerToken)
      ) {
        return null;
      }

      return owner;
    } catch {
      return null;
    }
  }

  async function readLeaseObservation(leaseDirectoryPath) {
    const leaseDirectoryStats = await readStatsIfPresent(
      fileSystem,
      leaseDirectoryPath,
    );

    if (!leaseDirectoryStats) {
      return null;
    }

    verifyManagedStats({
      stats: leaseDirectoryStats,
      expectedType: "directory",
      platform,
      effectiveUserId,
    });
    const ownerPath = join(leaseDirectoryPath, LEASE_OWNER_FILE_NAME);
    const openedOwner = await openManagedRegularFile({
      path: ownerPath,
      fileSystem,
      platform,
      effectiveUserId,
    });

    if (!openedOwner) {
      return {
        owner: null,
        lastHeartbeatMilliseconds: leaseDirectoryStats.mtimeMs,
      };
    }

    const { fileHandle, openedStats } = openedOwner;

    try {
      return {
        owner: parseLeaseOwnerBytes(await fileHandle.readFile()),
        lastHeartbeatMilliseconds: openedStats.mtimeMs,
      };
    } finally {
      await fileHandle.close();
    }
  }

  // Staleness only needs the heartbeat timestamp, so it is read from metadata
  // alone. Opening the owner file would leave a descendant handle on the lease
  // directory, which Windows refuses to rename, starving the owner of the
  // detach it performs when it releases.
  async function readLeaseHeartbeat(leaseDirectoryPath) {
    const leaseDirectoryStats = await readStatsIfPresent(
      fileSystem,
      leaseDirectoryPath,
    );

    if (!leaseDirectoryStats) {
      return null;
    }

    verifyManagedStats({
      stats: leaseDirectoryStats,
      expectedType: "directory",
      platform,
      effectiveUserId,
    });
    const ownerStats = await readStatsIfPresent(
      fileSystem,
      join(leaseDirectoryPath, LEASE_OWNER_FILE_NAME),
    );

    if (!ownerStats) {
      return { lastHeartbeatMilliseconds: leaseDirectoryStats.mtimeMs };
    }

    verifyManagedStats({
      stats: ownerStats,
      expectedType: "file",
      platform,
      effectiveUserId,
    });

    return { lastHeartbeatMilliseconds: ownerStats.mtimeMs };
  }

  function isCurrentHeartbeat(heartbeat, now) {
    return (
      now - heartbeat.lastHeartbeatMilliseconds <= leaseStaleAfterMilliseconds
    );
  }

  /** Keep lease inspection errors within the cache's path-redacted error contract. */
  async function inspectLeaseHeartbeat(leaseDirectoryPath) {
    try {
      return await readLeaseHeartbeat(leaseDirectoryPath);
    } catch (error) {
      throw createInitializationError("UNSAFE_CACHE_DIRECTORY", error);
    }
  }

  /** The shared sweep name is only an admission slot. Detach the observed token, never its successor. */
  function detachedLeasePath(path, reason) {
    const base = path.startsWith(sweepPath + sep) ? sweepPath : path;
    return `${base}.${reason}-${requireRandomIdentifier(randomIdentifier)}`;
  }

  async function tryReclaimStaleLease(leaseDirectoryPath) {
    const heartbeat = await inspectLeaseHeartbeat(leaseDirectoryPath);

    if (!heartbeat) {
      return true;
    }

    const currentWallClockMilliseconds =
      requireWallClockDate(wallClockTime).getTime();

    if (isCurrentHeartbeat(heartbeat, currentWallClockMilliseconds)) {
      return false;
    }

    const detachedLeaseDirectoryPath = detachedLeasePath(
      leaseDirectoryPath,
      "stale",
    );
    assertContainedPath(repositoryRootPath, detachedLeaseDirectoryPath);

    try {
      // A stale contender is allowed to act only after atomically detaching
      // the exact lease name. It never recursively deletes through a path that
      // a new owner can concurrently recreate and begin using.
      await fileSystem.rename(leaseDirectoryPath, detachedLeaseDirectoryPath);
    } catch (error) {
      if (isMissingPathError(error) || error?.code === "EEXIST") {
        return true;
      }

      throw createInitializationError("UNSAFE_CACHE_DIRECTORY", error);
    }

    // Detachment irrevocably retires a sweep's move destinations. A publisher
    // can already have observed the gap, even if a late heartbeat just arrived.
    const detachedHeartbeat = leaseDirectoryPath.startsWith(sweepPath + sep)
      ? null
      : await readLeaseHeartbeat(detachedLeaseDirectoryPath);
    if (
      detachedHeartbeat &&
      isCurrentHeartbeat(detachedHeartbeat, currentWallClockMilliseconds)
    ) {
      try {
        await fileSystem.rename(detachedLeaseDirectoryPath, leaseDirectoryPath);
      } catch (error) {
        if (error?.code !== "EEXIST") {
          throw createInitializationError("UNSAFE_CACHE_DIRECTORY", error);
        }
      }

      return false;
    }

    try {
      await removeManagedDirectoryTree({
        rootPath: repositoryRootPath,
        directoryPath: detachedLeaseDirectoryPath,
        fileSystem,
        platform,
        effectiveUserId,
      });
    } catch (error) {
      throw createInitializationError("UNSAFE_CACHE_DIRECTORY", error);
    }

    return true;
  }

  /** Never remove a nonempty slot, even if a different owner arrived during cleanup. */
  async function removeEmptySweepSlot() {
    try {
      await fileSystem.rmdir(sweepPath);
      return true;
    } catch (error) {
      if (isMissingPathError(error)) return true;
      if (error?.code === "ENOTEMPTY" || error?.code === "EEXIST") return false;
      throw error;
    }
  }

  async function acquireLease({ leaseDirectoryPath, signal, deferIfBusy }) {
    const acquisitionDeadline =
      monotonicTimeMilliseconds() + leaseAcquisitionTimeoutMilliseconds;

    while (true) {
      signal?.throwIfAborted();
      const sweeping = leaseDirectoryPath === sweepPath;
      if (sweeping) {
        const previous = await findSweepClaims();
        if (previous && !(await tryReclaimStaleLease(previous))) return null;
        if (!(await removeEmptySweepSlot())) return null;
      }
      const ownerToken = sweeping
        ? randomUUID()
        : requireRandomIdentifier(randomIdentifier);
      // Stage the entire sweep privately. If another owner wins admission,
      // cleanup must never use the shared name that now belongs to the winner.
      const setupPath = sweeping
        ? join(artifactLeaseParentDirectoryPath, `preparing-${ownerToken}`)
        : leaseDirectoryPath;
      let createdLeaseDirectory = false;
      let admittingSweep = false;

      try {
        await fileSystem.mkdir(setupPath, { mode: 0o700 });
        createdLeaseDirectory = true;

        if (!isWindowsPlatform(platform)) {
          await fileSystem.chmod(setupPath, 0o700);
        }

        const ownerDirectory = sweeping
          ? join(setupPath, ownerToken)
          : setupPath;
        if (sweeping) {
          await ensureManagedDirectory({
            path: ownerDirectory,
            fileSystem,
            platform,
            effectiveUserId,
          });
        }
        const owner = {
          leaseOwnerKind: "universal_ontology_query_cache_lease_owner",
          leaseOwnerFormatVersion: 1,
          ownerProcessId: process.pid,
          ownerToken,
        };
        await writeFlushedPrivateFile({
          path: join(ownerDirectory, LEASE_OWNER_FILE_NAME),
          content: Buffer.from(`${JSON.stringify(owner)}\n`, "utf8"),
          fileSystem,
          platform,
          effectiveUserId,
        });
        if (sweeping) {
          signal?.throwIfAborted();
          admittingSweep = true;
          await fileSystem.rename(setupPath, sweepPath);
        }
        return ownerToken;
      } catch (error) {
        if (createdLeaseDirectory) {
          try {
            await removeManagedDirectoryTree({
              rootPath: repositoryRootPath,
              directoryPath: setupPath,
              fileSystem,
              platform,
              effectiveUserId,
            });
          } catch (cleanupError) {
            throw createInitializationError(
              "UNSAFE_CACHE_DIRECTORY",
              cleanupError,
            );
          }

          signal?.throwIfAborted();
          if (
            admittingSweep &&
            (error?.code === "EEXIST" || error?.code === "ENOTEMPTY")
          )
            return null;
          // Windows also reports EPERM for a nonempty destination. Require
          // evidence of an admitted peer before treating it as contention.
          if (
            admittingSweep &&
            isWindowsPlatform(platform) &&
            error?.code === "EPERM"
          ) {
            const peer = await findSweepClaims();
            if (peer && (await readLeaseObservation(peer))?.owner) return null;
          }
          throw createInitializationError("UNSAFE_CACHE_DIRECTORY", error);
        }

        if (sweeping || error?.code !== "EEXIST") {
          throw createInitializationError("UNSAFE_CACHE_DIRECTORY", error);
        }
      }

      if (await tryReclaimStaleLease(leaseDirectoryPath)) {
        continue;
      }

      if (deferIfBusy) return null;

      if (monotonicTimeMilliseconds() >= acquisitionDeadline) {
        throw new Error(
          "Timed out acquiring an ontology query-artifact cache lease.",
        );
      }

      await waitForDelay(leaseRetryDelayMilliseconds, signal);
    }
  }

  async function heartbeatLease({ leaseDirectoryPath, ownerToken }) {
    const ownerPath = join(leaseDirectoryPath, LEASE_OWNER_FILE_NAME);
    const openedOwner = await openManagedRegularFile({
      path: ownerPath,
      fileSystem,
      platform,
      effectiveUserId,
      openFlags: "r+",
    });

    if (!openedOwner) {
      return false;
    }

    const { fileHandle } = openedOwner;

    try {
      const owner = parseLeaseOwnerBytes(await fileHandle.readFile());

      if (owner?.ownerToken !== ownerToken) {
        return false;
      }

      const heartbeatTime = requireWallClockDate(wallClockTime);
      await fileHandle.utimes(heartbeatTime, heartbeatTime);
      return true;
    } finally {
      await fileHandle.close();
    }
  }

  async function releaseLease({ leaseDirectoryPath, ownerToken }) {
    const observation = await readLeaseObservation(leaseDirectoryPath);

    if (observation?.owner?.ownerToken !== ownerToken) {
      return false;
    }

    const detachedLeaseDirectoryPath = detachedLeasePath(
      leaseDirectoryPath,
      "release",
    );
    assertContainedPath(repositoryRootPath, detachedLeaseDirectoryPath);

    let detached = false;

    for (let attempt = 0; attempt < 20 && !detached; attempt += 1) {
      try {
        await fileSystem.rename(leaseDirectoryPath, detachedLeaseDirectoryPath);
        detached = true;
      } catch (error) {
        if (isMissingPathError(error)) {
          return false;
        }

        if (isTransientWindowsRenameError(error, platform)) {
          // Windows may briefly deny a directory rename while a contender is
          // closing the owner-file handle it used to observe the lease.
          await waitForDelay(Math.max(1, leaseRetryDelayMilliseconds));
          continue;
        }

        throw error;
      }
    }

    if (!detached) {
      throw new Error(
        "Unable to detach an owned ontology query-artifact cache lease.",
      );
    }

    const detachedObservation = await readLeaseObservation(
      detachedLeaseDirectoryPath,
    );

    if (detachedObservation?.owner?.ownerToken !== ownerToken) {
      try {
        await fileSystem.rename(detachedLeaseDirectoryPath, leaseDirectoryPath);
      } catch (error) {
        if (error?.code !== "EEXIST") {
          throw error;
        }
      }

      return false;
    }

    await removeManagedDirectoryTree({
      rootPath: repositoryRootPath,
      directoryPath: detachedLeaseDirectoryPath,
      fileSystem,
      platform,
      effectiveUserId,
    });
    return true;
  }

  /** Writes wait for ownership. Optional eviction can yield to another live owner. */
  async function withLease({
    leaseDirectoryPath,
    signal,
    operation,
    deferIfBusy = false,
  }) {
    if (typeof operation !== "function") {
      throw new TypeError("operation must be a function.");
    }

    signal?.throwIfAborted();
    assertContainedPath(repositoryRootPath, leaseDirectoryPath);
    const ownerToken = await acquireLease({
      leaseDirectoryPath,
      signal,
      deferIfBusy,
    });
    if (ownerToken === null) {
      signal?.throwIfAborted();
      return;
    }
    const ownedDirectory =
      leaseDirectoryPath === sweepPath
        ? join(sweepPath, ownerToken)
        : leaseDirectoryPath;
    let heartbeatFailure;
    let pendingHeartbeat = Promise.resolve();
    const heartbeatTimer = setInterval(() => {
      pendingHeartbeat = pendingHeartbeat
        .then(async () => {
          if (
            !(await heartbeatLease({
              leaseDirectoryPath: ownedDirectory,
              ownerToken,
            }))
          ) {
            throw new Error(
              "Ontology query-artifact cache lease ownership was lost.",
            );
          }
        })
        .catch((error) => {
          heartbeatFailure ??= error;
        });
    }, leaseHeartbeatIntervalMilliseconds);
    heartbeatTimer.unref?.();
    let result;
    let operationError;

    try {
      result = await operation(ownerToken);
    } catch (error) {
      operationError = error;
    } finally {
      clearInterval(heartbeatTimer);
      await pendingHeartbeat;

      try {
        const released = await releaseLease({
          leaseDirectoryPath: ownedDirectory,
          ownerToken,
        });
        if (released && leaseDirectoryPath === sweepPath)
          await removeEmptySweepSlot();

        if (!released) {
          heartbeatFailure ??= new Error(
            "Ontology query-artifact cache lease ownership was lost.",
          );
        }
      } catch (error) {
        heartbeatFailure ??= error;
      }
    }

    if (operationError) {
      throw operationError;
    }

    if (heartbeatFailure) {
      throw heartbeatFailure;
    }

    return result;
  }

  async function readVerifiedArtifact({
    expectedByteLength,
    expectedSha256,
    signal,
  }) {
    signal?.throwIfAborted();
    requirePositiveSafeInteger(expectedByteLength, "expectedByteLength");
    requireSha256(expectedSha256, "expectedSha256");
    const { artifactPath } = getArtifactPath({
      artifactSha256DirectoryPath,
      expectedSha256,
    });
    assertContainedPath(repositoryRootPath, artifactPath);

    return readVerifiedArtifactFile({
      artifactPath,
      expectedByteLength,
      expectedSha256,
      quarantineDirectoryPath,
      fileSystem,
      platform,
      effectiveUserId,
      randomIdentifier,
      wallClockTime,
      signal,
    });
  }

  async function installVerifiedArtifact({
    bytes,
    expectedByteLength,
    expectedSha256,
    signal,
  }) {
    signal?.throwIfAborted();
    requirePositiveSafeInteger(expectedByteLength, "expectedByteLength");
    requireSha256(expectedSha256, "expectedSha256");
    const ownedBytes = copyBytes(bytes);
    await verifyCanonicalArtifactReference({
      bytes: ownedBytes,
      expectedByteLength,
      expectedSha256,
    });
    signal?.throwIfAborted();

    const { digestDirectoryPath, artifactPath } = getArtifactPath({
      artifactSha256DirectoryPath,
      expectedSha256,
    });
    assertContainedPath(repositoryRootPath, digestDirectoryPath);
    assertContainedPath(repositoryRootPath, artifactPath);

    try {
      await ensureManagedDirectory({
        path: digestDirectoryPath,
        fileSystem,
        platform,
        effectiveUserId,
      });
    } catch (error) {
      throw createInitializationError("UNSAFE_CACHE_DIRECTORY", error);
    }

    const temporaryPath = join(
      temporaryDirectoryPath,
      `artifact-${expectedSha256}-${requireRandomIdentifier(randomIdentifier)}.json`,
    );
    assertContainedPath(repositoryRootPath, temporaryPath);
    let operationError;

    try {
      await writeFlushedPrivateFile({
        path: temporaryPath,
        content: ownedBytes,
        fileSystem,
        platform,
        effectiveUserId,
      });
      signal?.throwIfAborted();

      let installed = false;

      for (let attempt = 0; attempt < 8 && !installed; attempt += 1) {
        try {
          // Hard-linking a fully flushed same-filesystem temporary file is
          // the commit point. It creates the digest name or fails without
          // replacing any existing bytes on both advertised host families.
          await fileSystem.link(temporaryPath, artifactPath);
          installed = true;
        } catch (error) {
          const verifiedWinner = await readVerifiedArtifact({
            expectedByteLength,
            expectedSha256,
            signal,
          });

          if (verifiedWinner) {
            // A platform error can be ambiguous after the directory entry was
            // created. Exact verification is sufficient regardless of whether
            // the expected race signal was EEXIST or an indeterminate I/O code.
            installed = true;
          } else if (error?.code !== "EEXIST") {
            throw error;
          }
        }
      }

      if (!installed) {
        throw new Error(
          "Unable to install an immutable artifact after repeated races.",
        );
      }

      signal?.throwIfAborted();
    } catch (error) {
      operationError = error;
    }

    try {
      await removeInvocationTemporaryFile(fileSystem, temporaryPath);
    } catch (error) {
      operationError ??= error;
    }

    if (operationError) {
      throw operationError;
    }
  }

  /** Readers may use surviving generations. Eviction requires a complete listing. */
  async function listChannelStateGenerations(ontologyQueryArtifactChannelName) {
    const channelDirectoryPath = join(
      repositoryRootPath,
      "channels",
      ontologyQueryArtifactChannelName,
    );
    const generations = [];
    let complete = true;

    try {
      for (const name of await fileSystem.readdir(channelDirectoryPath)) {
        const entryPath = join(channelDirectoryPath, name);
        assertContainedPath(repositoryRootPath, entryPath);
        const stats = await readStatsIfPresent(fileSystem, entryPath);
        if (!stats) {
          complete = false;
          continue;
        }
        verifyManagedStats({
          stats,
          expectedType: "file",
          platform,
          effectiveUserId,
        });
        const match = CHANNEL_STATE_FILE_NAME_PATTERN.exec(name);

        if (!match) {
          continue;
        }

        const generation = Number(match[1]);

        if (!Number.isSafeInteger(generation) || generation < 1) {
          throw new Error("A channel-state generation is outside safe range.");
        }

        generations.push({
          generation,
          path: entryPath,
          stats,
        });
      }
    } catch (error) {
      throw createInitializationError("UNSAFE_CACHE_DIRECTORY", error);
    }

    // Older writers could replay one successful link under another generation
    // number. Only links beyond those completed names indicate a reservation.
    const aliasesByIdentity = new Map();
    for (const entry of generations) {
      const key = `${entry.stats.dev}:${entry.stats.ino}`;
      if (!aliasesByIdentity.has(key)) aliasesByIdentity.set(key, []);
      aliasesByIdentity.get(key).push(entry);
    }
    for (const aliases of aliasesByIdentity.values()) {
      if (aliases.every(({ stats }) => stats.nlink <= aliases.length)) continue;
      // Refresh an ambiguous group together. A removed or replaced name must
      // not explain a surviving link that belongs to a publisher's staging file.
      let candidates = aliases;
      while (candidates.length) {
        const survivors = [];
        try {
          for (const entry of candidates) {
            const current = await readStatsIfPresent(fileSystem, entry.path);
            if (!current || !haveSameFileIdentity(entry.stats, current)) {
              complete = false;
              entry.provisional = true;
              continue;
            }
            verifyManagedStats({
              stats: current,
              expectedType: "file",
              platform,
              effectiveUserId,
            });
            entry.stats = current;
            survivors.push(entry);
          }
        } catch (error) {
          throw createInitializationError("UNSAFE_CACHE_DIRECTORY", error);
        }
        // Only a strictly smaller group can require another pass. A link count
        // sampled before the loss cannot classify the reduced group.
        if (survivors.length < candidates.length) {
          candidates = survivors;
          continue;
        }
        const provisional = survivors.some(
          ({ stats }) => stats.nlink > survivors.length,
        );
        for (const entry of survivors) entry.provisional = provisional;
        break;
      }
    }
    generations.sort((left, right) => right.generation - left.generation);
    return { generations, complete };
  }

  /** Missing (undefined) signals a stale listing. Invalid retained bytes (null) confer no protection. */
  async function readChannelStateGeneration({
    generationPath,
    expectedStats,
    ontologyQueryArtifactChannelName,
    validateReferencedArtifacts,
    signal,
  }) {
    signal?.throwIfAborted();
    let openedState;

    try {
      openedState = await openManagedRegularFile({
        path: generationPath,
        fileSystem,
        platform,
        effectiveUserId,
      });
    } catch (error) {
      throw createInitializationError("UNSAFE_CACHE_DIRECTORY", error);
    }

    if (!openedState) {
      return undefined;
    }

    const { fileHandle, openedStats } = openedState;
    let state;

    try {
      // Generation numbers can be reused after retirement. Eligibility belongs
      // to the observed file, not to the next occupant of its pathname.
      if (!haveSameFileIdentity(openedStats, expectedStats)) return undefined;
      if (
        openedStats.size < 1 ||
        openedStats.size >
          MAX_ONTOLOGY_QUERY_CHANNEL_LAST_KNOWN_GOOD_STATE_BYTE_LENGTH
      ) {
        return null;
      }

      const bytes = await fileHandle.readFile();
      signal?.throwIfAborted();

      try {
        state = parseOntologyQueryChannelLastKnownGoodStateBytes(bytes);
      } catch {
        return null;
      }
    } finally {
      await fileHandle.close();
    }

    if (
      state.ontologyQueryArtifactBaseUrlSha256 !==
        ontologyQueryArtifactBaseUrlSha256 ||
      state.ontologyQueryArtifactChannelName !==
        ontologyQueryArtifactChannelName
    ) {
      return null;
    }

    if (!validateReferencedArtifacts) {
      return state;
    }

    const manifestBytes = await readVerifiedArtifact({
      expectedByteLength:
        state.ontologyQueryChannelManifestReference.byteLength,
      expectedSha256: state.ontologyQueryChannelManifestReference.sha256,
      signal,
    });
    const catalogBytes = await readVerifiedArtifact({
      expectedByteLength: state.ontologyQueryCatalogReference.byteLength,
      expectedSha256: state.ontologyQueryCatalogReference.sha256,
      signal,
    });

    return manifestBytes && catalogBytes ? state : null;
  }

  async function readLastKnownGoodChannelState({
    ontologyQueryArtifactChannelName,
    signal,
  }) {
    requireOntologyQueryArtifactChannelName(ontologyQueryArtifactChannelName);
    signal?.throwIfAborted();

    const { generations } = await listChannelStateGenerations(
      ontologyQueryArtifactChannelName,
    );
    for (const generation of generations) {
      if (generation.provisional) continue;
      const state = await readChannelStateGeneration({
        generationPath: generation.path,
        expectedStats: generation.stats,
        ontologyQueryArtifactChannelName,
        validateReferencedArtifacts: true,
        signal,
      });

      if (state) {
        return state;
      }
    }

    return null;
  }

  async function assertStateReferencedArtifactsArePresent(state, signal) {
    const manifestBytes = await readVerifiedArtifact({
      expectedByteLength:
        state.ontologyQueryChannelManifestReference.byteLength,
      expectedSha256: state.ontologyQueryChannelManifestReference.sha256,
      signal,
    });
    const catalogBytes = await readVerifiedArtifact({
      expectedByteLength: state.ontologyQueryCatalogReference.byteLength,
      expectedSha256: state.ontologyQueryCatalogReference.sha256,
      signal,
    });

    if (!manifestBytes || !catalogBytes) {
      throw new Error(
        "A last-known-good state referenced artifact is absent or corrupt.",
      );
    }
  }

  /** Remove only the observed generation, leaving any later occupant in place. */
  async function unlinkObservedGeneration(path, linkedFileStats) {
    const current = await readStatsIfPresent(fileSystem, path);
    if (current && haveSameFileIdentity(current, linkedFileStats)) {
      await unlinkIfPresent(fileSystem, path);
    }
  }

  /** Count only accepted generations. Two newer recovery points supersede abandoned reservations. */
  async function pruneChannelStateGenerations({
    ontologyQueryArtifactChannelName,
    committedGenerationPath,
    linkedFileStats,
    ownerToken,
    signal,
  }) {
    const { generations } = await listChannelStateGenerations(
      ontologyQueryArtifactChannelName,
    );
    const retainedGenerationPaths = new Set();
    const superseded = [];

    for (const generation of generations) {
      signal?.throwIfAborted();
      if (retainedGenerationPaths.size === 2) {
        superseded.push(generation);
        continue;
      }
      if (generation.provisional) continue;
      const current = generation.path === committedGenerationPath;
      // Publication and retention are separate observations. A referenced
      // object can disappear between validation and dropping the staging name.
      const valid =
        (!current || haveSameFileIdentity(linkedFileStats, generation.stats)) &&
        (await readChannelStateGeneration({
          generationPath: generation.path,
          expectedStats: generation.stats,
          ontologyQueryArtifactChannelName,
          validateReferencedArtifacts: true,
          signal,
        }));

      if (valid) {
        retainedGenerationPaths.add(generation.path);
      } else {
        superseded.push(generation);
      }
    }

    await assertChannelOwnership(ontologyQueryArtifactChannelName, ownerToken);
    if (!retainedGenerationPaths.has(committedGenerationPath)) {
      await unlinkObservedGeneration(committedGenerationPath, linkedFileStats);
      throw new Error(
        "The accepted channel generation changed before retention.",
      );
    }

    for (const generation of superseded) {
      signal?.throwIfAborted();
      await assertChannelOwnership(
        ontologyQueryArtifactChannelName,
        ownerToken,
      );
      await unlinkObservedGeneration(generation.path, generation.stats);
    }
  }

  function channelLeasePath(name) {
    return join(channelLeaseParentDirectoryPath, `${name}.lease`);
  }

  async function assertChannelOwnership(name, ownerToken) {
    const lease = await readLeaseObservation(channelLeasePath(name));
    if (lease?.owner?.ownerToken !== ownerToken)
      throw new Error("Channel ownership changed during publication.");
  }

  async function installLastKnownGoodChannelState({ state, signal }) {
    signal?.throwIfAborted();
    const canonicalStateBytes =
      serializeCanonicalOntologyQueryChannelLastKnownGoodState(state);
    const canonicalState =
      parseOntologyQueryChannelLastKnownGoodStateBytes(canonicalStateBytes);

    if (
      canonicalState.ontologyQueryArtifactBaseUrlSha256 !==
      ontologyQueryArtifactBaseUrlSha256
    ) {
      throw new TypeError(
        "The channel state base-URL identity does not match this cache namespace.",
      );
    }

    const ontologyQueryArtifactChannelName =
      requireOntologyQueryArtifactChannelName(
        canonicalState.ontologyQueryArtifactChannelName,
      );
    const references = [
      canonicalState.ontologyQueryChannelManifestReference.sha256,
      canonicalState.ontologyQueryCatalogReference.sha256,
    ];
    await assertStateReferencedArtifactsArePresent(canonicalState, signal);
    return withLease({
      leaseDirectoryPath: channelLeasePath(ontologyQueryArtifactChannelName),
      signal,
      async operation(ownerToken) {
        const admissionDirectory = join(
          channelLeasePath(ontologyQueryArtifactChannelName),
          `publishing-${ownerToken}`,
        );
        await ensureManagedDirectory({
          path: admissionDirectory,
          fileSystem,
          platform,
          effectiveUserId,
        });
        await assertChannelOwnership(
          ontologyQueryArtifactChannelName,
          ownerToken,
        );
        await waitForPriorEvictions(references, signal);
        // Revalidate after waiting for the lease so eviction or a corrupting
        // failure cannot create a newly published incomplete state.
        await assertStateReferencedArtifactsArePresent(canonicalState, signal);
        const temporaryPath = join(
          temporaryDirectoryPath,
          `channel-state-${ontologyQueryArtifactChannelName}-${requireRandomIdentifier(randomIdentifier)}.json`,
        );
        assertContainedPath(repositoryRootPath, temporaryPath);
        const admittedPath = join(
          admissionDirectory,
          `channel-state-${ontologyQueryArtifactChannelName}.json`,
        );
        let operationError;
        let committedGenerationPath;
        let linkedFileStats;

        try {
          linkedFileStats = await writeFlushedPrivateFile({
            path: temporaryPath,
            content: canonicalStateBytes,
            fileSystem,
            platform,
            effectiveUserId,
          });
          signal?.throwIfAborted();
          for (let attempt = 0; attempt < 8; attempt += 1) {
            const { generations } = await listChannelStateGenerations(
              ontologyQueryArtifactChannelName,
            );
            const nextGeneration = (generations[0]?.generation ?? 0) + 1;

            if (!Number.isSafeInteger(nextGeneration)) {
              throw new Error(
                "The channel-state generation space is exhausted.",
              );
            }

            const generationPath = join(
              repositoryRootPath,
              "channels",
              ontologyQueryArtifactChannelName,
              `state-${String(nextGeneration).padStart(16, "0")}.json`,
            );
            assertContainedPath(repositoryRootPath, generationPath);

            try {
              // State is append-only: the hard link creates a fresh generation
              // and never relies on replace-existing rename semantics.
              await fileSystem.link(temporaryPath, generationPath);
              committedGenerationPath = generationPath;
              break;
            } catch (error) {
              // A replayed link can report a collision with its own successful first attempt.
              const existing = await readStatsIfPresent(
                fileSystem,
                generationPath,
              );
              if (existing && haveSameFileIdentity(existing, linkedFileStats)) {
                committedGenerationPath = generationPath;
                break;
              }
              if (error?.code !== "EEXIST") throw error;
            }
          }

          if (!committedGenerationPath) {
            throw new Error(
              "Unable to allocate a channel-state generation after repeated races.",
            );
          }
          // A delayed writer may have missed a sweep before the link. Once
          // visible, the generation protects its references against later scans.
          try {
            await waitForPriorEvictions(references, signal);
            // Both names remain until validation completes. The move into this
            // lease's private directory fails if a successor has taken ownership.
            const verified = await readChannelStateGeneration({
              generationPath: committedGenerationPath,
              expectedStats: linkedFileStats,
              ontologyQueryArtifactChannelName,
              validateReferencedArtifacts: true,
              signal,
            });
            if (!verified)
              throw new Error(
                "The new channel generation could not be verified after installation.",
              );
            await assertChannelOwnership(
              ontologyQueryArtifactChannelName,
              ownerToken,
            );
            signal?.throwIfAborted();
            try {
              await fileSystem.rename(temporaryPath, admittedPath);
            } catch (error) {
              const accepted = await readStatsIfPresent(
                fileSystem,
                admittedPath,
              );
              if (!accepted || !haveSameFileIdentity(accepted, linkedFileStats))
                throw error;
            }
          } catch (error) {
            // A lost rename acknowledgment can outlive the admitted path if
            // a successor already released it. Roll back only a reservation
            // that still has our original, unadmitted staging link.
            const staged = await readStatsIfPresent(fileSystem, temporaryPath);
            if (staged && haveSameFileIdentity(staged, linkedFileStats)) {
              await unlinkObservedGeneration(
                committedGenerationPath,
                linkedFileStats,
              );
            }
            throw error;
          }
        } catch (error) {
          operationError = error;
        }

        if (operationError && linkedFileStats) {
          // A failed rollback or an unobservable link result must not make
          // unverified bytes eligible by dropping the remaining staging name.
          const staged = await readStatsIfPresent(fileSystem, temporaryPath);
          if (
            staged &&
            (staged.nlink > 1 || !haveSameFileIdentity(staged, linkedFileStats))
          ) {
            throw operationError;
          }
        }
        try {
          await removeInvocationTemporaryFile(
            fileSystem,
            operationError ? temporaryPath : admittedPath,
          );
        } catch (error) {
          operationError ??= error;
        }

        if (operationError) {
          throw operationError;
        }

        await pruneChannelStateGenerations({
          ontologyQueryArtifactChannelName,
          committedGenerationPath,
          linkedFileStats,
          ownerToken,
          signal,
        });
      },
    });
  }

  function artifactLeasePath(expectedSha256) {
    return join(artifactLeaseParentDirectoryPath, `${expectedSha256}.lease`);
  }

  function withArtifactPopulationLease({ expectedSha256, signal, operation }) {
    requireSha256(expectedSha256, "expectedSha256");
    if (typeof operation !== "function")
      throw new TypeError("operation must be a function.");
    return withLease({
      leaseDirectoryPath: artifactLeasePath(expectedSha256),
      signal,
      async operation() {
        await waitForPriorEvictions([expectedSha256], signal);
        signal?.throwIfAborted();
        return operation();
      },
    });
  }

  async function listCanonicalArtifactFiles() {
    const artifactFiles = [];

    try {
      for (const digestDirectoryName of await fileSystem.readdir(
        artifactSha256DirectoryPath,
      )) {
        const digestDirectoryPath = join(
          artifactSha256DirectoryPath,
          digestDirectoryName,
        );
        assertContainedPath(repositoryRootPath, digestDirectoryPath);
        const digestDirectoryStats = await readStatsIfPresent(
          fileSystem,
          digestDirectoryPath,
        );
        if (!digestDirectoryStats) continue;
        verifyManagedStats({
          stats: digestDirectoryStats,
          expectedType: "directory",
          platform,
          effectiveUserId,
        });

        if (!ARTIFACT_DIGEST_DIRECTORY_NAME_PATTERN.test(digestDirectoryName)) {
          throw new Error(
            "The artifact cache contains an unexpected digest directory.",
          );
        }

        for (const artifactName of await listChildNamesIfPresent(
          fileSystem,
          digestDirectoryPath,
        )) {
          const artifactPath = join(digestDirectoryPath, artifactName);
          assertContainedPath(repositoryRootPath, artifactPath);
          const artifactStats = await readStatsIfPresent(
            fileSystem,
            artifactPath,
          );
          if (!artifactStats) continue;
          verifyManagedStats({
            stats: artifactStats,
            expectedType: "file",
            platform,
            effectiveUserId,
          });
          const match = ARTIFACT_FILE_NAME_PATTERN.exec(artifactName);

          if (
            !match ||
            match[1].slice(0, 2) !== digestDirectoryName ||
            !Number.isSafeInteger(artifactStats.size) ||
            artifactStats.size < 0
          ) {
            throw new Error(
              "The artifact cache contains an unexpected artifact file.",
            );
          }

          artifactFiles.push({
            expectedSha256: match[1],
            path: artifactPath,
            stats: artifactStats,
          });
        }
      }
    } catch (error) {
      throw createInitializationError("UNSAFE_CACHE_DIRECTORY", error);
    }

    return artifactFiles;
  }

  /** Return false when a writer may have published a replacement outside the listing. */
  async function addRetainedStateArtifactProtection(
    protectedArtifactSha256Values,
    signal,
  ) {
    for (const ontologyQueryArtifactChannelName of ONTOLOGY_QUERY_ARTIFACT_CHANNEL_NAME_VALUES) {
      const { generations, complete } = await listChannelStateGenerations(
        ontologyQueryArtifactChannelName,
      );
      if (!complete) return false;
      for (const generation of generations) {
        signal?.throwIfAborted();
        const state = await readChannelStateGeneration({
          generationPath: generation.path,
          expectedStats: generation.stats,
          ontologyQueryArtifactChannelName,
          validateReferencedArtifacts: false,
          signal,
        });

        if (state === undefined) return false;
        if (state) {
          protectedArtifactSha256Values.add(
            state.ontologyQueryChannelManifestReference.sha256,
          );
          protectedArtifactSha256Values.add(
            state.ontologyQueryCatalogReference.sha256,
          );
        }
      }
    }
    return true;
  }

  async function writeCacheOperationalEvent(event) {
    try {
      await writeOperationalEvent(Object.freeze(event));
    } catch {
      // Observability is deliberately best effort. A callback failure must not
      // turn safe cache cleanup into a query or process failure.
    }
  }

  /** Find the current sweep by its immutable token directory, tolerating ordinary turnover. */
  async function findSweepClaims() {
    // The token directory is published atomically with the sweep. A normal
    // handoff cannot mix owner metadata with a successor's opened handle.
    const sweep = await readStatsIfPresent(fileSystem, sweepPath);
    if (!sweep) return;
    verifyManagedStats({
      stats: sweep,
      expectedType: "directory",
      platform,
      effectiveUserId,
    });
    const tokens = await listChildNamesIfPresent(fileSystem, sweepPath);
    if (!tokens.length) return;
    if (
      tokens.length !== 1 ||
      !SAFE_RANDOM_IDENTIFIER_PATTERN.test(tokens[0])
    ) {
      throw new Error("Unexpected eviction claim directory.");
    }
    const claims = join(sweepPath, tokens[0]);
    const directory = await readStatsIfPresent(fileSystem, claims);
    if (!directory) return;
    verifyManagedStats({
      stats: directory,
      expectedType: "directory",
      platform,
      effectiveUserId,
    });
    return claims;
  }

  /** Under a publication or population lease, veto proposals and wait for any active removal. */
  async function waitForPriorEvictions(digests, signal) {
    try {
      const claims = await findSweepClaims();
      if (!claims) return;
      const deadline =
        monotonicTimeMilliseconds() + leaseAcquisitionTimeoutMilliseconds;
      for (const digest of digests) {
        const proposed = join(claims, `${digest}.pending`);
        const active = join(claims, `${digest}.active`);
        const claim = await readStatsIfPresent(fileSystem, proposed);
        if (claim) {
          const owner = await readStatsIfPresent(
            fileSystem,
            join(claims, LEASE_OWNER_FILE_NAME),
          );
          if (owner && haveSameFileIdentity(owner, claim)) {
            // Either this unlink or the sweep's rename wins. Never cancel an active removal.
            await unlinkIfPresent(fileSystem, proposed);
          }
        }
        while (await readStatsIfPresent(fileSystem, active)) {
          signal?.throwIfAborted();
          // A heartbeat alone cannot fence a delayed owner on another host.
          // Detachment makes the destination of any outstanding move disappear.
          if (
            (await tryReclaimStaleLease(claims)) &&
            !(await readStatsIfPresent(fileSystem, active))
          )
            break;
          if (monotonicTimeMilliseconds() >= deadline) {
            throw new Error(
              "Timed out waiting for an active artifact removal.",
            );
          }
          await waitForDelay(leaseRetryDelayMilliseconds, signal);
        }
      }
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof OntologyQueryArtifactCacheInitializationError)
        throw error;
      throw createInitializationError("UNSAFE_CACHE_DIRECTORY", error);
    }
  }

  async function hasLiveLease(path) {
    const heartbeat = await inspectLeaseHeartbeat(path);
    if (!heartbeat) return false;
    return isCurrentHeartbeat(
      heartbeat,
      requireWallClockDate(wallClockTime).getTime(),
    );
  }

  /** A publisher that took its channel first has priority over best-effort deletion. */
  async function hasChannelWriter(signal) {
    for (const channel of ONTOLOGY_QUERY_ARTIFACT_CHANNEL_NAME_VALUES) {
      signal?.throwIfAborted();
      const busy = await hasLiveLease(channelLeasePath(channel));
      signal?.throwIfAborted();
      if (busy) return true;
    }
    return false;
  }

  /** A stale generation listing defers the sweep. Only over-budget candidates need an eviction lease. */
  async function prune({ protectedArtifactSha256Values = [], signal }) {
    signal?.throwIfAborted();

    if (
      protectedArtifactSha256Values === null ||
      typeof protectedArtifactSha256Values === "string" ||
      typeof protectedArtifactSha256Values[Symbol.iterator] !== "function"
    ) {
      throw new TypeError(
        "protectedArtifactSha256Values must be an iterable of SHA-256 digests.",
      );
    }

    const callerProtected = new Set();

    for (const value of protectedArtifactSha256Values) {
      callerProtected.add(
        requireSha256(value, "protectedArtifactSha256Values entry"),
      );
    }

    // A concurrent rotation can retire an observed generation and introduce
    // new references. Defer deletion until the next complete protection scan.
    const observed = new Set();
    if (!(await addRetainedStateArtifactProtection(observed, signal))) {
      signal?.throwIfAborted();
      return;
    }
    const observedFiles = await listCanonicalArtifactFiles();
    const observedSize = observedFiles.reduce(
      (total, artifact) => total + artifact.stats.size,
      0,
    );
    signal?.throwIfAborted();
    if (
      observedSize <= maximumPersistentQueryArtifactCacheByteSize ||
      observedFiles.every(
        (artifact) =>
          callerProtected.has(artifact.expectedSha256) ||
          observed.has(artifact.expectedSha256),
      )
    )
      return;

    const busy = await hasChannelWriter(signal);
    signal?.throwIfAborted();
    if (busy) return;
    try {
      await withLease({
        leaseDirectoryPath: sweepPath,
        signal,
        deferIfBusy: true,
        operation: (ownerToken) =>
          evictOverBudgetArtifacts(callerProtected, signal, ownerToken),
      });
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof OntologyQueryArtifactCacheInitializationError)
        throw error;
      throw createInitializationError("UNSAFE_CACHE_DIRECTORY", error);
    }
    signal?.throwIfAborted();
  }

  /** Recount after admission. A preceding owner may already have removed the excess. */
  async function evictOverBudgetArtifacts(callerProtected, signal, ownerToken) {
    // A replacement owner gets a different directory. A suspended predecessor
    // cannot link, activate or remove claims in that successor's namespace.
    const claims = join(sweepPath, ownerToken);
    const sweepOwnerPath = join(claims, LEASE_OWNER_FILE_NAME);
    const sweep = await readLeaseObservation(claims);
    if (sweep?.owner?.ownerToken !== ownerToken) return;
    const artifactFiles = await listCanonicalArtifactFiles();
    let remainingBytes = artifactFiles.reduce(
      (sum, file) => sum + file.stats.size,
      0,
    );
    if (remainingBytes <= maximumPersistentQueryArtifactCacheByteSize) return;
    artifactFiles.sort(
      (left, right) =>
        left.stats.mtimeMs - right.stats.mtimeMs ||
        left.path.localeCompare(right.path),
    );

    const retained = new Set();
    if (!(await addRetainedStateArtifactProtection(retained, signal))) return;
    const candidates = artifactFiles.filter(
      ({ expectedSha256 }) =>
        !callerProtected.has(expectedSha256) && !retained.has(expectedSha256),
    );

    // Hard links share one flushed owner. Limit outstanding claims, not total
    // work, and recheck all channel references once per group before deleting.
    const batchSize = 32;
    for (let start = 0; start < candidates.length; start += batchSize) {
      const batch = candidates.slice(start, start + batchSize);
      for (const { expectedSha256 } of batch) {
        signal?.throwIfAborted();
        await fileSystem.link(
          sweepOwnerPath,
          join(claims, `${expectedSha256}.pending`),
        );
      }
      if (await hasChannelWriter(signal)) return;
      const current = new Set();
      if (!(await addRetainedStateArtifactProtection(current, signal))) return;
      for (const artifact of batch) {
        signal?.throwIfAborted();
        if (remainingBytes <= maximumPersistentQueryArtifactCacheByteSize)
          return;
        const digest = artifact.expectedSha256;
        if (
          current.has(digest) ||
          (await hasLiveLease(artifactLeasePath(digest)))
        )
          return;
        const active = join(claims, `${digest}.active`);
        try {
          await fileSystem.rename(join(claims, `${digest}.pending`), active);
        } catch (error) {
          if (isMissingPathError(error)) return; // A publisher vetoed this claim.
          throw error;
        }
        try {
          const removed = await evictUnchangedArtifact(
            artifact,
            claims,
            signal,
          );
          if (removed === null) return;
          remainingBytes -= removed;
        } finally {
          await fileSystem.unlink(active);
        }
      }
    }
  }

  /** Return bytes no longer present or null if a changed candidate invalidates the sweep order. */
  async function evictUnchangedArtifact(artifact, claims, signal) {
    signal?.throwIfAborted();
    let retentionUnknown = false;
    const retired = join(claims, `${artifact.expectedSha256}.json`);
    try {
      const currentStats = await fileSystem.lstat(artifact.path);
      verifyManagedStats({
        stats: currentStats,
        expectedType: "file",
        platform,
        effectiveUserId,
      });

      if (
        !haveSameFileIdentity(currentStats, artifact.stats) ||
        currentStats.mtimeMs !== artifact.stats.mtimeMs
      ) {
        return null;
      }

      // Move into this owner's directory before deleting. If recovery has
      // detached it, even a stalled move can no longer remove the canonical file.
      // A remote filesystem may complete the move but lose its acknowledgment.
      // Only a confirmed restore can justify continuing with the old byte count.
      retentionUnknown = true;
      await fileSystem.rename(artifact.path, retired);
      try {
        await fileSystem.unlink(retired);
      } catch (error) {
        // Reinstall only into a free name. Never overwrite a concurrent fill.
        if (!isMissingPathError(error)) {
          await fileSystem.link(retired, artifact.path);
          retentionUnknown = false;
        }
        throw error;
      }
      return artifact.stats.size;
    } catch (error) {
      // Reconcile disappearance at either move or unlink. An absent destination
      // alone can also mean that recovery detached this sweep's directory.
      if (
        isMissingPathError(error) &&
        (!retentionUnknown ||
          (!(await readStatsIfPresent(fileSystem, artifact.path)) &&
            !(await readStatsIfPresent(fileSystem, retired)) &&
            (await readStatsIfPresent(
              fileSystem,
              join(claims, LEASE_OWNER_FILE_NAME),
            ))))
      ) {
        return artifact.stats.size;
      }

      // Never hold the sweep open for an asynchronous diagnostics sink.
      void writeCacheOperationalEvent({
        eventName: "ontology_query_artifact_cache_eviction_failed",
        severity: "warning",
        outcome: "incomplete",
        safeErrorCode: "CACHE_EVICTION_INCOMPLETE",
        cacheOutcome: retentionUnknown ? "unknown" : "retained",
        byteCount: artifact.stats.size,
      });
      return retentionUnknown ? null : 0;
    }
  }

  return Object.freeze({
    readVerifiedArtifact,
    installVerifiedArtifact,
    readLastKnownGoodChannelState,
    installLastKnownGoodChannelState,
    withArtifactPopulationLease,
    prune,
  });
}
