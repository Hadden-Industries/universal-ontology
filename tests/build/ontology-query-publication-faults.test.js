import * as nativeFileSystem from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { jest } from "@jest/globals";

let fault = "none";
let installationError;
let legacyInventoryClosed = false;
let nativeAlias;
const pendingReceipt = "full-ontology-build.json.pending";

/** Leave real bytes on disk before simulating a device failure at either Node write boundary. */
async function writePartialReceipt(handle) {
  await handle.writeFile('{"schemaVersion":');
  throw Object.assign(new Error("fixture partial receipt write"), {
    code: "ENOSPC",
  });
}

jest.unstable_mockModule("node:fs/promises", () => ({
  ...nativeFileSystem,
  async lstat(path, options) {
    const observed = await nativeFileSystem.lstat(path, options);
    if (!nativeAlias || !options?.bigint || path !== nativeAlias.alias)
      return observed;
    // Native bind aliases share directory identity despite distinct realpaths.
    const identity = await nativeFileSystem.lstat(nativeAlias.original, {
      bigint: true,
    });
    return Object.assign(
      Object.create(Object.getPrototypeOf(observed)),
      observed,
      { dev: identity.dev, ino: identity.ino },
    );
  },
  async opendir(path, options) {
    if (fault !== "legacy-entry-limit")
      return nativeFileSystem.opendir(path, options);
    return (async function* () {
      try {
        for (let index = 0; index < 50001; index += 1)
          yield {
            name: `entry-${index}`,
            isSymbolicLink: () => false,
            isDirectory: () => false,
            isFile: () => true,
          };
      } finally {
        legacyInventoryClosed = true;
      }
    })();
  },
  async link(source, destination) {
    if (fault.startsWith("install") && destination.endsWith(".json")) {
      if (fault === "install-and-change") {
        const directory = dirname(destination);
        const active = (await nativeFileSystem.readdir(directory)).find(
          (name) => name.endsWith(".active"),
        );
        await nativeFileSystem.writeFile(
          join(directory, active),
          '{"token":"foreign-observer"}\n',
        );
      }
      installationError = Object.assign(
        new Error("fixture record installation has no space"),
        { code: "ENOSPC" },
      );
      throw installationError;
    }
    return nativeFileSystem.link(source, destination);
  },
  async readFile(path, ...options) {
    if (fault === "install-and-inspection" && path.endsWith(".active"))
      throw Object.assign(new Error("fixture active-token inspection denied"), {
        code: "EACCES",
      });
    return nativeFileSystem.readFile(path, ...options);
  },
  async rm(path, options) {
    if (
      fault === "partial-receipt-and-cleanup" &&
      path.endsWith(pendingReceipt)
    )
      throw Object.assign(new Error("fixture pending cleanup denied"), {
        code: "EACCES",
      });
    return nativeFileSystem.rm(path, options);
  },
  async writeFile(path, bytes, options) {
    if (!fault.startsWith("partial-receipt") || !path.endsWith(pendingReceipt))
      return nativeFileSystem.writeFile(path, bytes, options);
    const handle = await nativeFileSystem.open(path, options.flag);
    try {
      await writePartialReceipt(handle);
    } finally {
      await handle.close();
    }
  },
  async open(path, ...options) {
    const handle = await nativeFileSystem.open(path, ...options);
    if (fault.startsWith("partial-receipt") && path.endsWith(pendingReceipt)) {
      return {
        writeFile: () => writePartialReceipt(handle),
        close: () => handle.close(),
      };
    }
    if (fault !== "partial-token" || !path.endsWith(".active")) return handle;
    return {
      get fd() {
        return handle.fd;
      },
      async writeFile() {
        await handle.writeFile('{"token":');
        throw Object.assign(new Error("fixture partial token write"), {
          code: "EIO",
        });
      },
      close: () => handle.close(),
    };
  },
}));

const { beginOntologyQueryPublication } =
  await import("../../scripts/ontologyQueryPublicationOwnership.js");
let root;
const controls = () => join(root, ".sdlc/runtime/ontology-query-publications");
const begin = () =>
  beginOntologyQueryPublication({
    producer: "local",
    repositoryRoot: root,
    outputDirectory: join(root, "data"),
  });
const activeFiles = async () =>
  (await nativeFileSystem.readdir(controls())).filter((name) =>
    name.endsWith(".active"),
  );
beforeEach(async () => {
  fault = "none";
  nativeAlias = undefined;
  root = await nativeFileSystem.mkdtemp(
    join(tmpdir(), "uo-publication-fault-"),
  );
});
afterEach(async () => {
  fault = "none";
  await nativeFileSystem.rm(root, { recursive: true, force: true });
});

test("a partial receipt write leaves no seal or owned pending file and permits a verified retry", async () => {
  const { createFullVersions } =
    await import("../../scripts/createFullVersions.js");
  const { verifyFullOntologyBuild } =
    await import("../../scripts/build/fullOntologyAssets.js");
  const options = {
    repositoryDirectory: root,
    outputDirectory: join(root, "dist"),
  };
  await nativeFileSystem.mkdir(join(root, "src"));
  const receipt = join(
    root,
    ".sdlc/runtime/policy-reports/full-ontology-build.json",
  );
  fault = "partial-receipt";
  await expect(createFullVersions(options)).rejects.toMatchObject({
    code: "ENOSPC",
    message: "fixture partial receipt write",
  });
  for (const path of [receipt, `${receipt}.pending`]) {
    await expect(nativeFileSystem.lstat(path)).rejects.toMatchObject({
      code: "ENOENT",
    });
  }
  fault = "none";
  const sealed = await createFullVersions(options);
  await expect(verifyFullOntologyBuild(options)).resolves.toEqual(sealed);
});

