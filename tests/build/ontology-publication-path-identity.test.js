import * as nativeFileSystem from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jest } from "@jest/globals";

const { mkdir, mkdtemp, rm, symlink, writeFile } = nativeFileSystem;
const identities = new Map();
jest.unstable_mockModule("node:fs/promises", () => ({
  ...nativeFileSystem,
  async lstat(path, options) {
    const observed = await nativeFileSystem.lstat(path, options);
    const identity = identities.get(String(path));
    if (identity) {
      observed.dev = options?.bigint ? identity.dev : Number(identity.dev);
      observed.ino = options?.bigint ? identity.ino : Number(identity.ino);
    }
    return observed;
  },
}));
const {
  inspectOntologyPublicationPath,
  sameOntologyPublicationPath,
  ontologyPublicationPathContains,
  ontologyPublicationPathsOverlap,
} = await import("../../scripts/ontologyPublicationPathIdentity.js");
const { assertLocalOntologyQueryDestination } =
  await import("../../scripts/ontologyQueryArtifactRoots.js");
afterEach(() => identities.clear());

test("native identities prove containment across bind-style aliases with distinct real paths", async () => {
  const root = await mkdtemp(join(tmpdir(), "uo-native-ancestry-"));
  try {
    const source = join(root, "checkout/src");
    const alias = join(root, "bind-alias/src");
    await mkdir(source, { recursive: true });
    await mkdir(alias, { recursive: true });
    const physicalSource = await nativeFileSystem.realpath(source);
    const physicalAlias = await nativeFileSystem.realpath(alias);
    expect(physicalSource).not.toBe(physicalAlias);
    const identity = await nativeFileSystem.lstat(source, { bigint: true });
    // Model a native bind alias: realpath names differ; device/inode agree.
    // Filesystem lookup and the helper's ancestor walk remain real.
    identities.set(physicalAlias, { dev: identity.dev, ino: identity.ino });
    await expect(
      assertLocalOntologyQueryDestination({
        repositoryRoot: join(root, "checkout"),
        sourceDirectory: source,
        outputDirectory: join(alias, "future-output"),
      }),
    ).rejects.toThrow(/website source tree/iu);
    expect(
      await ontologyPublicationPathContains(
        source,
        join(alias, "future-output"),
      ),
    ).toBe(true);
    expect(
      await ontologyPublicationPathsOverlap(
        source,
        join(alias, "future-output"),
      ),
    ).toBe(true);
    expect(
      await ontologyPublicationPathContains(
        join(source, "future-output"),
        alias,
      ),
    ).toBe(false);
    expect(
      await ontologyPublicationPathsOverlap(
        join(source, "future-output"),
        join(alias, "future-output/nested"),
      ),
    ).toBe(true);
    expect(
      await ontologyPublicationPathsOverlap(
        join(source, "first-output"),
        join(alias, "other-output"),
      ),
    ).toBe(false);
    identities.set(physicalSource, { dev: 0n, ino: identity.ino });
    identities.set(physicalAlias, { dev: 0n, ino: identity.ino });
    expect(
      await ontologyPublicationPathContains(
        source,
        join(alias, "future-output"),
      ),
    ).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("unresolved folded names cannot prove filesystem identity or separation", async () => {
  const root = await mkdtemp(join(tmpdir(), "uo-future-ancestry-"));
  try {
    await expect(
      ontologyPublicationPathsOverlap(
        join(root, "New"),
        join(root, "new/child"),
      ),
    ).rejects.toMatchObject({ code: "ONTOLOGY_PUBLICATION_PATH_UNCERTAIN" });
    await expect(
      ontologyPublicationPathContains(
        join(root, "New"),
        join(root, "new/child"),
      ),
    ).rejects.toMatchObject({ code: "ONTOLOGY_PUBLICATION_PATH_UNCERTAIN" });
    expect(
      await ontologyPublicationPathContains(
        join(root, "New"),
        join(root, "New/child"),
      ),
    ).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("unavailable native identity cannot prove separation between different roots", async () => {
  const root = await mkdtemp(join(tmpdir(), "uo-unverified-ancestry-"));
  try {
    const first = join(root, "first");
    const second = join(root, "second");
    await mkdir(first);
    await mkdir(second);
    const status = await nativeFileSystem.lstat(first, { bigint: true });
    identities.set(await nativeFileSystem.realpath(first), {
      dev: status.dev,
      ino: 0n,
    });
    await expect(
      ontologyPublicationPathsOverlap(first, second),
    ).rejects.toMatchObject({ code: "ONTOLOGY_PUBLICATION_PATH_UNCERTAIN" });
    expect(
      await ontologyPublicationPathContains(first, join(first, "child")),
    ).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("distinct file hard links remain separate atomic replacement entries", async () => {
  const root = await mkdtemp(join(tmpdir(), "uo-file-entry-ancestry-"));
  try {
    const first = join(root, "first.json");
    const second = join(root, "second.json");
    await writeFile(first, "retained discovery");
    await nativeFileSystem.link(first, second);
    expect(await ontologyPublicationPathsOverlap(first, second)).toBe(false);
    expect(await ontologyPublicationPathContains(root, second)).toBe(true);
    expect(await ontologyPublicationPathsOverlap(first, first)).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("matches native aliases and preserves the exact unresolved suffix", async () => {
  const root = await mkdtemp(join(tmpdir(), "uo-path-identity-"));
  try {
    const source = join(root, "preview");
    const alias = join(root, "alias");
    await mkdir(source);
    await symlink(
      source,
      alias,
      process.platform === "win32" ? "junction" : "dir",
    );
    const direct = await inspectOntologyPublicationPath(source);
    expect(direct.kind).toBe("directory");
    expect(
      sameOntologyPublicationPath(
        direct,
        await inspectOntologyPublicationPath(alias),
      ),
    ).toBe(true);

    const unresolved = await inspectOntologyPublicationPath(
      join(source, "release-work", "output"),
    );
    expect(unresolved.kind).toBe("missing");
    expect(unresolved.unresolvedComponents).toEqual(["release-work", "output"]);
    expect(
      sameOntologyPublicationPath(
        unresolved,
        await inspectOntologyPublicationPath(
          join(alias, "release-work", "output"),
        ),
      ),
    ).toBe(true);
    expect(
      sameOntologyPublicationPath(
        unresolved,
        await inspectOntologyPublicationPath(
          join(alias, "release-worK", "output"),
        ),
      ),
    ).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("use exact canonical spelling when native identity is unavailable", () => {
  const inspected = {
    existingCanonicalPath: "C:/checkout/Release",
    ancestorIdentity: null,
    unresolvedComponents: [],
    kind: "directory",
  };
  expect(sameOntologyPublicationPath(inspected, { ...inspected })).toBe(true);
  expect(
    sameOntologyPublicationPath(inspected, {
      ...inspected,
      existingCanonicalPath: "C:/checkout/release",
    }),
  ).toBe(false);
});

test("refuses a dangling ancestor and classifies an existing non-directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "uo-path-kind-"));
  try {
    const alias = join(root, "dangling");
    await symlink(
      join(root, "absent"),
      alias,
      process.platform === "win32" ? "junction" : "dir",
    );
    await expect(
      inspectOntologyPublicationPath(join(alias, "publication")),
    ).rejects.toThrow(/dangling path alias/u);
    const file = join(root, "file");
    await writeFile(file, "");
    expect((await inspectOntologyPublicationPath(file)).kind).toBe("file");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
