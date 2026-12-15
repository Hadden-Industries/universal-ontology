import * as nodeFileSystem from "node:fs/promises";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

import { calculateSha256 } from "../src/ontologyQueryArtifactCanonicalBytes.js";
import { OntologyQueryArtifactCacheInitializationError } from "../src/ontologyQueryArtifactCacheInitializationErrors.js";
import {
  parseOntologyQueryChannelLastKnownGoodStateBytes,
  serializeCanonicalOntologyQueryChannelLastKnownGoodState,
} from "../src/ontologyQueryPersistentCacheSchemas.js";
import { createPersistentOntologyQueryArtifactCache } from "../src/persistentOntologyQueryArtifactCache.js";

const BASE_URL_SHA_256 = "c".repeat(64);
const MANIFEST_SHA_256 = "a".repeat(64);
const CATALOG_SHA_256 = "b".repeat(64);
const PERSISTENT_CACHE_WORKER_PATH = fileURLToPath(
  new URL("./fixtures/persistent-cache-worker.js", import.meta.url),
);

function createLastKnownGoodState(overrides = {}) {
  return {
    persistentCacheStateKind:
      "universal_ontology_query_channel_last_known_good_state",
    persistentCacheStateFormatVersion: 1,
    ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
    ontologyQueryArtifactChannelName: "stable",
    ontologyQueryChannelManifestReference: {
      sha256: MANIFEST_SHA_256,
      byteLength: 512,
    },
    ontologyQueryCatalogReference: {
      relativePath: `catalogs/${CATALOG_SHA_256}.json`,
      sha256: CATALOG_SHA_256,
      byteLength: 1_234,
    },
    channelManifestHttpValidator: {
      entityTag: '"published-representation-tag"',
      lastModifiedHttpDate: "Mon, 31 Aug 2026 10:00:00 GMT",
    },
    ...overrides,
  };
}

async function createTemporaryCacheRoot(prefix) {
  const parent = await nodeFileSystem.mkdtemp(join(tmpdir(), prefix));
  return { parent, cacheRoot: join(parent, "cache") };
}

async function createArtifactFixture(content = '{"fixture":true}\n') {
  const bytes = Buffer.from(content, "utf8");

  return {
    bytes,
    expectedByteLength: bytes.byteLength,
    expectedSha256: await calculateSha256(bytes),
  };
}

async function createInstalledStateFixture(cache, stateOverrides = {}) {
  const manifestArtifact = await createArtifactFixture(
    '{"artifact":"manifest"}\n',
  );
  const catalogArtifact = await createArtifactFixture(
    '{"artifact":"catalog"}\n',
  );

  await cache.installVerifiedArtifact(manifestArtifact);
  await cache.installVerifiedArtifact(catalogArtifact);

  return {
    state: createLastKnownGoodState({
      ontologyQueryChannelManifestReference: {
        sha256: manifestArtifact.expectedSha256,
        byteLength: manifestArtifact.expectedByteLength,
      },
      ontologyQueryCatalogReference: {
        relativePath: `catalogs/${catalogArtifact.expectedSha256}.json`,
        sha256: catalogArtifact.expectedSha256,
        byteLength: catalogArtifact.expectedByteLength,
      },
      ...stateOverrides,
    }),
    manifestArtifact,
    catalogArtifact,
  };
}

function getRepositoryRootPath(cacheRoot) {
  return join(cacheRoot, "repositories", BASE_URL_SHA_256);
}

function getArtifactPath(cacheRoot, expectedSha256) {
  return join(
    getRepositoryRootPath(cacheRoot),
    "artifacts",
    "sha256",
    expectedSha256.slice(0, 2),
    `${expectedSha256}.json`,
  );
}

function getPosixPermissionBits(stats) {
  return stats.mode % 0o1000;
}

function spawnPersistentCacheWorker(arguments_) {
  return spawn(
    process.execPath,
    [PERSISTENT_CACHE_WORKER_PATH, ...arguments_],
    {
      cwd: process.cwd(),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
}

function collectPersistentCacheWorker(childProcess) {
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    childProcess.stdout.setEncoding("utf8");
    childProcess.stderr.setEncoding("utf8");
    childProcess.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    childProcess.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    childProcess.once("error", reject);
    childProcess.once("close", (exitCode, signal) => {
      resolve({ exitCode, signal, stdout, stderr });
    });
  });
}

function waitForPersistentCacheWorkerLine(childProcess, timeoutMilliseconds) {
  return new Promise((resolve, reject) => {
    let stdout = "";
    const timeout = setTimeout(() => {
      cleanup();
      reject(
        new Error("Timed out waiting for persistent-cache worker output."),
      );
    }, timeoutMilliseconds);

    function cleanup() {
      clearTimeout(timeout);
      childProcess.stdout.off("data", handleData);
      childProcess.off("error", handleError);
      childProcess.off("close", handleClose);
    }

    function handleData(chunk) {
      stdout += chunk.toString("utf8");
      const lineEndingIndex = stdout.indexOf("\n");

      if (lineEndingIndex >= 0) {
        cleanup();
        resolve(stdout.slice(0, lineEndingIndex));
      }
    }

    function handleError(error) {
      cleanup();
      reject(error);
    }

    function handleClose(exitCode) {
      cleanup();
      reject(
        new Error(
          `Persistent-cache worker exited before readiness with code ${exitCode}.`,
        ),
      );
    }

    childProcess.stdout.on("data", handleData);
    childProcess.once("error", handleError);
    childProcess.once("close", handleClose);
  });
}

function waitForChildProcessClose(childProcess) {
  if (childProcess.exitCode !== null || childProcess.signalCode !== null) {
    return Promise.resolve();
  }

  return new Promise((resolve, reject) => {
    childProcess.once("error", reject);
    childProcess.once("close", resolve);
  });
}