test("the standalone receipt error reports both the write and the failed cleanup", async () => {
  const { createFullVersions } =
    await import("../../scripts/createFullVersions.js");
  await nativeFileSystem.mkdir(join(root, "src"));
  fault = "partial-receipt-and-cleanup";
  await expect(
    createFullVersions({
      repositoryDirectory: root,
      outputDirectory: join(root, "dist"),
    }),
  ).rejects.toMatchObject({
    message: expect.stringMatching(
      /fixture partial receipt write.*fixture pending cleanup denied/u,
    ),
    cause: expect.objectContaining({ code: "ENOSPC" }),
    errors: [
      expect.objectContaining({ code: "ENOSPC" }),
      expect.objectContaining({ code: "EACCES" }),
    ],
  });
  expect(
    await nativeFileSystem.readFile(
      join(root, ".sdlc/runtime/policy-reports", pendingReceipt),
      "utf8",
    ),
  ).toBe('{"schemaVersion":');
});

test("failed record installation releases the verified owned token and permits retry", async () => {
  fault = "install";
  await expect(begin()).rejects.toMatchObject({ code: "ENOSPC" });
  expect(await activeFiles()).toEqual([]);
  fault = "none";
  await (await begin()).release();
  expect(await activeFiles()).toEqual([]);
});

test("ledger delegates bind-alias ancestry to native identity before a second writer", async () => {
  const original = join(root, "site");
  const alias = join(root, "bind-alias");
  await nativeFileSystem.mkdir(original);
  await nativeFileSystem.mkdir(alias);
  expect(await nativeFileSystem.realpath(original)).not.toBe(
    await nativeFileSystem.realpath(alias),
  );
  nativeAlias = {
    original: await nativeFileSystem.realpath(original),
    alias: await nativeFileSystem.realpath(alias),
  };
  const first = await beginOntologyQueryPublication({
    producer: "website",
    repositoryRoot: root,
    outputDirectory: original,
  });
  try {
    await expect(
      beginOntologyQueryPublication({
        producer: "local",
        repositoryRoot: root,
        outputDirectory: join(alias, "query/v1"),
      }),
    ).rejects.toThrow(/conflict/iu);
    await expect(
      beginOntologyQueryPublication({
        producer: "website",
        repositoryRoot: root,
        outputDirectory: alias,
      }),
    ).rejects.toThrow(/active writer/iu);
    expect(await activeFiles()).toHaveLength(1);
  } finally {
    await first.release();
  }
});

test("failed admission preserves the primary install error when token inspection also fails", async () => {
  fault = "install-and-inspection";
  let observed;
  try {
    await begin();
  } catch (error) {
    observed = error;
  }
  expect(observed.cause).toBe(installationError);
  expect(observed.message).toContain(installationError.message);
  expect(observed.errors[1]).toMatchObject({ code: "EACCES" });
  expect(await activeFiles()).toHaveLength(1);
});

test("incomplete token bytes remain protected and the write failure stays visible", async () => {
  fault = "partial-token";
  let observed;
  try {
    await begin();
  } catch (error) {
    observed = error;
  }
  expect(observed.message).toContain("fixture partial token write");
  const active = await activeFiles();
  expect(active).toHaveLength(1);
  expect(
    await nativeFileSystem.readFile(join(controls(), active[0]), "utf8"),
  ).toBe('{"token":');
});

test("failed admission retains a changed token instead of deleting foreign evidence", async () => {
  fault = "install-and-change";
  let observed;
  try {
    await begin();
  } catch (error) {
    observed = error;
  }
  expect(observed.cause).toBe(installationError);
  expect(observed.message).toMatch(/identity changed/iu);
  const active = await activeFiles();
  expect(active).toHaveLength(1);
  const bytes = await nativeFileSystem.readFile(
    join(controls(), active[0]),
    "utf8",
  );
  expect(bytes).toContain("foreign-observer");
  fault = "none";
  await expect(begin()).rejects.toMatchObject({ code: "EEXIST" });
  expect(
    await nativeFileSystem.readFile(join(controls(), active[0]), "utf8"),
  ).toBe(bytes);
});

test("bounded legacy inventory refuses excess work and closes the native iterator", async () => {
  fault = "legacy-entry-limit";
  legacyInventoryClosed = false;
  const outputDirectory = join(root, "preview");
  await nativeFileSystem.mkdir(outputDirectory);
  await expect(
    beginOntologyQueryPublication({
      producer: "website",
      repositoryRoot: root,
      outputDirectory,
    }),
  ).rejects.toThrow(/inventory exceeds bounded admission/iu);
  expect(legacyInventoryClosed).toBe(true);
  await expect(nativeFileSystem.lstat(controls())).rejects.toMatchObject({
    code: "ENOENT",
  });
});