async function expectInitializationFailure(promise, safeErrorCode) {
  let capturedError;

  try {
    await promise;
  } catch (error) {
    capturedError = error;
  }

  expect(capturedError).toBeInstanceOf(
    OntologyQueryArtifactCacheInitializationError,
  );
  expect(capturedError).toMatchObject({
    safeErrorCode,
    message:
      safeErrorCode === "UNSAFE_CACHE_DIRECTORY"
        ? "The ontology query-artifact cache directory is unsafe or unusable."
        : "The ontology query-artifact cache filesystem does not support required no-clobber semantics.",
  });
  expect(capturedError.message).not.toMatch(/[A-Z]:\\|\/tmp\//u);
  return capturedError;
}

describe("persistent ontology query-artifact cache schemas", () => {
  test("round-trips one strict canonical and recursively immutable state", () => {
    const state = createLastKnownGoodState();
    const bytes =
      serializeCanonicalOntologyQueryChannelLastKnownGoodState(state);
    const parsed = parseOntologyQueryChannelLastKnownGoodStateBytes(bytes);

    expect(parsed).toEqual(state);
    expect(bytes.at(-1)).toBe(0x0a);
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(Object.isFrozen(parsed.ontologyQueryCatalogReference)).toBe(true);
    expect(Object.isFrozen(parsed.channelManifestHttpValidator)).toBe(true);
  });

  test("rejects unknown fields, invalid identities, and unbounded HTTP metadata", () => {
    for (const state of [
      { ...createLastKnownGoodState(), unexpected: true },
      createLastKnownGoodState({
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256.toUpperCase(),
      }),
      createLastKnownGoodState({
        ontologyQueryArtifactChannelName: "latest_stable_releases",
      }),
      createLastKnownGoodState({
        ontologyQueryChannelManifestReference: {
          sha256: MANIFEST_SHA_256,
          byteLength: 0,
        },
      }),
      createLastKnownGoodState({
        channelManifestHttpValidator: {
          entityTag: "not-an-http-entity-tag",
          lastModifiedHttpDate: null,
        },
      }),
      createLastKnownGoodState({
        channelManifestHttpValidator: {
          entityTag: null,
          lastModifiedHttpDate: "not-an-http-date",
        },
      }),
    ]) {
      expect(() =>
        serializeCanonicalOntologyQueryChannelLastKnownGoodState(state),
      ).toThrow();
    }

    expect(() =>
      parseOntologyQueryChannelLastKnownGoodStateBytes(
        Buffer.from(JSON.stringify(createLastKnownGoodState()), "utf8"),
      ),
    ).toThrow(/canonical/u);
  });
});

describe("persistent ontology query-artifact cache initialization", () => {
  test("creates only the owned layout and removes every capability-probe file", async () => {
    const { parent, cacheRoot } =
      await createTemporaryCacheRoot("uo-cache-layout-");

    try {
      const cache = await createPersistentOntologyQueryArtifactCache({
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
      });
      const repositoryRoot = join(cacheRoot, "repositories", BASE_URL_SHA_256);
      const expectedDirectories = [
        cacheRoot,
        join(cacheRoot, "repositories"),
        repositoryRoot,
        join(repositoryRoot, "artifacts"),
        join(repositoryRoot, "artifacts", "sha256"),
        join(repositoryRoot, "channels"),
        join(repositoryRoot, "channels", "stable"),
        join(repositoryRoot, "channels", "development"),
        join(repositoryRoot, "locks"),
        join(repositoryRoot, "locks", "artifacts"),
        join(repositoryRoot, "locks", "channels"),
        join(repositoryRoot, "quarantine"),
        join(repositoryRoot, "temporary"),
      ];

      expect(cache).toMatchObject({
        readVerifiedArtifact: expect.any(Function),
        installVerifiedArtifact: expect.any(Function),
        readLastKnownGoodChannelState: expect.any(Function),
        installLastKnownGoodChannelState: expect.any(Function),
        withArtifactPopulationLease: expect.any(Function),
        prune: expect.any(Function),
      });

      for (const directoryPath of expectedDirectories) {
        const stats = await nodeFileSystem.lstat(directoryPath);
        expect(stats.isDirectory()).toBe(true);

        if (process.platform !== "win32") {
          expect(getPosixPermissionBits(stats)).toBe(0o700);
        }
      }

      expect(
        await nodeFileSystem.readdir(join(repositoryRoot, "temporary")),
      ).toEqual([]);
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test("initializes while another cache removes its completed capability probe", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot(
      "uo-cache-probe-race-",
    );
    const absoluteParent = resolve(parent);
    if (
      dirname(absoluteParent) !== resolve(tmpdir()) ||
      !basename(absoluteParent).startsWith("uo-cache-probe-race-")
    ) {
      throw new Error("Refusing cleanup outside the owned probe-race fixture.");
    }
    const temporaryDirectoryPath = join(
      getRepositoryRootPath(cacheRoot),
      "temporary",
    );
    const ownerProbePaths = ["linked", "source", "sentinel"].map((kind) =>
      join(temporaryDirectoryPath, `capability-probe-concurrent-owner-${kind}`),
    );
    const probeReady = Promise.withResolvers();
    const allowOwnerCleanup = Promise.withResolvers();
    const removedOwnerProbePaths = [];
    let enumeratedOwnerProbe = false;
    let ownerInitialization;

    try {
      await createPersistentOntologyQueryArtifactCache({
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
      });
      ownerInitialization = createPersistentOntologyQueryArtifactCache({
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
        randomIdentifier: () => "concurrent-owner",
        fileSystem: {
          ...nodeFileSystem,
          async unlink(path) {
            if (path === ownerProbePaths[0]) {
              probeReady.resolve();
              await allowOwnerCleanup.promise;
            }
            await nodeFileSystem.unlink(path);
            removedOwnerProbePaths.push(path);
          },
        },
      });
      await Promise.race([probeReady.promise, ownerInitialization]);

      const observerCache = await createPersistentOntologyQueryArtifactCache({
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
        fileSystem: {
          ...nodeFileSystem,
          async readdir(path, options) {
            const entries = await nodeFileSystem.readdir(path, options);
            if (path === temporaryDirectoryPath) {
              // Return a real directory observation, then let the other cache
              // finish its normal cleanup before this cache inspects entries.
              expect(entries).toContain(basename(ownerProbePaths[0]));
              expect(
                (await nodeFileSystem.lstat(ownerProbePaths[0])).isFile(),
              ).toBe(true);
              enumeratedOwnerProbe = true;
              allowOwnerCleanup.resolve();
              await ownerInitialization;
              expect(removedOwnerProbePaths).toEqual(ownerProbePaths);
              await expect(
                nodeFileSystem.lstat(ownerProbePaths[0]),
              ).rejects.toMatchObject({ code: "ENOENT" });
            }
            return entries;
          },
        },
      });
      expect(enumeratedOwnerProbe).toBe(true);
      const artifact = await createArtifactFixture();
      await observerCache.installVerifiedArtifact(artifact);
      await expect(
        observerCache.readVerifiedArtifact(artifact),
      ).resolves.toEqual(artifact.bytes);
      expect(await nodeFileSystem.readdir(temporaryDirectoryPath)).toEqual([]);
    } finally {
      allowOwnerCleanup.resolve();
      if (ownerInitialization) {
        await ownerInitialization.catch(() => {});
      }
      await nodeFileSystem.rm(absoluteParent, { recursive: true, force: true });
    }
  });

  test("accepts a required directory with filesystem-preserved casing", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot("uo-casing-");
    try {
      const options = {
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
      };
      await createPersistentOntologyQueryArtifactCache(options);
      const channel = join(
        getRepositoryRootPath(cacheRoot),
        "channels",
        "stable",
      );
      const preserved = join(dirname(channel), "Stable");
      // Reproduce a case-preserving lookup even on a case-sensitive test volume.
      const cache = await createPersistentOntologyQueryArtifactCache({
        ...options,
        fileSystem: {
          ...nodeFileSystem,
          lstat: (path) =>
            nodeFileSystem.lstat(path === preserved ? channel : path),
          async readdir(path, settings) {
            const names = await nodeFileSystem.readdir(
              path === preserved ? channel : path,
              settings,
            );
            return path === dirname(channel)
              ? names.map((name) => (name === "stable" ? "Stable" : name))
              : names;
          },
        },
      });
      expect(
        await cache.readLastKnownGoodChannelState({
          ontologyQueryArtifactChannelName: "stable",
        }),
      ).toBeNull();
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test("initializes when an enumerated lease disappears before descent", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot("uo-lease-");
    const options = {
      ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
      ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
    };
    try {
      await createPersistentOntologyQueryArtifactCache(options);
      const lease = join(
        getRepositoryRootPath(cacheRoot),
        "locks",
        "channels",
        "stable.lease",
      );
      await nodeFileSystem.mkdir(lease, { mode: 0o700 });
      let removed = false;
      const cache = await createPersistentOntologyQueryArtifactCache({
        ...options,
        fileSystem: {
          ...nodeFileSystem,
          async readdir(path, settings) {
            if (path === lease) {
              await nodeFileSystem.rmdir(lease);
              removed = true;
            }
            return nodeFileSystem.readdir(path, settings);
          },
        },
      });
      expect(removed).toBe(true);
      const artifact = await createArtifactFixture();
      await cache.installVerifiedArtifact(artifact);
      expect(await cache.readVerifiedArtifact(artifact)).toEqual(
        artifact.bytes,
      );
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test.each(["lstat", "readdir"])(
    "refuses a required channel directory lost before %s",
    async (operation) => {
      const { parent, cacheRoot } =
        await createTemporaryCacheRoot("uo-layout-");
      try {
        const channel = join(
          getRepositoryRootPath(cacheRoot),
          "channels",
          "stable",
        );
        let enumerated = false;
        const fileSystem = {
          ...nodeFileSystem,
          async readdir(path, options) {
            const entries = await nodeFileSystem.readdir(path, options);
            if (path === dirname(channel)) enumerated = true;
            return entries;
          },
        };
        const original = fileSystem[operation];
        fileSystem[operation] = async (path, ...args) => {
          if (enumerated && path === channel) await nodeFileSystem.rmdir(path);
          return original(path, ...args);
        };
        await expect(
          createPersistentOntologyQueryArtifactCache({
            ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
            ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
            fileSystem,
          }),
        ).rejects.toMatchObject({ safeErrorCode: "UNSAFE_CACHE_DIRECTORY" });
        expect(enumerated).toBe(true);
        await expect(nodeFileSystem.lstat(channel)).rejects.toMatchObject({
          code: "ENOENT",
        });
      } finally {
        await nodeFileSystem.rm(parent, { recursive: true, force: true });
      }
    },
  );

  test("keeps metadata permission errors fatal during cache tree verification", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot(
      "uo-cache-metadata-denied-",
    );
    const absoluteParent = resolve(parent);
    if (
      dirname(absoluteParent) !== resolve(tmpdir()) ||
      !basename(absoluteParent).startsWith("uo-cache-metadata-denied-")
    ) {
      throw new Error(
        "Refusing cleanup outside the owned metadata-denial fixture.",
      );
    }
    const deniedPath = join(
      getRepositoryRootPath(cacheRoot),
      "temporary",
      "existing-file",
    );
    const permissionError = Object.assign(
      new Error("private metadata access denied"),
      { code: "EACCES" },
    );

    try {
      await createPersistentOntologyQueryArtifactCache({
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
      });
      await nodeFileSystem.writeFile(
        deniedPath,
        "existing private cache entry",
        { mode: 0o600 },
      );
      expect((await nodeFileSystem.lstat(deniedPath)).isFile()).toBe(true);
      const error = await expectInitializationFailure(
        createPersistentOntologyQueryArtifactCache({
          ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
          ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
          fileSystem: {
            ...nodeFileSystem,
            async lstat(path) {
              // Inject a filesystem permission outcome at the actual entry;
              // Windows ACL changes are neither needed nor simulated by modes.
              if (path === deniedPath) {
                throw permissionError;
              }
              return nodeFileSystem.lstat(path);
            },
          },
        }),
        "UNSAFE_CACHE_DIRECTORY",
      );
      expect(error.cause).toBe(permissionError);
    } finally {
      await nodeFileSystem.rm(absoluteParent, { recursive: true, force: true });
    }
  });

  test("rejects a relative root with a path-redacted safe error", async () => {
    expect(isAbsolute("relative/cache")).toBe(false);
    await expectInitializationFailure(
      createPersistentOntologyQueryArtifactCache({
        ontologyQueryArtifactCacheDirectoryPath: "relative/cache",
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
      }),
      "UNSAFE_CACHE_DIRECTORY",
    );
  });

  test("rejects a regular file or symbolic link as the cache root", async () => {
    const parent = await nodeFileSystem.mkdtemp(
      join(tmpdir(), "uo-cache-root-types-"),
    );
    const regularFilePath = join(parent, "regular-file");
    const targetDirectoryPath = join(parent, "target");
    const linkedRootPath = join(parent, "linked-root");

    try {
      await nodeFileSystem.writeFile(regularFilePath, "not a directory");
      await nodeFileSystem.mkdir(targetDirectoryPath);
      await nodeFileSystem.symlink(
        targetDirectoryPath,
        linkedRootPath,
        process.platform === "win32" ? "junction" : "dir",
      );

      for (const cacheRoot of [regularFilePath, linkedRootPath]) {
        await expectInitializationFailure(
          createPersistentOntologyQueryArtifactCache({
            ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
            ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
          }),
          "UNSAFE_CACHE_DIRECTORY",
        );
      }
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test("rejects a symbolic-link descendant instead of following it", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot(
      "uo-cache-linked-child-",
    );
    const outsideDirectoryPath = join(parent, "outside");

    try {
      await nodeFileSystem.mkdir(cacheRoot);
      await nodeFileSystem.mkdir(outsideDirectoryPath);
      await nodeFileSystem.symlink(
        outsideDirectoryPath,
        join(cacheRoot, "repositories"),
        process.platform === "win32" ? "junction" : "dir",
      );

      await expectInitializationFailure(
        createPersistentOntologyQueryArtifactCache({
          ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
          ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
        }),
        "UNSAFE_CACHE_DIRECTORY",
      );
      expect(await nodeFileSystem.readdir(outsideDirectoryPath)).toEqual([]);
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  (process.platform === "win32" ? test.skip : test)(
    "rejects an existing POSIX root writable by group or other users",
    async () => {
      const { parent, cacheRoot } =
        await createTemporaryCacheRoot("uo-cache-mode-");

      try {
        await nodeFileSystem.mkdir(cacheRoot, { mode: 0o770 });
        await nodeFileSystem.chmod(cacheRoot, 0o770);
        await expectInitializationFailure(
          createPersistentOntologyQueryArtifactCache({
            ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
            ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
          }),
          "UNSAFE_CACHE_DIRECTORY",
        );
      } finally {
        await nodeFileSystem.rm(parent, { recursive: true, force: true });
      }
    },
  );

  test("rejects a managed entry whose effective owner does not match", async () => {
    const { parent, cacheRoot } =
      await createTemporaryCacheRoot("uo-cache-owner-");
    const effectiveUserId = 10_000;
    const fileSystem = {
      ...nodeFileSystem,
      async lstat(path) {
        const stats = await nodeFileSystem.lstat(path);

        if (path === cacheRoot) {
          return new Proxy(stats, {
            get(target, property, receiver) {
              if (property === "uid") {
                return effectiveUserId + 1;
              }

              return Reflect.get(target, property, receiver);
            },
          });
        }

        return stats;
      },
    };

    try {
      await expectInitializationFailure(
        createPersistentOntologyQueryArtifactCache({
          ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
          ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
          fileSystem,
          platform: "linux",
          effectiveUserId,
        }),
        "UNSAFE_CACHE_DIRECTORY",
      );
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test("maps ordinary probe-file permission failure to unsafe-directory state", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot(
      "uo-cache-probe-permission-",
    );
    const fileSystem = {
      ...nodeFileSystem,
      async open(path, ...arguments_) {
        if (path.includes("capability-probe") && path.endsWith("-source")) {
          const error = new Error("private path denied");
          error.code = "EACCES";
          throw error;
        }

        return nodeFileSystem.open(path, ...arguments_);
      },
    };

    try {
      const error = await expectInitializationFailure(
        createPersistentOntologyQueryArtifactCache({
          ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
          ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
          fileSystem,
          randomIdentifier: () => "permission-test",
        }),
        "UNSAFE_CACHE_DIRECTORY",
      );
      expect(error.cause).toBeDefined();
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test("fails closed when hard links are unavailable and cleans probe names", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot(
      "uo-cache-hardlink-unsupported-",
    );
    const fileSystem = {
      ...nodeFileSystem,
      async link() {
        const error = new Error("private hard-link policy");
        error.code = "EPERM";
        throw error;
      },
    };

    try {
      await expectInitializationFailure(
        createPersistentOntologyQueryArtifactCache({
          ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
          ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
          fileSystem,
          randomIdentifier: () => "unsupported-test",
        }),
        "UNSUPPORTED_CACHE_FILE_SYSTEM",
      );
      expect(
        await nodeFileSystem.readdir(
          join(cacheRoot, "repositories", BASE_URL_SHA_256, "temporary"),
        ),
      ).toEqual([]);
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test("requires EEXIST without modifying the collision sentinel", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot(
      "uo-cache-hardlink-collision-",
    );
    let linkInvocationCount = 0;
    let observedSentinelBytes;
    const fileSystem = {
      ...nodeFileSystem,
      async link(existingPath, newPath) {
        linkInvocationCount += 1;

        if (linkInvocationCount === 2) {
          observedSentinelBytes = await nodeFileSystem.readFile(newPath);
          return;
        }

        return nodeFileSystem.link(existingPath, newPath);
      },
    };

    try {
      await expectInitializationFailure(
        createPersistentOntologyQueryArtifactCache({
          ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
          ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
          fileSystem,
          randomIdentifier: () => "collision-test",
        }),
        "UNSUPPORTED_CACHE_FILE_SYSTEM",
      );
      expect(observedSentinelBytes?.toString("utf8")).toBe(
        "ontology-query-cache-collision-sentinel",
      );
      expect(
        await nodeFileSystem.readdir(
          join(cacheRoot, "repositories", BASE_URL_SHA_256, "temporary"),
        ),
      ).toEqual([]);
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test("rejects digest traversal before deriving a cache path", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot(
      "uo-cache-digest-traversal-",
    );

    try {
      const cache = await createPersistentOntologyQueryArtifactCache({
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
      });

      await expect(
        cache.readVerifiedArtifact({
          expectedByteLength: 1,
          expectedSha256: `../${MANIFEST_SHA_256}`,
        }),
      ).rejects.toThrow(/SHA-256/u);
      expect(dirname(cacheRoot)).toBe(parent);
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });
});

describe("persistent ontology query-artifact cache immutable artifacts", () => {
  test("installs one verified artifact and returns its exact bytes on a warm hit", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot(
      "uo-cache-artifact-hit-",
    );
    const artifact = await createArtifactFixture();

    try {
      const cache = await createPersistentOntologyQueryArtifactCache({
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
      });

      expect(await cache.readVerifiedArtifact(artifact)).toBeNull();
      await cache.installVerifiedArtifact(artifact);

      const installedBytes = await cache.readVerifiedArtifact(artifact);
      expect(Buffer.from(installedBytes)).toEqual(artifact.bytes);

      const artifactStats = await nodeFileSystem.lstat(
        getArtifactPath(cacheRoot, artifact.expectedSha256),
      );
      expect(artifactStats.isFile()).toBe(true);

      if (process.platform !== "win32") {
        expect(getPosixPermissionBits(artifactStats)).toBe(0o600);
      }

      expect(
        await nodeFileSystem.readdir(
          join(getRepositoryRootPath(cacheRoot), "temporary"),
        ),
      ).toEqual([]);
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test("rejects invalid installation bytes before creating a cache file", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot(
      "uo-cache-artifact-invalid-",
    );
    const artifact = await createArtifactFixture();

    try {
      const cache = await createPersistentOntologyQueryArtifactCache({
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
      });

      await expect(
        cache.installVerifiedArtifact({
          ...artifact,
          bytes: Buffer.from("different bytes", "utf8"),
        }),
      ).rejects.toThrow();
      await expect(
        nodeFileSystem.lstat(
          getArtifactPath(cacheRoot, artifact.expectedSha256),
        ),
      ).rejects.toMatchObject({ code: "ENOENT" });
      expect(
        await nodeFileSystem.readdir(
          join(getRepositoryRootPath(cacheRoot), "temporary"),
        ),
      ).toEqual([]);
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test("quarantines a corrupt exact hit and permits verified repopulation", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot(
      "uo-cache-artifact-corrupt-",
    );
    const artifact = await createArtifactFixture();

    try {
      const cache = await createPersistentOntologyQueryArtifactCache({
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
        randomIdentifier: (() => {
          let sequence = 0;
          return () => `corrupt-test-${(sequence += 1)}`;
        })(),
      });
      const artifactPath = getArtifactPath(cacheRoot, artifact.expectedSha256);

      await cache.installVerifiedArtifact(artifact);
      await nodeFileSystem.writeFile(artifactPath, "corrupt");

      expect(await cache.readVerifiedArtifact(artifact)).toBeNull();
      await expect(nodeFileSystem.lstat(artifactPath)).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(
        await nodeFileSystem.readdir(
          join(getRepositoryRootPath(cacheRoot), "quarantine"),
        ),
      ).toHaveLength(1);

      await cache.installVerifiedArtifact(artifact);
      expect(Buffer.from(await cache.readVerifiedArtifact(artifact))).toEqual(
        artifact.bytes,
      );
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test("accepts only a verified no-clobber race winner without using rename", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot(
      "uo-cache-artifact-race-",
    );
    const artifact = await createArtifactFixture();
    let injectedArtifactRace = false;
    let renameInvocationCount = 0;
    const fileSystem = {
      ...nodeFileSystem,
      async link(existingPath, newPath) {
        if (
          !injectedArtifactRace &&
          newPath.includes(join("artifacts", "sha256"))
        ) {
          injectedArtifactRace = true;
          await nodeFileSystem.link(existingPath, newPath);
          const error = new Error("another installer won");
          error.code = "EEXIST";
          throw error;
        }

        return nodeFileSystem.link(existingPath, newPath);
      },
      async rename(...arguments_) {
        renameInvocationCount += 1;
        return nodeFileSystem.rename(...arguments_);
      },
    };

    try {
      const cache = await createPersistentOntologyQueryArtifactCache({
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
        fileSystem,
      });

      await cache.installVerifiedArtifact(artifact);

      expect(injectedArtifactRace).toBe(true);
      expect(renameInvocationCount).toBe(0);
      expect(Buffer.from(await cache.readVerifiedArtifact(artifact))).toEqual(
        artifact.bytes,
      );
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test("honors cancellation and removes a failed installation temporary file", async () => {
    const firstTemporaryRoot = await createTemporaryCacheRoot(
      "uo-cache-artifact-cancelled-",
    );
    const secondTemporaryRoot = await createTemporaryCacheRoot(
      "uo-cache-artifact-link-failure-",
    );
    const artifact = await createArtifactFixture();

    try {
      const cancelledCache = await createPersistentOntologyQueryArtifactCache({
        ontologyQueryArtifactCacheDirectoryPath: firstTemporaryRoot.cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
      });
      const controller = new AbortController();
      const cancellationReason = new DOMException("cancelled", "AbortError");
      controller.abort(cancellationReason);

      await expect(
        cancelledCache.installVerifiedArtifact({
          ...artifact,
          signal: controller.signal,
        }),
      ).rejects.toBe(cancellationReason);

      const fileSystem = {
        ...nodeFileSystem,
        async link(existingPath, newPath) {
          if (newPath.includes(join("artifacts", "sha256"))) {
            const error = new Error("simulated installation failure");
            error.code = "EIO";
            throw error;
          }

          return nodeFileSystem.link(existingPath, newPath);
        },
      };
      const failedCache = await createPersistentOntologyQueryArtifactCache({
        ontologyQueryArtifactCacheDirectoryPath: secondTemporaryRoot.cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
        fileSystem,
      });

      await expect(
        failedCache.installVerifiedArtifact(artifact),
      ).rejects.toThrow("simulated installation failure");
      expect(
        await nodeFileSystem.readdir(
          join(
            getRepositoryRootPath(secondTemporaryRoot.cacheRoot),
            "temporary",
          ),
        ),
      ).toEqual([]);
    } finally {
      await nodeFileSystem.rm(firstTemporaryRoot.parent, {
        recursive: true,
        force: true,
      });
      await nodeFileSystem.rm(secondTemporaryRoot.parent, {
        recursive: true,
        force: true,
      });
    }
  });

  test.each(["before_write", "after_write", "after_flush"])(
    "removes its temporary file after a %s interruption",
    async (failurePoint) => {
      const { parent, cacheRoot } = await createTemporaryCacheRoot(
        `uo-cache-artifact-${failurePoint}-`,
      );
      const artifact = await createArtifactFixture();
      let injectedFailure = false;
      const fileSystem = {
        ...nodeFileSystem,
        async open(path, ...arguments_) {
          const fileHandle = await nodeFileSystem.open(path, ...arguments_);

          if (
            injectedFailure ||
            !path.includes(`${join("temporary", "artifact-")}`)
          ) {
            return fileHandle;
          }

          return new Proxy(fileHandle, {
            get(target, property) {
              if (property === "writeFile" && failurePoint !== "after_flush") {
                return async (...writeArguments) => {
                  injectedFailure = true;

                  if (failurePoint === "after_write") {
                    await target.writeFile(...writeArguments);
                  }

                  throw new Error(`simulated ${failurePoint} interruption`);
                };
              }

              if (property === "sync" && failurePoint === "after_flush") {
                return async () => {
                  await target.sync();
                  injectedFailure = true;
                  throw new Error(`simulated ${failurePoint} interruption`);
                };
              }

              const value = Reflect.get(target, property, target);
              return typeof value === "function" ? value.bind(target) : value;
            },
          });
        },
      };

      try {
        const cache = await createPersistentOntologyQueryArtifactCache({
          ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
          ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
          fileSystem,
        });

        await expect(cache.installVerifiedArtifact(artifact)).rejects.toThrow(
          `simulated ${failurePoint} interruption`,
        );
        expect(injectedFailure).toBe(true);
        expect(
          await nodeFileSystem.readdir(
            join(getRepositoryRootPath(cacheRoot), "temporary"),
          ),
        ).toEqual([]);

        const restartedCache = await createPersistentOntologyQueryArtifactCache(
          {
            ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
            ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
          },
        );
        expect(await restartedCache.readVerifiedArtifact(artifact)).toBeNull();
      } finally {
        await nodeFileSystem.rm(parent, { recursive: true, force: true });
      }
    },
  );

  test("accepts a verified artifact after an ambiguous post-hard-link failure", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot(
      "uo-cache-artifact-after-link-",
    );
    const artifact = await createArtifactFixture();
    let injectedFailure = false;
    const fileSystem = {
      ...nodeFileSystem,
      async link(existingPath, newPath) {
        if (!injectedFailure && newPath.includes(join("artifacts", "sha256"))) {
          await nodeFileSystem.link(existingPath, newPath);
          injectedFailure = true;
          const error = new Error("simulated post-hard-link interruption");
          error.code = "EIO";
          throw error;
        }

        return nodeFileSystem.link(existingPath, newPath);
      },
    };

    try {
      const cache = await createPersistentOntologyQueryArtifactCache({
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
        fileSystem,
      });

      await expect(
        cache.installVerifiedArtifact(artifact),
      ).resolves.toBeUndefined();
      expect(injectedFailure).toBe(true);

      const restartedCache = await createPersistentOntologyQueryArtifactCache({
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
      });
      expect(
        Buffer.from(await restartedCache.readVerifiedArtifact(artifact)),
      ).toEqual(artifact.bytes);
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });
});

describe("persistent ontology query-artifact cache leases and channel state", () => {
  test.each([0, 50])(
    "serializes two artifact-population operations with %i ms lease creation latency",
    async (leaseCreationDelayMilliseconds) => {
      const { parent, cacheRoot } = await createTemporaryCacheRoot(
        "uo-cache-artifact-lease-",
      );
      const artifact = await createArtifactFixture();
      let concurrentOperationCount = 0;
      let maximumConcurrentOperationCount = 0;
      let releaseFirstOperation;
      const operations = [];
      const firstOperationStarted = Promise.withResolvers();
      const contenderObservedLease = Promise.withResolvers();
      const enteredOperations = [];
      const firstOperationMayFinish = new Promise((resolve) => {
        releaseFirstOperation = resolve;
      });

      try {
        const cache = await createPersistentOntologyQueryArtifactCache({
          ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
          ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
          leaseRetryDelayMilliseconds: 5,
          fileSystem: {
            ...nodeFileSystem,
            async mkdir(path, options) {
              if (
                path.endsWith(".lease") &&
                leaseCreationDelayMilliseconds > 0
              ) {
                await new Promise((resolve) =>
                  setTimeout(resolve, leaseCreationDelayMilliseconds),
                );
              }
              try {
                return await nodeFileSystem.mkdir(path, options);
              } catch (error) {
                if (path.endsWith(".lease") && error.code === "EEXIST") {
                  contenderObservedLease.resolve();
                }
                throw error;
              }
            },
          },
        });
        const runOperation = (result, waitForRelease = false) =>
          cache.withArtifactPopulationLease({
            expectedSha256: artifact.expectedSha256,
            async operation() {
              enteredOperations.push(result);
              concurrentOperationCount += 1;
              maximumConcurrentOperationCount = Math.max(
                maximumConcurrentOperationCount,
                concurrentOperationCount,
              );

              if (waitForRelease) {
                firstOperationStarted.resolve();
                await firstOperationMayFinish;
              }

              concurrentOperationCount -= 1;
              return result;
            },
          });

        const first = runOperation("first", true);
        operations.push(first);
        await Promise.race([firstOperationStarted.promise, first]);
        const second = runOperation("second");
        operations.push(second);
        await Promise.race([contenderObservedLease.promise, second]);

        expect(enteredOperations).toEqual(["first"]);
        expect(maximumConcurrentOperationCount).toBe(1);
        releaseFirstOperation();
        await expect(Promise.all([first, second])).resolves.toEqual([
          "first",
          "second",
        ]);
        expect(maximumConcurrentOperationCount).toBe(1);
        expect(
          await nodeFileSystem.readdir(
            join(getRepositoryRootPath(cacheRoot), "locks", "artifacts"),
          ),
        ).toEqual([]);
      } finally {
        releaseFirstOperation?.();
        await Promise.allSettled(operations);
        await nodeFileSystem.rm(parent, { recursive: true, force: true });
      }
    },
  );

  test("cancels a waiting lease contender without interrupting its owner", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot(
      "uo-cache-artifact-lease-cancel-",
    );
    const artifact = await createArtifactFixture();
    let releaseOwner;
    const ownerMayFinish = new Promise((resolve) => {
      releaseOwner = resolve;
    });

    try {
      const cache = await createPersistentOntologyQueryArtifactCache({
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
        leaseRetryDelayMilliseconds: 5,
      });
      const owner = cache.withArtifactPopulationLease({
        expectedSha256: artifact.expectedSha256,
        async operation() {
          await ownerMayFinish;
          return "owner completed";
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      const controller = new AbortController();
      const cancellationReason = new DOMException("cancelled", "AbortError");
      const contender = cache.withArtifactPopulationLease({
        expectedSha256: artifact.expectedSha256,
        signal: controller.signal,
        operation: () => "must not run",
      });
      controller.abort(cancellationReason);

      await expect(contender).rejects.toBe(cancellationReason);
      releaseOwner();
      await expect(owner).resolves.toBe("owner completed");
    } finally {
      releaseOwner?.();
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test("waits for a live lease without holding its owner file open", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot(
      "uo-cache-artifact-lease-observation-",
    );
    const artifact = await createArtifactFixture();
    const openedPaths = [];
    const fileSystem = {
      ...nodeFileSystem,
      open(path, ...openArguments) {
        openedPaths.push(path);

        return nodeFileSystem.open(path, ...openArguments);
      },
    };
    let releaseOwner;
    const ownerMayFinish = new Promise((resolve) => {
      releaseOwner = resolve;
    });

    try {
      const cache = await createPersistentOntologyQueryArtifactCache({
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
        leaseRetryDelayMilliseconds: 5,
        fileSystem,
      });
      const leaseOwnerFilePath = join(
        getRepositoryRootPath(cacheRoot),
        "locks",
        "artifacts",
        `${artifact.expectedSha256}.lease`,
        "owner.json",
      );
      const owner = cache.withArtifactPopulationLease({
        expectedSha256: artifact.expectedSha256,
        async operation() {
          await ownerMayFinish;
          return "owner completed";
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      openedPaths.length = 0;
      const contender = cache.withArtifactPopulationLease({
        expectedSha256: artifact.expectedSha256,
        operation: () => "contender completed",
      });
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Windows refuses to rename a directory that still has an open
      // descendant, so a contender that reads the owner file on every poll can
      // starve the owner out of its detach attempts when it releases.
      expect(openedPaths).not.toContain(leaseOwnerFilePath);

      releaseOwner();
      await expect(Promise.all([owner, contender])).resolves.toEqual([
        "owner completed",
        "contender completed",
      ]);
    } finally {
      releaseOwner?.();
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test("returns null without state and installs one fully validated generation", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot(
      "uo-cache-channel-state-",
    );

    try {
      const cache = await createPersistentOntologyQueryArtifactCache({
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
      });
      expect(
        await cache.readLastKnownGoodChannelState({
          ontologyQueryArtifactChannelName: "stable",
        }),
      ).toBeNull();
      const { state } = await createInstalledStateFixture(cache);

      await cache.installLastKnownGoodChannelState({ state });

      expect(
        await cache.readLastKnownGoodChannelState({
          ontologyQueryArtifactChannelName: "stable",
        }),
      ).toEqual(state);
      expect(
        await nodeFileSystem.readdir(
          join(getRepositoryRootPath(cacheRoot), "channels", "stable"),
        ),
      ).toEqual(["state-0000000000000001.json"]);
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test("rejects cross-origin state and state whose referenced artifacts are absent", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot(
      "uo-cache-channel-state-invalid-",
    );

    try {
      const cache = await createPersistentOntologyQueryArtifactCache({
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
      });

      await expect(
        cache.installLastKnownGoodChannelState({
          state: createLastKnownGoodState({
            ontologyQueryArtifactBaseUrlSha256: "d".repeat(64),
          }),
        }),
      ).rejects.toThrow(/base-URL identity/u);
      await expect(
        cache.installLastKnownGoodChannelState({
          state: createLastKnownGoodState(),
        }),
      ).rejects.toThrow(/referenced artifact/u);
      expect(
        await nodeFileSystem.readdir(
          join(getRepositoryRootPath(cacheRoot), "channels", "stable"),
        ),
      ).toEqual([]);
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test("falls back from a corrupt newest generation and retains two valid states", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot(
      "uo-cache-channel-state-fallback-",
    );

    try {
      const cache = await createPersistentOntologyQueryArtifactCache({
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
      });
      const { state: firstState } = await createInstalledStateFixture(cache, {
        channelManifestHttpValidator: {
          entityTag: '"first"',
          lastModifiedHttpDate: null,
        },
      });
      const secondState = {
        ...firstState,
        channelManifestHttpValidator: {
          entityTag: '"second"',
          lastModifiedHttpDate: null,
        },
      };
      const thirdState = {
        ...firstState,
        channelManifestHttpValidator: {
          entityTag: '"third"',
          lastModifiedHttpDate: null,
        },
      };
      const channelDirectoryPath = join(
        getRepositoryRootPath(cacheRoot),
        "channels",
        "stable",
      );

      await cache.installLastKnownGoodChannelState({ state: firstState });
      await cache.installLastKnownGoodChannelState({ state: secondState });
      await nodeFileSystem.writeFile(
        join(channelDirectoryPath, "state-0000000000000002.json"),
        "corrupt",
      );

      expect(
        await cache.readLastKnownGoodChannelState({
          ontologyQueryArtifactChannelName: "stable",
        }),
      ).toEqual(firstState);

      await cache.installLastKnownGoodChannelState({ state: thirdState });
      expect(await nodeFileSystem.readdir(channelDirectoryPath)).toEqual([
        "state-0000000000000001.json",
        "state-0000000000000003.json",
      ]);
      expect(
        await cache.readLastKnownGoodChannelState({
          ontologyQueryArtifactChannelName: "stable",
        }),
      ).toEqual(thirdState);
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test("rejects installation when its new generation loses a referenced artifact during validation", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot("uo-commit-");
    try {
      let linked = false;
      let linksDuringValidation;
      let manifestPath;
      const cache = await createPersistentOntologyQueryArtifactCache({
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
        fileSystem: {
          ...nodeFileSystem,
          async link(from, to) {
            await nodeFileSystem.link(from, to);
            if (basename(to) === "state-0000000000000001.json") linked = true;
          },
          async open(path, ...args) {
            if (linked && path === manifestPath) {
              linksDuringValidation = (
                await nodeFileSystem.lstat(
                  join(
                    getRepositoryRootPath(cacheRoot),
                    "channels",
                    "stable",
                    "state-0000000000000001.json",
                  ),
                )
              ).nlink;
              await nodeFileSystem.unlink(path);
              manifestPath = undefined;
            }
            return nodeFileSystem.open(path, ...args);
          },
        },
      });
      const { state, manifestArtifact } =
        await createInstalledStateFixture(cache);
      manifestPath = getArtifactPath(
        cacheRoot,
        manifestArtifact.expectedSha256,
      );
      await expect(
        cache.installLastKnownGoodChannelState({ state }),
      ).rejects.toThrow("could not be verified after installation");
      expect(manifestPath).toBeUndefined();
      expect(linksDuringValidation).toBe(2);
      await cache.installVerifiedArtifact(manifestArtifact);
      expect(
        await cache.readLastKnownGoodChannelState({
          ontologyQueryArtifactChannelName: "stable",
        }),
      ).toBeNull();
      await cache.installLastKnownGoodChannelState({ state });
      expect(
        await cache.readLastKnownGoodChannelState({
          ontologyQueryArtifactChannelName: "stable",
        }),
      ).toEqual(state);
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test("preserves the preceding valid state when a later generation cannot commit", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot(
      "uo-cache-channel-state-crash-",
    );

    try {
      const firstCache = await createPersistentOntologyQueryArtifactCache({
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
      });
      const { state: firstState } =
        await createInstalledStateFixture(firstCache);
      const secondState = {
        ...firstState,
        channelManifestHttpValidator: {
          entityTag: '"not-committed"',
          lastModifiedHttpDate: null,
        },
      };
      await firstCache.installLastKnownGoodChannelState({ state: firstState });

      const fileSystem = {
        ...nodeFileSystem,
        async link(existingPath, newPath) {
          if (newPath.includes(join("channels", "stable", "state-"))) {
            const error = new Error("simulated state commit failure");
            error.code = "EIO";
            throw error;
          }

          return nodeFileSystem.link(existingPath, newPath);
        },
      };
      const restartedCache = await createPersistentOntologyQueryArtifactCache({
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
        fileSystem,
      });

      await expect(
        restartedCache.installLastKnownGoodChannelState({
          state: secondState,
        }),
      ).rejects.toThrow("simulated state commit failure");
      expect(
        await restartedCache.readLastKnownGoodChannelState({
          ontologyQueryArtifactChannelName: "stable",
        }),
      ).toEqual(firstState);
      expect(
        await nodeFileSystem.readdir(
          join(getRepositoryRootPath(cacheRoot), "temporary"),
        ),
      ).toEqual([]);
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test.each(["lstat", "open"])(
    "reads a surviving generation when the newest vanishes before %s",
    async (operation) => {
      const { parent, cacheRoot } = await createTemporaryCacheRoot("uo-state-");
      try {
        let target;
        const cache = await createPersistentOntologyQueryArtifactCache({
          ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
          ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
          fileSystem: {
            ...nodeFileSystem,
            async [operation](path, ...args) {
              if (path === target) {
                await nodeFileSystem.unlink(path);
                target = undefined;
              }
              return nodeFileSystem[operation](path, ...args);
            },
          },
        });
        const { state } = await createInstalledStateFixture(cache);
        await cache.installLastKnownGoodChannelState({ state });
        await cache.installLastKnownGoodChannelState({
          state: {
            ...state,
            channelManifestHttpValidator: {
              entityTag: '"newer"',
              lastModifiedHttpDate: null,
            },
          },
        });
        const channel = join(
          getRepositoryRootPath(cacheRoot),
          "channels",
          "stable",
        );
        const names = await nodeFileSystem.readdir(channel);
        expect(names).toHaveLength(2);
        target = join(channel, names.sort().at(-1));
        expect(
          await cache.readLastKnownGoodChannelState({
            ontologyQueryArtifactChannelName: "stable",
          }),
        ).toEqual(state);
        expect(target).toBeUndefined();
      } finally {
        await nodeFileSystem.rm(parent, { recursive: true, force: true });
      }
    },
  );

  test("promotes a catalog inside its own population lease", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot("uo-nested-");
    try {
      const cache = await createPersistentOntologyQueryArtifactCache({
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
        leaseAcquisitionTimeoutMilliseconds: 0,
      });
      const { state, catalogArtifact } =
        await createInstalledStateFixture(cache);
      await cache.withArtifactPopulationLease({
        expectedSha256: catalogArtifact.expectedSha256,
        operation: () => cache.installLastKnownGoodChannelState({ state }),
      });
      expect(
        await cache.readLastKnownGoodChannelState({
          ontologyQueryArtifactChannelName: "stable",
        }),
      ).toEqual(state);
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test("another channel can publish a shared catalog during generation retirement", async () => {
    const { parent, cacheRoot } =
      await createTemporaryCacheRoot("uo-retirement-");
    try {
      const options = {
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
        leaseAcquisitionTimeoutMilliseconds: 0,
      };
      const peer = await createPersistentOntologyQueryArtifactCache(options);
      const { state } = await createInstalledStateFixture(peer);
      const development = {
        ...state,
        ontologyQueryArtifactChannelName: "development",
      };
      const writer = await createPersistentOntologyQueryArtifactCache({
        ...options,
        fileSystem: {
          ...nodeFileSystem,
          async unlink(path) {
            if (basename(path) === "state-0000000000000001.json")
              await peer.installLastKnownGoodChannelState({
                state: development,
              });
            return nodeFileSystem.unlink(path);
          },
        },
      });
      for (let i = 0; i < 3; i += 1)
        await writer.installLastKnownGoodChannelState({ state });
      expect(
        await peer.readLastKnownGoodChannelState({
          ontologyQueryArtifactChannelName: "development",
        }),
      ).toEqual(development);
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test("readers and retention skip a linked generation while its publisher is still validating", async () => {
    const { parent, cacheRoot } =
      await createTemporaryCacheRoot("uo-provisional-");
    try {
      const options = {
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
      };
      const peer = await createPersistentOntologyQueryArtifactCache(options);
      const { state } = await createInstalledStateFixture(peer);
      await peer.installLastKnownGoodChannelState({ state });
      const channel = { ontologyQueryArtifactChannelName: "stable" };
      const replacement = {
        ...state,
        channelManifestHttpValidator: {
          entityTag: '"replacement"',
          lastModifiedHttpDate: null,
        },
      };
      const provisional = {
        ...state,
        channelManifestHttpValidator: {
          entityTag: '"provisional"',
          lastModifiedHttpDate: null,
        },
      };
      const root = getRepositoryRootPath(cacheRoot);
      let during;
      const writer = await createPersistentOntologyQueryArtifactCache({
        ...options,
        fileSystem: {
          ...nodeFileSystem,
          async link(from, to) {
            await nodeFileSystem.link(from, to);
            if (basename(to) === "state-0000000000000002.json") {
              during = await peer.readLastKnownGoodChannelState(channel);
              await nodeFileSystem.utimes(
                join(root, "locks", "channels", "stable.lease", "owner.json"),
                1,
                1,
              );
              await peer.installLastKnownGoodChannelState({
                state: replacement,
              });
              // The original writer subsequently fails to accept this reservation.
              await nodeFileSystem.unlink(to);
            }
          },
        },
      });
      await expect(
        writer.installLastKnownGoodChannelState({ state: provisional }),
      ).rejects.toThrow();
      expect(during).toEqual(state);
      expect(await peer.readLastKnownGoodChannelState(channel)).toEqual(
        replacement,
      );
      await nodeFileSystem.writeFile(
        join(root, "channels", "stable", "state-0000000000000003.json"),
        "corrupt",
      );
      expect(await peer.readLastKnownGoodChannelState(channel)).toEqual(state);
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test.each([false, true])(
    "reads completed replay aliases on restart with concurrent name reuse %s",
    async (reuse) => {
      const { parent, cacheRoot } = await createTemporaryCacheRoot("uo-alias-");
      try {
        const options = {
          ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
          ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
        };
        const writer =
          await createPersistentOntologyQueryArtifactCache(options);
        const { state } = await createInstalledStateFixture(writer);
        const directory = join(
          getRepositoryRootPath(cacheRoot),
          "channels",
          "stable",
        );
        const first = join(directory, "state-0000000000000001.json");
        const second = join(directory, "state-0000000000000002.json");
        await nodeFileSystem.writeFile(
          first,
          serializeCanonicalOntologyQueryChannelLastKnownGoodState(state),
          { mode: 0o600 },
        );
        await nodeFileSystem.link(first, second);
        const cache = await createPersistentOntologyQueryArtifactCache(options);
        expect(
          await cache.readLastKnownGoodChannelState({
            ontologyQueryArtifactChannelName: "stable",
          }),
        ).toEqual(state);
        let removeAlias = false;
        const staging = join(
          getRepositoryRootPath(cacheRoot),
          "temporary",
          "channel-state-stable-reused.json",
        );
        if (reuse)
          await nodeFileSystem.writeFile(
            staging,
            serializeCanonicalOntologyQueryChannelLastKnownGoodState({
              ...state,
              channelManifestHttpValidator: {
                entityTag: '"pending"',
                lastModifiedHttpDate: null,
              },
            }),
            { mode: 0o600 },
          );
        const observer = await createPersistentOntologyQueryArtifactCache({
          ...options,
          fileSystem: {
            ...nodeFileSystem,
            async readdir(path, settings) {
              const names = await nodeFileSystem.readdir(path, settings);
              return path === directory ? names.sort() : names;
            },
            async lstat(path) {
              const metadata = await nodeFileSystem.lstat(path);
              if (removeAlias && path === first) {
                await nodeFileSystem.unlink(second);
                if (reuse) await nodeFileSystem.link(staging, second);
                removeAlias = false;
              }
              return metadata;
            },
          },
        });
        removeAlias = true;
        expect(
          await observer.readLastKnownGoodChannelState({
            ontologyQueryArtifactChannelName: "stable",
          }),
        ).toEqual(state);
        expect(removeAlias).toBe(false);
      } finally {
        await nodeFileSystem.rm(parent, { recursive: true, force: true });
      }
    },
  );

  test.each([2, 3])(
    "retiring replay alias %i cannot admit a still-staged survivor",
    async (retiring) => {
      const { parent, cacheRoot } =
        await createTemporaryCacheRoot("uo-surviving-");
      try {
        const options = {
          ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
          ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
        };
        const writer =
          await createPersistentOntologyQueryArtifactCache(options);
        const { state } = await createInstalledStateFixture(writer);
        await writer.installLastKnownGoodChannelState({ state });
        const root = getRepositoryRootPath(cacheRoot);
        const directory = join(root, "channels", "stable");
        const staging = join(
          root,
          "temporary",
          "channel-state-stable-replay.json",
        );
        await nodeFileSystem.writeFile(
          staging,
          serializeCanonicalOntologyQueryChannelLastKnownGoodState({
            ...state,
            channelManifestHttpValidator: {
              entityTag: '"pending"',
              lastModifiedHttpDate: null,
            },
          }),
          { mode: 0o600 },
        );
        const generation = (n) =>
          join(directory, `state-000000000000000${n}.json`);
        await nodeFileSystem.link(staging, generation(2));
        await nodeFileSystem.link(staging, generation(3));
        let inspecting = false;
        const observer = await createPersistentOntologyQueryArtifactCache({
          ...options,
          fileSystem: {
            ...nodeFileSystem,
            async readdir(path, settings) {
              const names = await nodeFileSystem.readdir(path, settings);
              return path === directory ? names.sort() : names;
            },
            async lstat(path) {
              const stats = await nodeFileSystem.lstat(path);
              if (inspecting && path === generation(3)) {
                await nodeFileSystem.unlink(generation(retiring));
                inspecting = false;
              }
              return stats;
            },
          },
        });
        inspecting = true;
        expect(
          await observer.readLastKnownGoodChannelState({
            ontologyQueryArtifactChannelName: "stable",
          }),
        ).toEqual(state);
        expect(inspecting).toBe(false);
        expect((await nodeFileSystem.lstat(staging)).nlink).toBe(2);
      } finally {
        await nodeFileSystem.rm(parent, { recursive: true, force: true });
      }
    },
  );

  test.each([false, true])(
    "reconciles an alias group shrinking twice with a staging link present %s",
    async (staged) => {
      const { parent, cacheRoot } =
        await createTemporaryCacheRoot("uo-shrinking-");
      try {
        const options = {
          ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
          ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
        };
        const writer =
          await createPersistentOntologyQueryArtifactCache(options);
        const { state } = await createInstalledStateFixture(writer);
        const root = getRepositoryRootPath(cacheRoot);
        const directory = join(root, "channels", "stable");
        const name = (number) =>
          join(directory, `state-${String(number).padStart(16, "0")}.json`);
        await nodeFileSystem.writeFile(
          name(1),
          serializeCanonicalOntologyQueryChannelLastKnownGoodState(state),
          { mode: 0o600 },
        );
        for (const n of [2, 3, 4]) await nodeFileSystem.link(name(1), name(n));
        if (staged)
          await nodeFileSystem.link(
            name(1),
            join(root, "temporary", "channel-state-stable-lost.json"),
          );
        let pass = 0;
        const observer = await createPersistentOntologyQueryArtifactCache({
          ...options,
          fileSystem: {
            ...nodeFileSystem,
            async readdir(path, settings) {
              const names = await nodeFileSystem.readdir(path, settings);
              return path === directory ? names.sort() : names;
            },
            async lstat(path) {
              const stats = await nodeFileSystem.lstat(path);
              if (pass === 1 && path === name(2)) {
                await nodeFileSystem.unlink(name(3));
                pass = 2;
              } else if (pass === 2 && path === name(1)) {
                await nodeFileSystem.unlink(name(2));
                pass = 3;
              }
              return stats;
            },
          },
        });
        pass = 1;
        const result = await observer.readLastKnownGoodChannelState({
          ontologyQueryArtifactChannelName: "stable",
        });
        expect(pass).toBe(3);
        expect((await nodeFileSystem.lstat(name(4))).nlink).toBe(
          staged ? 3 : 2,
        );
        expect(result).toEqual(staged ? null : state);
      } finally {
        await nodeFileSystem.rm(parent, { recursive: true, force: true });
      }
    },
  );

  test("a lost admission acknowledgment preserves the fallback already accepted by a successor", async () => {
    const { parent, cacheRoot } =
      await createTemporaryCacheRoot("uo-admitted-");
    try {
      const options = {
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
      };
      const peer = await createPersistentOntologyQueryArtifactCache(options);
      const { state } = await createInstalledStateFixture(peer);
      await peer.installLastKnownGoodChannelState({ state });
      const root = getRepositoryRootPath(cacheRoot);
      const admitted = {
        ...state,
        channelManifestHttpValidator: {
          entityTag: '"admitted"',
          lastModifiedHttpDate: null,
        },
      };
      let interrupted = false;
      const writer = await createPersistentOntologyQueryArtifactCache({
        ...options,
        fileSystem: {
          ...nodeFileSystem,
          async rename(from, to) {
            await nodeFileSystem.rename(from, to);
            if (
              dirname(from) === join(root, "temporary") &&
              basename(from).startsWith("channel-state-")
            ) {
              await nodeFileSystem.utimes(
                join(root, "locks", "channels", "stable.lease", "owner.json"),
                1,
                1,
              );
              await peer.installLastKnownGoodChannelState({ state });
              interrupted = true;
              throw Object.assign(new Error("lost admission acknowledgment"), {
                code: "EIO",
              });
            }
          },
        },
      });
      await expect(
        writer.installLastKnownGoodChannelState({ state: admitted }),
      ).rejects.toThrow("lost admission acknowledgment");
      expect(interrupted).toBe(true);
      const directory = join(root, "channels", "stable");
      await nodeFileSystem.writeFile(
        join(directory, "state-0000000000000003.json"),
        "corrupt",
      );
      expect(
        await peer.readLastKnownGoodChannelState({
          ontologyQueryArtifactChannelName: "stable",
        }),
      ).toEqual(admitted);
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test("a replacement reservation does not inherit the earlier occupant's eligibility", async () => {
    const { parent, cacheRoot } =
      await createTemporaryCacheRoot("uo-replacement-");
    try {
      const options = {
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
      };
      const writer = await createPersistentOntologyQueryArtifactCache(options);
      const { state } = await createInstalledStateFixture(writer);
      await writer.installLastKnownGoodChannelState({ state });
      await writer.installLastKnownGoodChannelState({ state });
      const root = getRepositoryRootPath(cacheRoot);
      const latest = join(
        root,
        "channels",
        "stable",
        "state-0000000000000002.json",
      );
      const pending = join(root, "temporary", "channel-state-stable-late.json");
      await nodeFileSystem.writeFile(
        pending,
        serializeCanonicalOntologyQueryChannelLastKnownGoodState({
          ...state,
          channelManifestHttpValidator: {
            entityTag: '"uncommitted"',
            lastModifiedHttpDate: null,
          },
        }),
        { mode: 0o600 },
      );
      let replace = false;
      const observer = await createPersistentOntologyQueryArtifactCache({
        ...options,
        fileSystem: {
          ...nodeFileSystem,
          async lstat(path) {
            const stats = await nodeFileSystem.lstat(path);
            if (replace && path === latest) {
              await nodeFileSystem.unlink(path);
              await nodeFileSystem.link(pending, path);
              replace = false;
            }
            return stats;
          },
        },
      });
      replace = true;
      expect(
        await observer.readLastKnownGoodChannelState({
          ontologyQueryArtifactChannelName: "stable",
        }),
      ).toEqual(state);
      expect(replace).toBe(false);
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test("a writer losing its lease at staging release cannot become a recovery point", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot("uo-handoff-");
    try {
      const options = {
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
      };
      const peer = await createPersistentOntologyQueryArtifactCache(options);
      const { state } = await createInstalledStateFixture(peer);
      await peer.installLastKnownGoodChannelState({ state });
      const root = getRepositoryRootPath(cacheRoot);
      let handoff = false;
      async function preempt(path) {
        if (
          handoff ||
          dirname(path) !== join(root, "temporary") ||
          !basename(path).startsWith("channel-state-")
        )
          return;
        handoff = true;
        await nodeFileSystem.utimes(
          join(root, "locks", "channels", "stable.lease", "owner.json"),
          1,
          1,
        );
        await peer.installLastKnownGoodChannelState({ state });
      }
      const writer = await createPersistentOntologyQueryArtifactCache({
        ...options,
        fileSystem: {
          ...nodeFileSystem,
          async unlink(path) {
            await preempt(path);
            return nodeFileSystem.unlink(path);
          },
          async rename(from, to) {
            await preempt(from);
            return nodeFileSystem.rename(from, to);
          },
        },
      });
      await expect(
        writer.installLastKnownGoodChannelState({
          state: {
            ...state,
            channelManifestHttpValidator: {
              entityTag: '"superseded"',
              lastModifiedHttpDate: null,
            },
          },
        }),
      ).rejects.toThrow();
      expect(handoff).toBe(true);
      const channel = join(root, "channels", "stable");
      expect((await nodeFileSystem.readdir(channel)).sort()).toEqual([
        "state-0000000000000001.json",
        "state-0000000000000003.json",
      ]);
      await nodeFileSystem.writeFile(
        join(channel, "state-0000000000000003.json"),
        "corrupt",
      );
      expect(
        await peer.readLastKnownGoodChannelState({
          ontologyQueryArtifactChannelName: "stable",
        }),
      ).toEqual(state);
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test("a catalog lost at publication does not retire the earlier fallback", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot("uo-credit-");
    try {
      const options = {
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
      };
      const peer = await createPersistentOntologyQueryArtifactCache(options);
      const { state } = await createInstalledStateFixture(peer);
      await peer.installLastKnownGoodChannelState({ state });
      await peer.installLastKnownGoodChannelState({ state });
      const latest = await createArtifactFixture("new catalog");
      await peer.installVerifiedArtifact(latest);
      let interrupted = false;
      const cache = await createPersistentOntologyQueryArtifactCache({
        ...options,
        fileSystem: {
          ...nodeFileSystem,
          async unlink(path) {
            if (basename(path).startsWith("channel-state-")) {
              await nodeFileSystem.unlink(
                getArtifactPath(cacheRoot, latest.expectedSha256),
              );
              interrupted = true;
            }
            return nodeFileSystem.unlink(path);
          },
        },
      });
      await expect(
        cache.installLastKnownGoodChannelState({
          state: {
            ...state,
            ontologyQueryCatalogReference: {
              relativePath: `catalogs/${latest.expectedSha256}.json`,
              sha256: latest.expectedSha256,
              byteLength: latest.expectedByteLength,
            },
          },
        }),
      ).rejects.toThrow();
      expect(interrupted).toBe(true);
      const directory = join(
        getRepositoryRootPath(cacheRoot),
        "channels",
        "stable",
      );
      expect((await nodeFileSystem.readdir(directory)).sort()).toEqual([
        "state-0000000000000001.json",
        "state-0000000000000002.json",
      ]);
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test("a delayed link into a reused generation number does not leave a rejected state", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot("uo-reused-");
    try {
      const options = {
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
      };
      const peer = await createPersistentOntologyQueryArtifactCache(options);
      const { state } = await createInstalledStateFixture(peer);
      const root = getRepositoryRootPath(cacheRoot);
      let delayed = false;
      const cache = await createPersistentOntologyQueryArtifactCache({
        ...options,
        fileSystem: {
          ...nodeFileSystem,
          async link(from, to) {
            if (basename(to) === "state-0000000000000001.json") {
              await nodeFileSystem.utimes(
                join(root, "locks", "channels", "stable.lease", "owner.json"),
                1,
                1,
              );
              for (let i = 0; i < 3; i += 1)
                await peer.installLastKnownGoodChannelState({ state });
              delayed = true;
            }
            return nodeFileSystem.link(from, to);
          },
        },
      });
      await expect(
        cache.installLastKnownGoodChannelState({ state }),
      ).rejects.toThrow();
      expect(delayed).toBe(true);
      expect(
        (await nodeFileSystem.readdir(join(root, "channels", "stable"))).sort(),
      ).toEqual(["state-0000000000000002.json", "state-0000000000000003.json"]);
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test("recognizes a completed channel link reported as a collision", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot("uo-replay-");
    try {
      let replayed = false;
      const cache = await createPersistentOntologyQueryArtifactCache({
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
        fileSystem: {
          ...nodeFileSystem,
          async link(from, to) {
            await nodeFileSystem.link(from, to);
            if (basename(to) === "state-0000000000000001.json") {
              replayed = true;
              throw Object.assign(new Error("replayed link"), {
                code: "EEXIST",
              });
            }
          },
        },
      });
      const { state } = await createInstalledStateFixture(cache);
      await cache.installLastKnownGoodChannelState({ state });
      expect(replayed).toBe(true);
      const directory = join(
        getRepositoryRootPath(cacheRoot),
        "channels",
        "stable",
      );
      expect(await nodeFileSystem.readdir(directory)).toEqual([
        "state-0000000000000001.json",
      ]);
      expect(
        await cache.readLastKnownGoodChannelState({
          ontologyQueryArtifactChannelName: "stable",
        }),
      ).toEqual(state);
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test("two newer accepted states retire abandoned reservations without giving them recovery credit", async () => {
    const { parent, cacheRoot } =
      await createTemporaryCacheRoot("uo-abandoned-");
    try {
      const cache = await createPersistentOntologyQueryArtifactCache({
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
      });
      const { state } = await createInstalledStateFixture(cache);
      const root = getRepositoryRootPath(cacheRoot);
      const temporary = join(
        root,
        "temporary",
        "channel-state-stable-interrupted.json",
      );
      await nodeFileSystem.writeFile(
        temporary,
        serializeCanonicalOntologyQueryChannelLastKnownGoodState(state),
        { mode: 0o600 },
      );
      const directory = join(root, "channels", "stable");
      const abandoned = join(directory, "state-0000000000000001.json");
      await nodeFileSystem.link(temporary, abandoned);
      expect(
        await cache.readLastKnownGoodChannelState({
          ontologyQueryArtifactChannelName: "stable",
        }),
      ).toBeNull();
      await cache.installLastKnownGoodChannelState({ state });
      await nodeFileSystem.access(abandoned);
      await cache.installLastKnownGoodChannelState({ state });
      expect((await nodeFileSystem.readdir(directory)).sort()).toEqual([
        "state-0000000000000002.json",
        "state-0000000000000003.json",
      ]);
      await nodeFileSystem.access(temporary);
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test("allocates distinct generations to concurrent channel writers", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot(
      "uo-cache-channel-state-writers-",
    );

    try {
      const cache = await createPersistentOntologyQueryArtifactCache({
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
        leaseRetryDelayMilliseconds: 5,
      });
      const { state: firstState } = await createInstalledStateFixture(cache, {
        channelManifestHttpValidator: {
          entityTag: '"writer-one"',
          lastModifiedHttpDate: null,
        },
      });
      const secondState = {
        ...firstState,
        channelManifestHttpValidator: {
          entityTag: '"writer-two"',
          lastModifiedHttpDate: null,
        },
      };

      await Promise.all([
        cache.installLastKnownGoodChannelState({ state: firstState }),
        cache.installLastKnownGoodChannelState({ state: secondState }),
      ]);

      const channelDirectoryPath = join(
        getRepositoryRootPath(cacheRoot),
        "channels",
        "stable",
      );
      const generationFileNames = [
        "state-0000000000000001.json",
        "state-0000000000000002.json",
      ];
      expect(await nodeFileSystem.readdir(channelDirectoryPath)).toEqual(
        generationFileNames,
      );

      // Neither writer is promised the lease first, so the durable guarantee is
      // that each one occupies its own generation and that a reader observes
      // whichever of them committed the newest generation.
      const persistedStates = await Promise.all(
        generationFileNames.map(async (fileName) =>
          parseOntologyQueryChannelLastKnownGoodStateBytes(
            await nodeFileSystem.readFile(join(channelDirectoryPath, fileName)),
          ),
        ),
      );
      expect(persistedStates).toContainEqual(firstState);
      expect(persistedStates).toContainEqual(secondState);
      expect(
        await cache.readLastKnownGoodChannelState({
          ontologyQueryArtifactChannelName: "stable",
        }),
      ).toEqual(persistedStates[1]);
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test("keeps a committed newest state when preceding-generation cleanup fails", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot(
      "uo-cache-channel-state-cleanup-failure-",
    );

    try {
      const firstCache = await createPersistentOntologyQueryArtifactCache({
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
      });
      const { state: firstState } =
        await createInstalledStateFixture(firstCache);
      const createStateVariant = (entityTag) => ({
        ...firstState,
        channelManifestHttpValidator: {
          entityTag,
          lastModifiedHttpDate: null,
        },
      });
      const secondState = createStateVariant('"second"');
      const thirdState = createStateVariant('"third-committed"');
      const fourthState = createStateVariant('"fourth"');
      await firstCache.installLastKnownGoodChannelState({ state: firstState });
      await firstCache.installLastKnownGoodChannelState({ state: secondState });

      let injectedCleanupFailure = false;
      const fileSystem = {
        ...nodeFileSystem,
        async unlink(path) {
          if (
            !injectedCleanupFailure &&
            path.endsWith("state-0000000000000001.json")
          ) {
            injectedCleanupFailure = true;
            const error = new Error("simulated state cleanup failure");
            error.code = "EACCES";
            throw error;
          }

          return nodeFileSystem.unlink(path);
        },
      };
      const interruptedCache = await createPersistentOntologyQueryArtifactCache(
        {
          ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
          ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
          fileSystem,
        },
      );

      await expect(
        interruptedCache.installLastKnownGoodChannelState({
          state: thirdState,
        }),
      ).rejects.toThrow("simulated state cleanup failure");
      expect(injectedCleanupFailure).toBe(true);

      const restartedCache = await createPersistentOntologyQueryArtifactCache({
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
      });
      expect(
        await restartedCache.readLastKnownGoodChannelState({
          ontologyQueryArtifactChannelName: "stable",
        }),
      ).toEqual(thirdState);
      await restartedCache.installLastKnownGoodChannelState({
        state: fourthState,
      });
      expect(
        await nodeFileSystem.readdir(
          join(getRepositoryRootPath(cacheRoot), "channels", "stable"),
        ),
      ).toEqual(["state-0000000000000003.json", "state-0000000000000004.json"]);
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });
});

describe("persistent ontology query-artifact cache eviction", () => {
  test("evicts least-recently-used canonical artifact bytes to the exact budget", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot(
      "uo-cache-eviction-order-",
    );
    const oldestArtifact = await createArtifactFixture("a".repeat(10));
    const middleArtifact = await createArtifactFixture("b".repeat(20));
    const newestArtifact = await createArtifactFixture("c".repeat(30));

    try {
      const cache = await createPersistentOntologyQueryArtifactCache({
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
        maximumPersistentQueryArtifactCacheByteSize: 35,
      });

      for (const artifact of [oldestArtifact, middleArtifact, newestArtifact]) {
        await cache.installVerifiedArtifact(artifact);
      }

      await nodeFileSystem.utimes(
        getArtifactPath(cacheRoot, oldestArtifact.expectedSha256),
        new Date("2026-01-01T00:00:00.000Z"),
        new Date("2026-01-01T00:00:00.000Z"),
      );
      await nodeFileSystem.utimes(
        getArtifactPath(cacheRoot, middleArtifact.expectedSha256),
        new Date("2026-01-02T00:00:00.000Z"),
        new Date("2026-01-02T00:00:00.000Z"),
      );
      await nodeFileSystem.utimes(
        getArtifactPath(cacheRoot, newestArtifact.expectedSha256),
        new Date("2026-01-03T00:00:00.000Z"),
        new Date("2026-01-03T00:00:00.000Z"),
      );

      await cache.prune({ protectedArtifactSha256Values: new Set() });

      expect(await cache.readVerifiedArtifact(oldestArtifact)).toBeNull();
      expect(await cache.readVerifiedArtifact(middleArtifact)).toBeNull();
      expect(
        Buffer.from(await cache.readVerifiedArtifact(newestArtifact)),
      ).toEqual(newestArtifact.bytes);
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test("persists verified-read recency before choosing an eviction victim", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot(
      "uo-cache-eviction-recency-",
    );
    const recentlyReadArtifact = await createArtifactFixture("x".repeat(16));
    const previouslyNewerArtifact = await createArtifactFixture("y".repeat(16));

    try {
      const cache = await createPersistentOntologyQueryArtifactCache({
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
        maximumPersistentQueryArtifactCacheByteSize: 16,
        wallClockTime: () => new Date("2030-01-01T00:00:00.000Z"),
      });
      await cache.installVerifiedArtifact(recentlyReadArtifact);
      await cache.installVerifiedArtifact(previouslyNewerArtifact);
      await nodeFileSystem.utimes(
        getArtifactPath(cacheRoot, recentlyReadArtifact.expectedSha256),
        new Date("2026-01-01T00:00:00.000Z"),
        new Date("2026-01-01T00:00:00.000Z"),
      );
      await nodeFileSystem.utimes(
        getArtifactPath(cacheRoot, previouslyNewerArtifact.expectedSha256),
        new Date("2026-01-02T00:00:00.000Z"),
        new Date("2026-01-02T00:00:00.000Z"),
      );

      await cache.readVerifiedArtifact(recentlyReadArtifact);
      await cache.prune({ protectedArtifactSha256Values: [] });

      expect(
        Buffer.from(await cache.readVerifiedArtifact(recentlyReadArtifact)),
      ).toEqual(recentlyReadArtifact.bytes);
      expect(
        await cache.readVerifiedArtifact(previouslyNewerArtifact),
      ).toBeNull();
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test.each([
    ["file", "lstat"],
    ["directory", "lstat"],
    ["directory", "readdir"],
  ])(
    "continues eviction when a listed %s disappears before %s",
    async (kind, operation) => {
      const { parent, cacheRoot } = await createTemporaryCacheRoot("uo-evict-");
      try {
        let target;
        const cache = await createPersistentOntologyQueryArtifactCache({
          ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
          ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
          maximumPersistentQueryArtifactCacheByteSize: 1,
          fileSystem: {
            ...nodeFileSystem,
            async [operation](path, ...args) {
              if (path === target) {
                if (kind === "directory") await nodeFileSystem.rmdir(path);
                else await nodeFileSystem.unlink(path);
                target = undefined;
              }
              return nodeFileSystem[operation](path, ...args);
            },
          },
        });
        const removed = await createArtifactFixture("removed by another cache");
        const sibling = await createArtifactFixture("still eligible");
        await cache.installVerifiedArtifact(removed);
        await cache.installVerifiedArtifact(sibling);
        const file = getArtifactPath(cacheRoot, removed.expectedSha256);
        if (kind === "directory") await nodeFileSystem.unlink(file);
        target = kind === "file" ? file : dirname(file);
        await cache.prune({});
        expect(target).toBeUndefined();
        expect(await cache.readVerifiedArtifact(sibling)).toBeNull();
      } finally {
        await nodeFileSystem.rm(parent, { recursive: true, force: true });
      }
    },
  );

  test.each(["lstat", "open"])(
    "defers eviction when a writer retires a listed generation before %s",
    async (operation) => {
      const { parent, cacheRoot } =
        await createTemporaryCacheRoot("uo-rotation-");
      const options = {
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
        maximumPersistentQueryArtifactCacheByteSize: 1,
      };
      try {
        const writer =
          await createPersistentOntologyQueryArtifactCache(options);
        const { state } = await createInstalledStateFixture(writer);
        await writer.installLastKnownGoodChannelState({ state });
        await writer.installLastKnownGoodChannelState({ state });
        const latest = await createArtifactFixture("latest catalog");
        const nextState = {
          ...state,
          ontologyQueryCatalogReference: {
            relativePath: `catalogs/${latest.expectedSha256}.json`,
            sha256: latest.expectedSha256,
            byteLength: latest.expectedByteLength,
          },
        };
        await writer.installVerifiedArtifact(latest);
        const extra = await createArtifactFixture("evict on next sweep");
        await writer.installVerifiedArtifact(extra);
        let rotate = false;
        const reader = await createPersistentOntologyQueryArtifactCache({
          ...options,
          fileSystem: {
            ...nodeFileSystem,
            async [operation](path, ...args) {
              if (rotate && basename(path) === "state-0000000000000001.json") {
                rotate = false;
                await writer.installLastKnownGoodChannelState({
                  state: nextState,
                });
                await expect(nodeFileSystem.lstat(path)).rejects.toMatchObject({
                  code: "ENOENT",
                });
              }
              return nodeFileSystem[operation](path, ...args);
            },
          },
        });
        rotate = true;
        await reader.prune({});
        expect(rotate).toBe(false);
        const channel = { ontologyQueryArtifactChannelName: "stable" };
        expect(await writer.readLastKnownGoodChannelState(channel)).toEqual(
          nextState,
        );
        expect(await writer.readVerifiedArtifact(extra)).toEqual(extra.bytes);
        await reader.prune({});
        expect(await writer.readVerifiedArtifact(extra)).toBeNull();
        expect(await writer.readLastKnownGoodChannelState(channel)).toEqual(
          nextState,
        );
      } finally {
        await nodeFileSystem.rm(parent, { recursive: true, force: true });
      }
    },
  );

  test("protects a cached catalog promoted while pruning scans a different channel", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot("uo-promote-");
    try {
      const options = {
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
        maximumPersistentQueryArtifactCacheByteSize: 1,
      };
      const writer = await createPersistentOntologyQueryArtifactCache(options);
      const { state } = await createInstalledStateFixture(writer);
      await writer.installLastKnownGoodChannelState({ state });
      const promoted = await createArtifactFixture("promoted");
      const unused = await createArtifactFixture("unused");
      await writer.installVerifiedArtifact(promoted);
      await writer.installVerifiedArtifact(unused);
      const nextState = {
        ...state,
        ontologyQueryCatalogReference: {
          relativePath: `catalogs/${promoted.expectedSha256}.json`,
          sha256: promoted.expectedSha256,
          byteLength: promoted.expectedByteLength,
        },
      };
      const development = join(
        getRepositoryRootPath(cacheRoot),
        "channels",
        "development",
      );
      let promote = false;
      const reader = await createPersistentOntologyQueryArtifactCache({
        ...options,
        fileSystem: {
          ...nodeFileSystem,
          async readdir(path, ...args) {
            if (promote && path === development) {
              promote = false;
              await writer.installLastKnownGoodChannelState({
                state: nextState,
              });
            }
            return nodeFileSystem.readdir(path, ...args);
          },
        },
      });
      promote = true;
      await reader.prune({});
      expect(promote).toBe(false);
      expect(
        await writer.readLastKnownGoodChannelState({
          ontologyQueryArtifactChannelName: "stable",
        }),
      ).toEqual(nextState);
      expect(await writer.readVerifiedArtifact(unused)).toBeNull();
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test("stops a sweep when a read changes its eviction order", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot("uo-recency-");
    try {
      const older = await createArtifactFixture("old");
      const newer = await createArtifactFixture("new");
      const oldestPath = getArtifactPath(cacheRoot, older.expectedSha256);
      let observations;
      const cache = await createPersistentOntologyQueryArtifactCache({
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
        maximumPersistentQueryArtifactCacheByteSize: 3,
        fileSystem: {
          ...nodeFileSystem,
          async lstat(path) {
            if (path === oldestPath && observations !== undefined) {
              observations += 1;
              // The unlocked estimate and the admitted inventory precede the final check.
              if (observations === 3) await nodeFileSystem.utimes(path, 2, 2);
            }
            return nodeFileSystem.lstat(path);
          },
        },
      });
      await cache.installVerifiedArtifact(older);
      await cache.installVerifiedArtifact(newer);
      const newestPath = getArtifactPath(cacheRoot, newer.expectedSha256);
      await nodeFileSystem.utimes(oldestPath, 1, 1);
      await nodeFileSystem.utimes(newestPath, 3, 3);
      observations = 0;
      await cache.prune({});
      expect(observations).toBe(3);
      await nodeFileSystem.access(newestPath);
      await cache.prune({});
      expect(await cache.readVerifiedArtifact(older)).toBeNull();
      expect(await cache.readVerifiedArtifact(newer)).toEqual(newer.bytes);
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test("redacts channel heartbeat inspection failures during pruning", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot("uo-inspect-");
    try {
      const error = Object.assign(new Error(cacheRoot), { code: "EACCES" });
      const cache = await createPersistentOntologyQueryArtifactCache({
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
        maximumPersistentQueryArtifactCacheByteSize: 1,
        fileSystem: {
          ...nodeFileSystem,
          async lstat(path) {
            if (basename(path) === "stable.lease") throw error;
            return nodeFileSystem.lstat(path);
          },
        },
      });
      const artifact = await createArtifactFixture("eligible");
      await cache.installVerifiedArtifact(artifact);
      await expect(cache.prune({})).rejects.toMatchObject({
        safeErrorCode: "UNSAFE_CACHE_DIRECTORY",
        cause: error,
        message: expect.not.stringContaining(cacheRoot),
      });
      expect(await cache.readVerifiedArtifact(artifact)).toEqual(
        artifact.bytes,
      );
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test.each([false, true])(
    "overlapping sweeps pay down one overage even if victim order changes (%s)",
    async (reorder) => {
      const { parent, cacheRoot } =
        await createTemporaryCacheRoot("uo-sweeps-");
      try {
        const options = {
          ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
          ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
          maximumPersistentQueryArtifactCacheByteSize: 20,
        };
        const second =
          await createPersistentOntologyQueryArtifactCache(options);
        const artifacts = [];
        for (const digit of ["1", "2", "3"]) {
          const artifact = await createArtifactFixture(digit.repeat(10));
          artifacts.push(artifact);
          await second.installVerifiedArtifact(artifact);
          const path = getArtifactPath(cacheRoot, artifact.expectedSha256);
          await nodeFileSystem.utimes(path, Number(digit), Number(digit));
        }
        const oldest = getArtifactPath(cacheRoot, artifacts[0].expectedSha256);
        let overlapped = false;
        const first = await createPersistentOntologyQueryArtifactCache({
          ...options,
          fileSystem: {
            ...nodeFileSystem,
            async rename(path, to) {
              if (path === oldest) {
                if (reorder) {
                  const next = getArtifactPath(
                    cacheRoot,
                    artifacts[1].expectedSha256,
                  );
                  await nodeFileSystem.utimes(next, 0.5, 0.5);
                }
                await second.prune({});
                overlapped = true;
              }
              return nodeFileSystem.rename(path, to);
            },
          },
        });
        await first.prune({});
        expect(overlapped).toBe(true);
        expect(await second.readVerifiedArtifact(artifacts[0])).toBeNull();
        for (const artifact of artifacts.slice(1)) {
          expect(await second.readVerifiedArtifact(artifact)).toEqual(
            artifact.bytes,
          );
        }
      } finally {
        await nodeFileSystem.rm(parent, { recursive: true, force: true });
      }
    },
  );

  test("a sweep amortizes lease flushes across a batch of removals", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot("uo-batch-");
    try {
      let flushes = 0;
      const cache = await createPersistentOntologyQueryArtifactCache({
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
        maximumPersistentQueryArtifactCacheByteSize: 1,
        fileSystem: {
          ...nodeFileSystem,
          async open(path, ...args) {
            const handle = await nodeFileSystem.open(path, ...args);
            if (args[0] !== "wx") return handle;
            const sync = handle.sync.bind(handle);
            handle.sync = async () => {
              flushes += 1;
              return sync();
            };
            return handle;
          },
        },
      });
      const artifacts = [];
      for (let i = 0; i < 12; i += 1) {
        const artifact = await createArtifactFixture(`unused index ${i}`);
        await cache.installVerifiedArtifact(artifact);
        artifacts.push(artifact);
      }
      expect(flushes).toBeGreaterThan(0);
      flushes = 0;
      await cache.prune({});
      expect(flushes).toBeLessThan(artifacts.length);
      for (const artifact of artifacts)
        expect(await cache.readVerifiedArtifact(artifact)).toBeNull();
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test("redacts an eviction lease release failure without losing its cause", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot("uo-release-");
    try {
      const denied = Object.assign(new Error(cacheRoot), { code: "EACCES" });
      let deleted = false;
      let offset = 0;
      const artifact = await createArtifactFixture("unused index");
      const target = getArtifactPath(cacheRoot, artifact.expectedSha256);
      const cache = await createPersistentOntologyQueryArtifactCache({
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
        maximumPersistentQueryArtifactCacheByteSize: 1,
        wallClockTime: () => new Date(Date.now() + offset),
        fileSystem: {
          ...nodeFileSystem,
          async rename(path, to) {
            await nodeFileSystem.rename(path, to);
            if (target === path) deleted = true;
          },
          async lstat(path) {
            if (deleted && basename(path) === "owner.json") throw denied;
            return nodeFileSystem.lstat(path);
          },
        },
      });
      await cache.installVerifiedArtifact(artifact);
      await expect(cache.prune({})).rejects.toMatchObject({
        safeErrorCode: "UNSAFE_CACHE_DIRECTORY",
        cause: denied,
        message: expect.not.stringContaining(cacheRoot),
      });
      expect(deleted).toBe(true);
      deleted = false;
      offset = 31000;
      const next = await createArtifactFixture("unused after recovery");
      await cache.installVerifiedArtifact(next);
      await cache.prune({});
      expect(await cache.readVerifiedArtifact(next)).toBeNull();
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test.each([
    ["ENOTEMPTY", false],
    ["EEXIST", false],
    ["EIO", true],
    ["EPERM", true],
    ["EPERM", false],
  ])(
    "classifies sweep admission %s by its cause with competing owner %s",
    async (code, competing) => {
      const { parent, cacheRoot } =
        await createTemporaryCacheRoot("uo-collision-");
      try {
        let attempted = false;
        const error = Object.assign(new Error("admission"), { code });
        const cache = await createPersistentOntologyQueryArtifactCache({
          platform: "win32",
          ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
          ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
          maximumPersistentQueryArtifactCacheByteSize: 1,
          fileSystem: {
            ...nodeFileSystem,
            async rename(from, to) {
              if (basename(to) === "eviction.lease") {
                attempted = true;
                if (competing) {
                  await nodeFileSystem.mkdir(to, { mode: 0o700 });
                  await nodeFileSystem.mkdir(join(to, "peer"), { mode: 0o700 });
                  await nodeFileSystem.writeFile(
                    join(to, "peer", "owner.json"),
                    JSON.stringify({
                      leaseOwnerKind:
                        "universal_ontology_query_cache_lease_owner",
                      leaseOwnerFormatVersion: 1,
                      ownerProcessId: process.pid,
                      ownerToken: "peer",
                    }),
                    { mode: 0o600 },
                  );
                }
                throw error;
              }
              return nodeFileSystem.rename(from, to);
            },
          },
        });
        const artifact = await createArtifactFixture("occupied");
        await cache.installVerifiedArtifact(artifact);
        if (code === "EIO" || (code === "EPERM" && !competing))
          await expect(cache.prune({})).rejects.toMatchObject({
            safeErrorCode: "UNSAFE_CACHE_DIRECTORY",
            cause: error,
          });
        else await expect(cache.prune({})).resolves.toBeUndefined();
        expect(attempted).toBe(true);
        expect(await cache.readVerifiedArtifact(artifact)).toEqual(
          artifact.bytes,
        );
      } finally {
        await nodeFileSystem.rm(parent, { recursive: true, force: true });
      }
    },
  );

  test("maintenance leaves retained references available for concurrent publication", async () => {
    const { parent, cacheRoot } =
      await createTemporaryCacheRoot("uo-retained-");
    try {
      const options = {
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
        maximumPersistentQueryArtifactCacheByteSize: 1,
        leaseAcquisitionTimeoutMilliseconds: 0,
      };
      const writer = await createPersistentOntologyQueryArtifactCache(options);
      const { state, manifestArtifact, catalogArtifact } =
        await createInstalledStateFixture(writer);
      await writer.installLastKnownGoodChannelState({ state });
      const extra = await createArtifactFixture("unused index");
      await writer.installVerifiedArtifact(extra);
      for (const artifact of [manifestArtifact, catalogArtifact]) {
        await nodeFileSystem.utimes(
          getArtifactPath(cacheRoot, artifact.expectedSha256),
          1,
          1,
        );
      }
      let scans = 0;
      const reader = await createPersistentOntologyQueryArtifactCache({
        ...options,
        fileSystem: {
          ...nodeFileSystem,
          async readdir(path, ...args) {
            if (basename(path) === "development") {
              scans += 1;
              if (scans === 2)
                await writer.installLastKnownGoodChannelState({ state });
            }
            return nodeFileSystem.readdir(path, ...args);
          },
        },
      });
      scans = 0;
      await reader.prune({});
      expect(scans).toBeGreaterThanOrEqual(2);
      expect(await writer.readVerifiedArtifact(extra)).toBeNull();
      expect(
        await writer.readLastKnownGoodChannelState({
          ontologyQueryArtifactChannelName: "stable",
        }),
      ).toEqual(state);
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test.each(["channel", "population"])(
    "an expired %s lease with a reused PID cannot stall eviction",
    async (kind) => {
      const { parent, cacheRoot } = await createTemporaryCacheRoot("uo-pid-");
      try {
        const cache = await createPersistentOntologyQueryArtifactCache({
          ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
          ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
          maximumPersistentQueryArtifactCacheByteSize: 1,
        });
        const artifact = await createArtifactFixture("unused index");
        await cache.installVerifiedArtifact(artifact);
        const locks = join(getRepositoryRootPath(cacheRoot), "locks");
        const lease =
          kind === "channel"
            ? join(locks, "channels", "development.lease")
            : join(locks, "artifacts", `${artifact.expectedSha256}.lease`);
        await nodeFileSystem.mkdir(lease, { mode: 0o700 });
        const owner = join(lease, "owner.json");
        await nodeFileSystem.writeFile(
          owner,
          JSON.stringify({
            leaseOwnerKind: "universal_ontology_query_cache_lease_owner",
            leaseOwnerFormatVersion: 1,
            ownerProcessId: process.pid,
            ownerToken: "prior-process",
          }),
          { mode: 0o600 },
        );
        await nodeFileSystem.utimes(owner, 1, 1);
        await cache.prune({});
        expect(await cache.readVerifiedArtifact(artifact)).toBeNull();
      } finally {
        await nodeFileSystem.rm(parent, { recursive: true, force: true });
      }
    },
  );

  test("recovers a stopped sweep when a container reuses the owner's PID", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot("uo-restart-");
    try {
      const staleSources = [];
      const cache = await createPersistentOntologyQueryArtifactCache({
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
        maximumPersistentQueryArtifactCacheByteSize: 1,
        leaseAcquisitionTimeoutMilliseconds: 0,
        fileSystem: {
          ...nodeFileSystem,
          async rename(from, to) {
            if (to.includes(".stale-")) staleSources.push(from);
            return nodeFileSystem.rename(from, to);
          },
        },
      });
      const index = await createArtifactFixture("old index");
      await cache.installVerifiedArtifact(index);
      const lease = join(
        getRepositoryRootPath(cacheRoot),
        "locks",
        "artifacts",
        "eviction.lease",
      );
      const token = "previous-incarnation";
      const owner = join(lease, token, "owner.json");
      await nodeFileSystem.mkdir(lease, { mode: 0o700 });
      await nodeFileSystem.mkdir(join(lease, token), { mode: 0o700 });
      await nodeFileSystem.writeFile(
        owner,
        JSON.stringify({
          leaseOwnerKind: "universal_ontology_query_cache_lease_owner",
          leaseOwnerFormatVersion: 1,
          ownerProcessId: process.pid,
          ownerToken: token,
        }),
        { mode: 0o600 },
      );
      await nodeFileSystem.link(
        owner,
        join(lease, token, `${index.expectedSha256}.active`),
      );
      await nodeFileSystem.utimes(owner, 1, 1);
      await cache.withArtifactPopulationLease({
        expectedSha256: index.expectedSha256,
        operation: () => cache.readVerifiedArtifact(index),
      });
      await cache.prune({});
      // Only a token-specific source can guarantee that a delayed rename
      // cannot detach an intervening replacement at the shared path.
      expect(staleSources).toEqual([join(lease, token)]);
      expect(await cache.readVerifiedArtifact(index)).toBeNull();
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test("does not expose an ownerless sweep while its owner record is being written", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot("uo-setup-");
    try {
      const sweep = join(
        getRepositoryRootPath(cacheRoot),
        "locks",
        "artifacts",
        "eviction.lease",
      );
      let duringSetup;
      let claimsMode;
      const cache = await createPersistentOntologyQueryArtifactCache({
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
        maximumPersistentQueryArtifactCacheByteSize: 1,
        fileSystem: {
          ...nodeFileSystem,
          async open(path, ...args) {
            if (basename(path) === "owner.json" && args[0] === "wx") {
              duringSetup = await nodeFileSystem.readdir(dirname(sweep));
            }
            return nodeFileSystem.open(path, ...args);
          },
          async mkdir(path, options) {
            // A restrictive umask can clear all requested owner permissions.
            if (
              process.platform !== "win32" &&
              basename(dirname(path)).startsWith("preparing-")
            )
              return nodeFileSystem.mkdir(path, { ...options, mode: 0 });
            return nodeFileSystem.mkdir(path, options);
          },
          async link(from, to) {
            if (to.endsWith(".pending")) {
              claimsMode = getPosixPermissionBits(
                await nodeFileSystem.lstat(dirname(to)),
              );
            }
            return nodeFileSystem.link(from, to);
          },
        },
      });
      const index = await createArtifactFixture("unused index");
      await cache.installVerifiedArtifact(index);
      await cache.prune({});
      expect(duringSetup).toBeDefined();
      expect(duringSetup).not.toContain(basename(sweep));
      if (process.platform !== "win32") expect(claimsMode).toBe(0o700);
      expect(await cache.readVerifiedArtifact(index)).toBeNull();
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test("leaves an unrelated population usable during sweep owner turnover", async () => {
    const { parent, cacheRoot } =
      await createTemporaryCacheRoot("uo-turnover-");
    try {
      const sweep = join(
        getRepositoryRootPath(cacheRoot),
        "locks",
        "artifacts",
        "eviction.lease",
      );
      const owner = join(sweep, "old", "owner.json");
      let replaced = false;
      async function replaceLease() {
        await nodeFileSystem.rename(sweep, `${sweep}.release-old`);
        await nodeFileSystem.mkdir(sweep, { mode: 0o700 });
        await nodeFileSystem.mkdir(join(sweep, "new"), { mode: 0o700 });
        await nodeFileSystem.writeFile(join(sweep, "new", "owner.json"), "{}", {
          mode: 0o600,
        });
        replaced = true;
      }
      const cache = await createPersistentOntologyQueryArtifactCache({
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
        fileSystem: {
          ...nodeFileSystem,
          async open(path, ...args) {
            if (!replaced && path === owner) await replaceLease();
            return nodeFileSystem.open(path, ...args);
          },
          async readdir(path, ...args) {
            if (!replaced && path === sweep) await replaceLease();
            return nodeFileSystem.readdir(path, ...args);
          },
        },
      });
      await nodeFileSystem.mkdir(sweep, { mode: 0o700 });
      await nodeFileSystem.mkdir(join(sweep, "old"), { mode: 0o700 });
      await nodeFileSystem.writeFile(owner, "{}", { mode: 0o600 });
      const artifact = await createArtifactFixture("population result");
      await cache.withArtifactPopulationLease({
        expectedSha256: artifact.expectedSha256,
        operation: () => cache.installVerifiedArtifact(artifact),
      });
      expect(replaced).toBe(true);
      expect(await cache.readVerifiedArtifact(artifact)).toEqual(
        artifact.bytes,
      );
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test("a heartbeat racing stale detachment cannot republish the expired removal", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot("uo-renew-");
    try {
      const options = {
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
        maximumPersistentQueryArtifactCacheByteSize: 1,
      };
      let renewed = false;
      const peer = await createPersistentOntologyQueryArtifactCache({
        ...options,
        leaseAcquisitionTimeoutMilliseconds: 0,
        wallClockTime: () => new Date(Date.now() + 31000),
        fileSystem: {
          ...nodeFileSystem,
          async rename(from, to) {
            if (to.includes(".stale-")) {
              const time = new Date(Date.now() + 31000);
              await nodeFileSystem.utimes(join(from, "owner.json"), time, time);
              renewed = true;
            }
            return nodeFileSystem.rename(from, to);
          },
        },
      });
      const artifact = await createArtifactFixture("old index");
      await peer.installVerifiedArtifact(artifact);
      const canonical = getArtifactPath(cacheRoot, artifact.expectedSha256);
      const reader = await createPersistentOntologyQueryArtifactCache({
        ...options,
        fileSystem: {
          ...nodeFileSystem,
          async rename(from, to) {
            if (from === canonical)
              await peer.withArtifactPopulationLease({
                expectedSha256: artifact.expectedSha256,
                operation: () => peer.readVerifiedArtifact(artifact),
              });
            return nodeFileSystem.rename(from, to);
          },
        },
      });
      await expect(reader.prune({})).rejects.toMatchObject({
        safeErrorCode: "UNSAFE_CACHE_DIRECTORY",
      });
      expect(renewed).toBe(true);
      expect(await peer.readVerifiedArtifact(artifact)).toEqual(artifact.bytes);
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test("a delayed publisher cannot accept a generation while its catalog removal is active", async () => {
    const { parent, cacheRoot } =
      await createTemporaryCacheRoot("uo-late-publisher-");
    try {
      const options = {
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
        maximumPersistentQueryArtifactCacheByteSize: 1,
        leaseAcquisitionTimeoutMilliseconds: 0,
      };
      const cache = await createPersistentOntologyQueryArtifactCache(options);
      const { state, manifestArtifact, catalogArtifact } =
        await createInstalledStateFixture(cache);
      const catalog = getArtifactPath(
        cacheRoot,
        catalogArtifact.expectedSha256,
      );
      const entered = Promise.withResolvers();
      const resume = Promise.withResolvers();
      const sweep = await createPersistentOntologyQueryArtifactCache({
        ...options,
        fileSystem: {
          ...nodeFileSystem,
          async rename(from, to) {
            if (from === catalog) {
              entered.resolve();
              await resume.promise;
            }
            return nodeFileSystem.rename(from, to);
          },
        },
      });
      let removal;
      const writer = await createPersistentOntologyQueryArtifactCache({
        ...options,
        fileSystem: {
          ...nodeFileSystem,
          async link(from, to) {
            if (basename(to) === "state-0000000000000001.json") {
              await nodeFileSystem.utimes(
                join(
                  getRepositoryRootPath(cacheRoot),
                  "locks",
                  "channels",
                  "stable.lease",
                  "owner.json",
                ),
                1,
                1,
              );
              removal = sweep.prune({
                protectedArtifactSha256Values: [
                  manifestArtifact.expectedSha256,
                ],
              });
              await Promise.race([removal, entered.promise]);
            }
            return nodeFileSystem.link(from, to);
          },
        },
      });
      let result;
      try {
        [result] = await Promise.allSettled([
          writer.installLastKnownGoodChannelState({ state }),
        ]);
      } finally {
        resume.resolve();
        await removal;
      }
      expect(removal).toBeDefined();
      expect(result).toMatchObject({
        status: "rejected",
        reason: { safeErrorCode: "UNSAFE_CACHE_DIRECTORY" },
      });
      await cache.installVerifiedArtifact(catalogArtifact);
      expect(
        await cache.readLastKnownGoodChannelState({
          ontologyQueryArtifactChannelName: "stable",
        }),
      ).toBeNull();
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test("expired removal cannot resume against a catalog published after recovery", async () => {
    const { parent, cacheRoot } =
      await createTemporaryCacheRoot("uo-stale-delete-");
    try {
      let offset = 0;
      const options = {
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
        maximumPersistentQueryArtifactCacheByteSize: 1,
        wallClockTime: () => new Date(Date.now() + offset),
        leaseAcquisitionTimeoutMilliseconds: 0,
      };
      const writer = await createPersistentOntologyQueryArtifactCache(options);
      const { state, manifestArtifact, catalogArtifact } =
        await createInstalledStateFixture(writer);
      const catalog = getArtifactPath(
        cacheRoot,
        catalogArtifact.expectedSha256,
      );
      let promotion;
      const reader = await createPersistentOntologyQueryArtifactCache({
        ...options,
        fileSystem: {
          ...nodeFileSystem,
          async rename(path, to) {
            if (path === catalog) {
              offset = 31000;
              [promotion] = await Promise.allSettled([
                writer.installLastKnownGoodChannelState({ state }),
              ]);
            }
            return nodeFileSystem.rename(path, to);
          },
        },
      });
      await expect(
        reader.prune({
          protectedArtifactSha256Values: [manifestArtifact.expectedSha256],
        }),
      ).rejects.toMatchObject({ safeErrorCode: "UNSAFE_CACHE_DIRECTORY" });
      expect(promotion).toMatchObject({ status: "fulfilled" });
      // No repopulation or second publication may mask a late removal.
      expect(await writer.readVerifiedArtifact(catalogArtifact)).toEqual(
        catalogArtifact.bytes,
      );
      expect(
        await writer.readLastKnownGoodChannelState({
          ontologyQueryArtifactChannelName: "stable",
        }),
      ).toEqual(state);
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test("only the new sweep can spend the overage after detaching a paused owner", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot("uo-clock-");
    try {
      const options = {
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
        maximumPersistentQueryArtifactCacheByteSize: 8,
      };
      const peer = await createPersistentOntologyQueryArtifactCache({
        ...options,
        wallClockTime: () => new Date(Date.now() + 31000),
      });
      const first = await createArtifactFixture("1234567");
      const second = await createArtifactFixture("12345678");
      await peer.installVerifiedArtifact(first);
      await peer.installVerifiedArtifact(second);
      let paused = false;
      const reader = await createPersistentOntologyQueryArtifactCache({
        ...options,
        fileSystem: {
          ...nodeFileSystem,
          async link(from, to) {
            if (to.endsWith(".pending") && !paused) {
              paused = true;
              await peer.prune({
                protectedArtifactSha256Values: [first.expectedSha256],
              });
            }
            return nodeFileSystem.link(from, to);
          },
        },
      });
      await expect(
        reader.prune({
          protectedArtifactSha256Values: [second.expectedSha256],
        }),
      ).rejects.toMatchObject({ safeErrorCode: "UNSAFE_CACHE_DIRECTORY" });
      expect(paused).toBe(true);
      expect(await peer.readVerifiedArtifact(first)).toEqual(first.bytes);
      expect(await peer.readVerifiedArtifact(second)).toBeNull();
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test("a population owner vetoes a proposed removal before using a cache hit", async () => {
    const { parent, cacheRoot } =
      await createTemporaryCacheRoot("uo-race-hit-");
    try {
      const options = {
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
        maximumPersistentQueryArtifactCacheByteSize: 1,
      };
      const peer = await createPersistentOntologyQueryArtifactCache(options);
      const artifact = await createArtifactFixture("cached index");
      await peer.installVerifiedArtifact(artifact);
      let hit;
      const reader = await createPersistentOntologyQueryArtifactCache({
        ...options,
        fileSystem: {
          ...nodeFileSystem,
          async rename(from, to) {
            if (from.endsWith(".pending") && to.endsWith(".active")) {
              hit = await peer.withArtifactPopulationLease({
                expectedSha256: artifact.expectedSha256,
                async operation() {
                  await expect(
                    nodeFileSystem.lstat(from),
                  ).rejects.toMatchObject({ code: "ENOENT" });
                  return peer.readVerifiedArtifact(artifact);
                },
              });
            }
            return nodeFileSystem.rename(from, to);
          },
        },
      });
      await reader.prune({});
      expect(hit).toEqual(artifact.bytes);
      expect(await peer.readVerifiedArtifact(artifact)).toEqual(artifact.bytes);
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test("honors cancellation while deferring eviction to a busy channel writer", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot("uo-defer-");
    try {
      const options = {
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
        maximumPersistentQueryArtifactCacheByteSize: 1,
      };
      const controller = new AbortController();
      const reader = await createPersistentOntologyQueryArtifactCache({
        ...options,
        fileSystem: {
          ...nodeFileSystem,
          async lstat(path) {
            const stats = await nodeFileSystem.lstat(path);
            if (path.endsWith(join("stable.lease", "owner.json")))
              controller.abort();
            return stats;
          },
        },
      });
      let result;
      const writer = await createPersistentOntologyQueryArtifactCache({
        ...options,
        fileSystem: {
          ...nodeFileSystem,
          async link(from, to) {
            if (basename(to) === "state-0000000000000001.json") {
              [result] = await Promise.allSettled([
                reader.prune({ signal: controller.signal }),
              ]);
            }
            return nodeFileSystem.link(from, to);
          },
        },
      });
      const { state } = await createInstalledStateFixture(writer);
      await writer.installLastKnownGoodChannelState({ state });
      expect(controller.signal.aborted).toBe(true);
      expect(result).toEqual({
        status: "rejected",
        reason: controller.signal.reason,
      });
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test("a publisher can veto a proposed eviction without waiting for the sweep", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot("uo-veto-");
    try {
      const options = {
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
        maximumPersistentQueryArtifactCacheByteSize: 1,
        leaseAcquisitionTimeoutMilliseconds: 0,
      };
      const writer = await createPersistentOntologyQueryArtifactCache(options);
      const { state, manifestArtifact, catalogArtifact } =
        await createInstalledStateFixture(writer);
      let vetoed = false;
      const reader = await createPersistentOntologyQueryArtifactCache({
        ...options,
        fileSystem: {
          ...nodeFileSystem,
          async link(from, to) {
            await nodeFileSystem.link(from, to);
            if (basename(to) === `${catalogArtifact.expectedSha256}.pending`) {
              await writer.installLastKnownGoodChannelState({ state });
              await expect(nodeFileSystem.lstat(to)).rejects.toMatchObject({
                code: "ENOENT",
              });
              vetoed = true;
            }
          },
        },
      });
      await reader.prune({
        protectedArtifactSha256Values: [manifestArtifact.expectedSha256],
      });
      expect(vetoed).toBe(true);
      expect(
        await writer.readLastKnownGoodChannelState({
          ontologyQueryArtifactChannelName: "stable",
        }),
      ).toEqual(state);
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test("a publisher revalidates its own reference after an earlier eviction completes", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot("uo-publish-");
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    let sweep;
    try {
      const options = {
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
        maximumPersistentQueryArtifactCacheByteSize: 1,
      };
      const observed = Promise.withResolvers();
      const writer = await createPersistentOntologyQueryArtifactCache({
        ...options,
        fileSystem: {
          ...nodeFileSystem,
          async lstat(path, settings) {
            const stats = await nodeFileSystem.lstat(path, settings);
            if (path.endsWith(".active")) observed.resolve();
            return stats;
          },
        },
      });
      const { state, manifestArtifact, catalogArtifact } =
        await createInstalledStateFixture(writer);
      const catalog = getArtifactPath(
        cacheRoot,
        catalogArtifact.expectedSha256,
      );
      const reader = await createPersistentOntologyQueryArtifactCache({
        ...options,
        fileSystem: {
          ...nodeFileSystem,
          async rename(path, to) {
            if (path === catalog) {
              entered.resolve();
              await resume.promise;
            }
            return nodeFileSystem.rename(path, to);
          },
        },
      });
      sweep = reader.prune({
        protectedArtifactSha256Values: [manifestArtifact.expectedSha256],
      });
      await Promise.race([entered.promise, sweep]);
      const promotion = writer.installLastKnownGoodChannelState({ state });
      await Promise.race([observed.promise, promotion]);
      resume.resolve();
      await expect(promotion).rejects.toThrow("absent or corrupt");
      await sweep;
      await writer.installVerifiedArtifact(catalogArtifact);
      expect(
        await writer.readLastKnownGoodChannelState({
          ontologyQueryArtifactChannelName: "stable",
        }),
      ).toBeNull();
    } finally {
      resume.resolve();
      await sweep;
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test("a stalled index eviction does not hold up an unrelated channel publication", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot("uo-stall-");
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    let sweep;
    try {
      const options = {
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
        maximumPersistentQueryArtifactCacheByteSize: 1,
      };
      const writer = await createPersistentOntologyQueryArtifactCache({
        ...options,
        leaseAcquisitionTimeoutMilliseconds: 0,
      });
      const { state } = await createInstalledStateFixture(writer);
      await writer.installLastKnownGoodChannelState({ state });
      const extra = await createArtifactFixture("unused index");
      await writer.installVerifiedArtifact(extra);
      const path = getArtifactPath(cacheRoot, extra.expectedSha256);
      const reader = await createPersistentOntologyQueryArtifactCache({
        ...options,
        fileSystem: {
          ...nodeFileSystem,
          async rename(target, to) {
            if (path === target) {
              entered.resolve();
              await resume.promise;
            }
            return nodeFileSystem.rename(target, to);
          },
        },
      });
      sweep = reader.prune({});
      await Promise.race([entered.promise, sweep]);
      const channel = { ontologyQueryArtifactChannelName: "development" };
      await writer.installLastKnownGoodChannelState({
        state: { ...state, ...channel },
      });
      resume.resolve();
      await sweep;
      expect(await writer.readLastKnownGoodChannelState(channel)).toEqual({
        ...state,
        ...channel,
      });
      expect(await reader.readVerifiedArtifact(extra)).toBeNull();
    } finally {
      resume.resolve();
      await sweep;
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test("refreshes retired references before choosing the least recently used artifact", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot("uo-retire-");
    try {
      const options = {
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
      };
      const writer = await createPersistentOntologyQueryArtifactCache(options);
      const { state, manifestArtifact, catalogArtifact } =
        await createInstalledStateFixture(writer);
      const old = await createArtifactFixture("retiring catalog");
      const index = await createArtifactFixture("recently used index");
      await writer.installVerifiedArtifact(old);
      await writer.installLastKnownGoodChannelState({
        state: {
          ...state,
          ontologyQueryCatalogReference: {
            relativePath: `catalogs/${old.expectedSha256}.json`,
            sha256: old.expectedSha256,
            byteLength: old.expectedByteLength,
          },
        },
      });
      await writer.installLastKnownGoodChannelState({ state });
      await writer.installVerifiedArtifact(index);
      const development = join(
        getRepositoryRootPath(cacheRoot),
        "channels",
        "development",
      );
      let rotate = false;
      const reader = await createPersistentOntologyQueryArtifactCache({
        ...options,
        maximumPersistentQueryArtifactCacheByteSize:
          manifestArtifact.expectedByteLength +
          catalogArtifact.expectedByteLength +
          index.expectedByteLength,
        fileSystem: {
          ...nodeFileSystem,
          async readdir(path, ...args) {
            if (rotate && path === development) {
              rotate = false;
              await writer.installLastKnownGoodChannelState({ state });
              // Retention validates (and touches) every generation. Establish
              // the intended LRU order after that work, before the artifact scan.
              await nodeFileSystem.utimes(
                getArtifactPath(cacheRoot, old.expectedSha256),
                1,
                1,
              );
              await nodeFileSystem.utimes(
                getArtifactPath(cacheRoot, index.expectedSha256),
                2,
                2,
              );
            }
            return nodeFileSystem.readdir(path, ...args);
          },
        },
      });
      rotate = true;
      await reader.prune({});
      expect(rotate).toBe(false);
      expect(await writer.readVerifiedArtifact(old)).toBeNull();
      expect(await writer.readVerifiedArtifact(index)).toEqual(index.bytes);
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test("yields eviction to a channel writer until its generation is visible", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot("uo-busy-");
    try {
      const options = {
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
        maximumPersistentQueryArtifactCacheByteSize: 1,
      };
      const reader = await createPersistentOntologyQueryArtifactCache({
        ...options,
        leaseAcquisitionTimeoutMilliseconds: 0,
      });
      let attempted = false;
      const writer = await createPersistentOntologyQueryArtifactCache({
        ...options,
        fileSystem: {
          ...nodeFileSystem,
          async link(from, to) {
            if (basename(to) === "state-0000000000000001.json") {
              // The writer has verified the artifacts but has not linked the state yet.
              await reader.prune({});
              attempted = true;
            }
            return nodeFileSystem.link(from, to);
          },
        },
      });
      const { state } = await createInstalledStateFixture(writer, {
        ontologyQueryArtifactChannelName: "development",
      });
      const extra = await createArtifactFixture("unprotected");
      await writer.installVerifiedArtifact(extra);
      await writer.installLastKnownGoodChannelState({ state });
      expect(attempted).toBe(true);
      expect(await reader.readVerifiedArtifact(extra)).toEqual(extra.bytes);
      await reader.prune({});
      expect(await reader.readVerifiedArtifact(extra)).toBeNull();
      expect(
        await reader.readLastKnownGoodChannelState({
          ontologyQueryArtifactChannelName: "development",
        }),
      ).toEqual(state);
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test("continues inspecting surviving siblings on filesystems without entry types", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot("uo-entries-");
    try {
      const artifact = await createArtifactFixture("still present");
      const directory = dirname(
        getArtifactPath(cacheRoot, artifact.expectedSha256),
      );
      const cache = await createPersistentOntologyQueryArtifactCache({
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
        maximumPersistentQueryArtifactCacheByteSize: 1,
        fileSystem: {
          ...nodeFileSystem,
          async readdir(path, options) {
            const entries = await nodeFileSystem.readdir(path, options);
            if (path === directory && options?.withFileTypes) {
              // Node must stat each unknown type. One disappearing sibling rejects the entire result.
              throw Object.assign(
                new Error("entry disappeared during type lookup"),
                { code: "ENOENT" },
              );
            }
            return entries;
          },
        },
      });
      await cache.installVerifiedArtifact(artifact);
      await cache.prune({});
      expect(await cache.readVerifiedArtifact(artifact)).toBeNull();
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test("protects active artifacts and every retained state's manifest and catalog", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot(
      "uo-cache-eviction-protection-",
    );
    const manifestArtifact = await createArtifactFixture("manifest-protected");
    const catalogArtifact = await createArtifactFixture("catalog-protected");
    const activeArtifact = await createArtifactFixture("active-protected");
    const evictableArtifact = await createArtifactFixture("evict-me".repeat(8));
    const protectedByteLength =
      manifestArtifact.expectedByteLength +
      catalogArtifact.expectedByteLength +
      activeArtifact.expectedByteLength;

    try {
      const cache = await createPersistentOntologyQueryArtifactCache({
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
        maximumPersistentQueryArtifactCacheByteSize: protectedByteLength - 1,
      });

      for (const artifact of [
        manifestArtifact,
        catalogArtifact,
        activeArtifact,
        evictableArtifact,
      ]) {
        await cache.installVerifiedArtifact(artifact);
      }

      const state = createLastKnownGoodState({
        ontologyQueryChannelManifestReference: {
          sha256: manifestArtifact.expectedSha256,
          byteLength: manifestArtifact.expectedByteLength,
        },
        ontologyQueryCatalogReference: {
          relativePath: `catalogs/${catalogArtifact.expectedSha256}.json`,
          sha256: catalogArtifact.expectedSha256,
          byteLength: catalogArtifact.expectedByteLength,
        },
      });
      await cache.installLastKnownGoodChannelState({ state });

      await cache.prune({
        protectedArtifactSha256Values: [activeArtifact.expectedSha256],
      });

      for (const artifact of [
        manifestArtifact,
        catalogArtifact,
        activeArtifact,
      ]) {
        expect(Buffer.from(await cache.readVerifiedArtifact(artifact))).toEqual(
          artifact.bytes,
        );
      }

      expect(await cache.readVerifiedArtifact(evictableArtifact)).toBeNull();
      expect(
        await cache.readLastKnownGoodChannelState({
          ontologyQueryArtifactChannelName: "stable",
        }),
      ).toEqual(state);
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test.each(["move", "unlink"])(
    "continues eviction after a confirmed disappearance during %s",
    async (step) => {
      const { parent, cacheRoot } =
        await createTemporaryCacheRoot("uo-before-move-");
      try {
        const [old, middle, newest] = await Promise.all(
          ["a", "b", "c"].map((letter) =>
            createArtifactFixture(letter.repeat(10)),
          ),
        );
        const target = getArtifactPath(cacheRoot, old.expectedSha256);
        let gone = false;
        const cache = await createPersistentOntologyQueryArtifactCache({
          ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
          ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
          maximumPersistentQueryArtifactCacheByteSize: 10,
          fileSystem: {
            ...nodeFileSystem,
            async rename(from, to) {
              if (step === "move" && from === target) {
                await nodeFileSystem.unlink(target);
                gone = true;
              }
              return nodeFileSystem.rename(from, to);
            },
            async unlink(path) {
              if (step === "unlink" && basename(path) === basename(target)) {
                await nodeFileSystem.unlink(path);
                gone = true;
              }
              return nodeFileSystem.unlink(path);
            },
          },
        });
        for (const [i, artifact] of [old, middle, newest].entries()) {
          await cache.installVerifiedArtifact(artifact);
          await nodeFileSystem.utimes(
            getArtifactPath(cacheRoot, artifact.expectedSha256),
            i + 1,
            i + 1,
          );
        }
        await cache.prune({});
        expect(gone).toBe(true);
        expect(await cache.readVerifiedArtifact(middle)).toBeNull();
        expect(await cache.readVerifiedArtifact(newest)).toEqual(newest.bytes);
      } finally {
        await nodeFileSystem.rm(parent, { recursive: true, force: true });
      }
    },
  );

  test("stops eviction when a move completes but its acknowledgment is lost", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot("uo-ack-");
    try {
      const first = await createArtifactFixture("1".repeat(10));
      const second = await createArtifactFixture("2".repeat(10));
      const oldest = getArtifactPath(cacheRoot, first.expectedSha256);
      const events = [];
      const cache = await createPersistentOntologyQueryArtifactCache({
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
        maximumPersistentQueryArtifactCacheByteSize: 10,
        writeOperationalEvent: (event) => events.push(event),
        fileSystem: {
          ...nodeFileSystem,
          async rename(from, to) {
            await nodeFileSystem.rename(from, to);
            if (from === oldest)
              throw Object.assign(new Error("lost acknowledgment"), {
                code: "EIO",
              });
          },
        },
      });
      await cache.installVerifiedArtifact(first);
      await cache.installVerifiedArtifact(second);
      await nodeFileSystem.utimes(oldest, 1, 1);
      await cache.prune({});
      expect(await cache.readVerifiedArtifact(second)).toEqual(second.bytes);
      expect(events).toMatchObject([
        { cacheOutcome: "unknown", safeErrorCode: "CACHE_EVICTION_INCOMPLETE" },
      ]);
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test("stops eviction if a retired file cannot be deleted or restored", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot("uo-restore-");
    try {
      const first = await createArtifactFixture("1".repeat(10));
      const second = await createArtifactFixture("2".repeat(10));
      const path = getArtifactPath(cacheRoot, first.expectedSha256);
      const events = [];
      let failed = false;
      const cache = await createPersistentOntologyQueryArtifactCache({
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
        maximumPersistentQueryArtifactCacheByteSize: 10,
        writeOperationalEvent: (event) => events.push(event),
        fileSystem: {
          ...nodeFileSystem,
          async unlink(target) {
            if (!failed && basename(target) === basename(path)) {
              failed = true;
              throw Object.assign(new Error("unlink failed"), { code: "EIO" });
            }
            return nodeFileSystem.unlink(target);
          },
          async link(from, to) {
            if (failed && to === path)
              throw Object.assign(new Error("restore failed"), { code: "EIO" });
            return nodeFileSystem.link(from, to);
          },
        },
      });
      await cache.installVerifiedArtifact(first);
      await cache.installVerifiedArtifact(second);
      await nodeFileSystem.utimes(path, 1, 1);
      await cache.prune({});
      expect(failed).toBe(true);
      expect(await cache.readVerifiedArtifact(second)).toEqual(second.bytes);
      expect(events).toMatchObject([
        { cacheOutcome: "unknown", safeErrorCode: "CACHE_EVICTION_INCOMPLETE" },
      ]);
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });

  test("continues best-effort eviction after one exact unlink failure", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot(
      "uo-cache-eviction-failure-",
    );
    const retainedAfterFailure = await createArtifactFixture("1".repeat(10));
    const secondArtifact = await createArtifactFixture("2".repeat(10));
    const thirdArtifact = await createArtifactFixture("3".repeat(10));
    const operationalEvents = [];
    let simulatedFailureCount = 0;
    const fileSystem = {
      ...nodeFileSystem,
      async unlink(path) {
        if (
          path.endsWith(`${retainedAfterFailure.expectedSha256}.json`) &&
          simulatedFailureCount === 0
        ) {
          simulatedFailureCount += 1;
          const error = new Error("private cleanup failure");
          error.code = "EACCES";
          throw error;
        }

        return nodeFileSystem.unlink(path);
      },
    };

    try {
      const cache = await createPersistentOntologyQueryArtifactCache({
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
        maximumPersistentQueryArtifactCacheByteSize: 10,
        writeOperationalEvent: (event) => operationalEvents.push(event),
        fileSystem,
      });

      for (const artifact of [
        retainedAfterFailure,
        secondArtifact,
        thirdArtifact,
      ]) {
        await cache.installVerifiedArtifact(artifact);
      }

      for (const [index, artifact] of [
        retainedAfterFailure,
        secondArtifact,
        thirdArtifact,
      ].entries()) {
        const date = new Date(`2026-01-0${index + 1}T00:00:00.000Z`);
        await nodeFileSystem.utimes(
          getArtifactPath(cacheRoot, artifact.expectedSha256),
          date,
          date,
        );
      }

      await expect(
        cache.prune({ protectedArtifactSha256Values: [] }),
      ).resolves.toBeUndefined();

      expect(simulatedFailureCount).toBe(1);
      expect(
        Buffer.from(await cache.readVerifiedArtifact(retainedAfterFailure)),
      ).toEqual(retainedAfterFailure.bytes);
      expect(await cache.readVerifiedArtifact(secondArtifact)).toBeNull();
      expect(await cache.readVerifiedArtifact(thirdArtifact)).toBeNull();
      expect(operationalEvents).toContainEqual({
        eventName: "ontology_query_artifact_cache_eviction_failed",
        severity: "warning",
        outcome: "incomplete",
        safeErrorCode: "CACHE_EVICTION_INCOMPLETE",
        cacheOutcome: "retained",
        byteCount: 10,
      });
      expect(JSON.stringify(operationalEvents)).not.toContain(cacheRoot);
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  });
});

describe("persistent ontology query-artifact cache process concurrency", () => {
  test("allows two processes to populate one cold digest without corruption", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot(
      "uo-cache-process-population-",
    );
    const artifact = await createArtifactFixture(
      '{"crossProcessFixture":true}\n',
    );
    const workerArguments = [
      "populate",
      cacheRoot,
      BASE_URL_SHA_256,
      artifact.bytes.toString("base64"),
      String(artifact.expectedByteLength),
      artifact.expectedSha256,
    ];

    try {
      const firstWorker = spawnPersistentCacheWorker(workerArguments);
      const secondWorker = spawnPersistentCacheWorker(workerArguments);
      const workerResults = await Promise.all([
        collectPersistentCacheWorker(firstWorker),
        collectPersistentCacheWorker(secondWorker),
      ]);

      for (const result of workerResults) {
        expect(result).toMatchObject({ exitCode: 0, signal: null, stderr: "" });
      }

      expect(
        workerResults
          .map(({ stdout }) => JSON.parse(stdout).cacheOutcome)
          .sort(),
      ).toEqual(["hit", "populated"]);

      const cache = await createPersistentOntologyQueryArtifactCache({
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
      });
      expect(Buffer.from(await cache.readVerifiedArtifact(artifact))).toEqual(
        artifact.bytes,
      );
      expect(
        await nodeFileSystem.readdir(
          join(getRepositoryRootPath(cacheRoot), "locks", "artifacts"),
        ),
      ).toEqual([]);
    } finally {
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  }, 20_000);

  test("recovers an expired lease only after its child-process owner terminates", async () => {
    const { parent, cacheRoot } = await createTemporaryCacheRoot(
      "uo-cache-process-stale-lease-",
    );
    const artifact = await createArtifactFixture();
    const leaseStaleAfterMilliseconds = 100;
    const leaseOwner = spawnPersistentCacheWorker([
      "hold-lease",
      cacheRoot,
      BASE_URL_SHA_256,
      artifact.expectedSha256,
      String(leaseStaleAfterMilliseconds),
    ]);

    try {
      expect(
        JSON.parse(await waitForPersistentCacheWorkerLine(leaseOwner, 10_000)),
      ).toEqual({ workerStatus: "lease_acquired" });
      expect(leaseOwner.kill()).toBe(true);
      await waitForChildProcessClose(leaseOwner);
      await new Promise((resolve) =>
        setTimeout(resolve, leaseStaleAfterMilliseconds + 100),
      );

      const cache = await createPersistentOntologyQueryArtifactCache({
        ontologyQueryArtifactCacheDirectoryPath: cacheRoot,
        ontologyQueryArtifactBaseUrlSha256: BASE_URL_SHA_256,
        leaseAcquisitionTimeoutMilliseconds: 2_000,
        leaseStaleAfterMilliseconds,
        leaseHeartbeatIntervalMilliseconds: 25,
        leaseRetryDelayMilliseconds: 5,
      });
      await expect(
        cache.withArtifactPopulationLease({
          expectedSha256: artifact.expectedSha256,
          operation: () => "recovered",
        }),
      ).resolves.toBe("recovered");
      expect(
        await nodeFileSystem.readdir(
          join(getRepositoryRootPath(cacheRoot), "locks", "artifacts"),
        ),
      ).toEqual([]);
    } finally {
      leaseOwner.kill();
      await waitForChildProcessClose(leaseOwner).catch(() => {});
      await nodeFileSystem.rm(parent, { recursive: true, force: true });
    }
  }, 20_000);
});
