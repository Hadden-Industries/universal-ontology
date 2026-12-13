import {
  link,
  cp,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  realpath,
  lstat,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import { generateOntologyQueryIndexes } from "../../scripts/generateOntologyQueryIndexes.js";
import { readLocalOntologyMcpServerConfiguration } from "../../packages/universal-ontology-mcp-server/scripts/runLocalOntologyMcpServer.js";
import { buildWebsite } from "../../scripts/build/createWebsiteConfig.js";

async function nativeFileSymlinksAvailable() {
  const probe = await mkdtemp(join(tmpdir(), "uo-file-symlink-capability-"));
  try {
    await writeFile(
      join(probe, "target"),
      "native file-symlink capability probe",
    );
    try {
      await symlink(join(probe, "target"), join(probe, "link"), "file");
      return true;
    } catch (error) {
      if (
        process.platform !== "win32" ||
        !["EPERM", "EACCES"].includes(error.code)
      )
        throw error;
      console.warn(
        `Native file symlinks are unavailable on Windows (${error.code}); the native directory-alias fallback will be asserted instead.`,
      );
      return false;
    }
  } finally {
    await rm(probe, { recursive: true, force: true });
  }
}

const hasNativeFileSymlinks = await nativeFileSymlinksAvailable();

let root;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "uo-query-root-isolation-"));
  await mkdir(join(root, "src/universal/test"), { recursive: true });
  await writeFile(
    join(root, "src/universal/test/20260830"),
    await readFile(
      new URL(
        "../fixtures/ontology-query/minimal-ontology-release",
        import.meta.url,
      ),
    ),
  );
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

test("repository HTTP artifact mode uses a non-public local default", () => {
  expect(
    readLocalOntologyMcpServerConfiguration({
      projectRoot: root,
      environment: {},
    }).queryRoot,
  ).toBe(join(root, "query-artifacts", "v1"));
});

test.each(["dist", "dist/query/v1", "dist/other-local-output"])(
  "standalone refuses overlapping public destination %s before touching outputs or sources",
  async (destination) => {
    await mkdir(join(root, "dist"));
    const sentinel = Buffer.from("previous public catalog");
    await writeFile(join(root, "dist", "sentinel"), sentinel);
    await expect(
      generateOntologyQueryIndexes({
        repositoryRoot: root,
        sourceDirectory: join(root, "src"),
        workerCount: 1,
        outputDirectory: join(root, destination),
      }),
    ).rejects.toThrow(/public.*(?:output|tree)|(?:output|tree).*public/iu);
    expect(await readdir(join(root, "dist"))).toEqual(["sentinel"]);
    expect(await readFile(join(root, "dist", "sentinel"))).toEqual(sentinel);
  },
);

test("an existing directory alias cannot route local output inside public dist", async () => {
  await mkdir(join(root, "dist"));
  await symlink(
    join(root, "dist"),
    join(root, "public-alias"),
    process.platform === "win32" ? "junction" : "dir",
  );
  await expect(
    generateOntologyQueryIndexes({
      repositoryRoot: root,
      sourceDirectory: join(root, "src"),
      workerCount: 1,
      outputDirectory: join(root, "public-alias", "query", "v1"),
    }),
  ).rejects.toThrow(/public.*(?:output|tree)|(?:output|tree).*public/iu);
  expect(await readdir(join(root, "dist"))).toEqual([]);
});

test.each(["dist", "src"])(
  "a junction below the %s namespace cannot expose local publication",
  async (tree) => {
    const independent = join(root, "independent");
    await mkdir(independent);
    await writeFile(
      join(independent, "sentinel.txt"),
      "retained independent bytes",
    );
    await mkdir(join(root, tree), { recursive: true });
    await symlink(
      independent,
      join(root, tree, "mcp"),
      process.platform === "win32" ? "junction" : "dir",
    );
    expect(await realpath(join(root, tree, "mcp"))).toBe(
      await realpath(independent),
    );
    await expect(
      generateOntologyQueryIndexes({
        repositoryRoot: root,
        sourceDirectory: join(root, "src"),
        outputDirectory: join(root, tree, "mcp/v1"),
        workerCount: 1,
      }),
    ).rejects.toThrow(
      tree === "dist" ? /public dist tree/iu : /website source tree/iu,
    );
    expect(await readdir(independent)).toEqual(["sentinel.txt"]);
    expect(await readFile(join(independent, "sentinel.txt"), "utf8")).toBe(
      "retained independent bytes",
    );
    await expect(readdir(join(root, ".sdlc"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  },
);

test("native distinct Kelvin siblings remain independent publication roots", async () => {
  const source = join(root, "packages");
  const sibling = join(root, "pacKages");
  await cp(join(root, "src"), source, { recursive: true });
  await mkdir(sibling, { recursive: true });
  const left = await lstat(source, { bigint: true });
  const right = await lstat(sibling, { bigint: true });
  expect(left.ino).not.toBe(0n);
  expect(right.ino).not.toBe(0n);
  const publication = generateOntologyQueryIndexes({
    repositoryRoot: root,
    sourceDirectory: source,
    outputDirectory: join(sibling, "local"),
    workerCount: 1,
  });
  if (left.dev === right.dev && left.ino === right.ino)
    await expect(publication).rejects.toThrow(/website source tree/iu);
  else {
    await expect(publication).resolves.toHaveProperty("releases");
    expect(await readdir(source)).toEqual(["universal"]);
  }
});

test("native casing of a protected namespace stays protected across its child junction", async () => {
  const source = join(root, "packages");
  const independent = join(root, "independent");
  await cp(join(root, "src"), source, { recursive: true });
  await mkdir(independent);
  await symlink(
    independent,
    join(source, "mcp"),
    process.platform === "win32" ? "junction" : "dir",
  );
  let namespace = join(root, "PACKAGES");
  try {
    const [left, right] = await Promise.all([
      lstat(source, { bigint: true }),
      lstat(namespace, { bigint: true }),
    ]);
    if (left.dev !== right.dev || left.ino !== right.ino) namespace = source;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    namespace = source;
  }
  await expect(
    generateOntologyQueryIndexes({
      repositoryRoot: root,
      sourceDirectory: source,
      outputDirectory: join(namespace, "mcp/v1"),
      workerCount: 1,
    }),
  ).rejects.toThrow(/website source tree/iu);
  expect(await readdir(independent)).toEqual([]);
});

test("native path ancestry protects a redirected source prefix", async () => {
  const source = join(root, "packages");
  const inner = join(source, "inner");
  const independent = join(root, "independent");
  const alias = join(root, "links/copied-packages");
  await cp(join(root, "src"), source, { recursive: true });
  await mkdir(inner);
  await mkdir(independent);
  await mkdir(join(root, "links"));
  const aliasKind = process.platform === "win32" ? "junction" : "dir";
  await symlink(inner, alias, aliasKind);
  await symlink(independent, join(inner, "mcp"), aliasKind);
  await expect(
    generateOntologyQueryIndexes({
      repositoryRoot: root,
      sourceDirectory: source,
      outputDirectory: join(alias, "mcp/v1"),
      workerCount: 1,
    }),
  ).rejects.toThrow(/website source tree/iu);
  expect(await readdir(independent)).toEqual([]);
});

test.each([
  ["FuturePackages", "futurepackages"],
  ["Straẞe", "Straße"],
  ["Straẞe/Straße", "Straße/STRASSE"],
])(
  "unresolved folded prefixes retain an unverified disposition (%s, %s)",
  async (sourceName, outputName) => {
    await expect(
      generateOntologyQueryIndexes({
        repositoryRoot: root,
        sourceDirectory: join(root, sourceName),
        outputDirectory: join(root, outputName, "local"),
        workerCount: 1,
      }),
    ).rejects.toMatchObject({ code: "ONTOLOGY_PUBLICATION_PATH_UNCERTAIN" });
    await expect(readdir(join(root, ".sdlc"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  },
);

test.each(["query-artifacts/v1", "dist/query/v1"])(
  "reverse public alias refuses local publication to %s",
  async (destination) => {
    await mkdir(join(root, "dist"));
    await mkdir(join(root, "query-artifacts/v1"), { recursive: true });
    const sentinel = Buffer.from("retained local discovery");
    await writeFile(join(root, "query-artifacts/v1/catalog.json"), sentinel);
    await symlink(
      join(root, "query-artifacts"),
      join(root, "dist/query"),
      process.platform === "win32" ? "junction" : "dir",
    );
    await expect(
      generateOntologyQueryIndexes({
        repositoryRoot: root,
        sourceDirectory: join(root, "src"),
        outputDirectory: join(root, destination),
        workerCount: 1,
      }),
    ).rejects.toThrow(/public.*tree/iu);
    expect(
      await readFile(join(root, "query-artifacts/v1/catalog.json")),
    ).toEqual(sentinel);
    expect(await readdir(join(root, "query-artifacts/v1"))).toEqual([
      "catalog.json",
    ]);
  },
);

test.each(["src/query-artifacts/v1", "source-alias/query-artifacts/v1"])(
  "local publication refuses authored website input tree %s",
  async (destination) => {
    await symlink(
      join(root, "src"),
      join(root, "source-alias"),
      process.platform === "win32" ? "junction" : "dir",
    );
    await expect(
      generateOntologyQueryIndexes({
        repositoryRoot: root,
        sourceDirectory: join(root, "src"),
        outputDirectory: join(root, destination),
        workerCount: 1,
      }),
    ).rejects.toThrow(/website source tree/iu);
    await expect(
      readdir(join(root, "src/query-artifacts")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  },
);

test("the publication API refuses a relative raw outDir before preparation", async () => {
  const localRoot = join(root, "query-artifacts/v1");
  await mkdir(localRoot, { recursive: true });
  await writeFile(join(localRoot, "catalog.json"), "retained discovery");
  await expect(
    buildWebsite({
      repositoryDirectory: root,
      build: {
        outDir: "../query-artifacts/v1",
        emptyOutDir: true,
      },
    }),
  ).rejects.toThrow(/npm run build:verify/iu);
  expect(await readFile(join(localRoot, "catalog.json"), "utf8")).toBe(
    "retained discovery",
  );
  await expect(readdir(join(root, ".sdlc"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

test("the publication API rejects disjoint raw output overrides before preparation", async () => {
  await expect(
    buildWebsite({
      repositoryDirectory: root,
      build: { outDir: "../preview", emptyOutDir: true },
    }),
  ).rejects.toThrow(/npm run build:verify/iu);
  await expect(readdir(join(root, "preview"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  await expect(readdir(join(root, "dist"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

test.each([
  { engine: "rolldownOptions", kind: "dir", array: false },
  { engine: "rolldownOptions", kind: "dir", array: true },
  { engine: "rolldownOptions", kind: "file", array: true },
])(
  "the publication API rejects every raw $engine output $kind override (array: $array)",
  async ({ engine, kind, array }) => {
    const localRoot = join(root, "query-artifacts/v1");
    await mkdir(localRoot, { recursive: true });
    await writeFile(join(localRoot, "catalog.json"), "retained discovery");
    const overridden = {
      [kind]: kind === "file" ? join(localRoot, "catalog.json") : localRoot,
    };
    await expect(
      buildWebsite({
        repositoryDirectory: root,
        build: {
          emptyOutDir: true,
          [engine]: {
            output: array
              ? [{ entryFileNames: "[name].js" }, overridden]
              : overridden,
          },
        },
      }),
    ).rejects.toThrow(/npm run build:verify/iu);
    expect(await readFile(join(localRoot, "catalog.json"), "utf8")).toBe(
      "retained discovery",
    );
  },
);

test("dangling public directory aliases refuse first local publication", async () => {
  await mkdir(join(root, "dist"));
  await symlink(
    join(root, "query-artifacts"),
    join(root, "dist/query"),
    process.platform === "win32" ? "junction" : "dir",
  );
  await expect(
    generateOntologyQueryIndexes({
      repositoryRoot: root,
      sourceDirectory: join(root, "src"),
      outputDirectory: join(root, "query-artifacts/v1"),
      workerCount: 1,
    }),
  ).rejects.toThrow(/dangling|symbolic|alias/iu);
  await expect(readdir(join(root, "query-artifacts"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

test("available native discovery aliases cannot observe local catalog replacement", async () => {
  const localRoot = join(root, "query-artifacts/v1");
  await mkdir(localRoot, { recursive: true });
  await mkdir(join(root, "dist/query"), { recursive: true });
  await writeFile(join(localRoot, "catalog.json"), "retained local discovery");
  if (hasNativeFileSymlinks) {
    await mkdir(join(root, "dist/query/v1"));
    await symlink(
      join(localRoot, "catalog.json"),
      join(root, "dist/query/v1/catalog.json"),
      "file",
    );
  } else {
    await symlink(localRoot, join(root, "dist/query/v1"), "junction");
  }
  await expect(
    generateOntologyQueryIndexes({
      repositoryRoot: root,
      sourceDirectory: join(root, "src"),
      outputDirectory: localRoot,
      workerCount: 1,
    }),
  ).rejects.toThrow(/public.*tree/iu);
  expect(await readFile(join(localRoot, "catalog.json"), "utf8")).toBe(
    "retained local discovery",
  );
  expect(await readdir(localRoot)).toEqual(["catalog.json"]);
});

test.each([true, false])(
  "the actual custom source tree is protected (repository root supplied: %s)",
  async (supplyRoot) => {
    const sourceDirectory = join(root, "alternate-source");
    await cp(join(root, "src"), sourceDirectory, { recursive: true });
    await expect(
      generateOntologyQueryIndexes({
        ...(supplyRoot ? { repositoryRoot: root } : {}),
        sourceDirectory,
        outputDirectory: join(sourceDirectory, "query-artifacts/v1"),
        workerCount: 1,
      }),
    ).rejects.toThrow(/source tree/iu);
    await expect(
      readdir(join(sourceDirectory, "query-artifacts")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  },
);

test("per-artifact preflight protects aliases into the actual custom source tree", async () => {
  const sourceDirectory = join(root, "alternate-source");
  const outputDirectory = join(root, "custom-artifacts");
  await cp(join(root, "src"), sourceDirectory, { recursive: true });
  await mkdir(join(sourceDirectory, "publishable-artifacts"));
  await mkdir(outputDirectory);
  await symlink(
    join(sourceDirectory, "publishable-artifacts"),
    join(outputDirectory, "releases"),
    process.platform === "win32" ? "junction" : "dir",
  );
  await expect(
    generateOntologyQueryIndexes({
      sourceDirectory,
      outputDirectory,
      workerCount: 1,
    }),
  ).rejects.toThrow(/source tree/iu);
  expect(await readdir(join(sourceDirectory, "publishable-artifacts"))).toEqual(
    [],
  );
  expect(await readdir(outputDirectory)).toEqual(["releases"]);
});

test("website destination selection protects working snapshots as well as v1", async () => {
  const working = join(root, "query-artifacts/working");
  await mkdir(working, { recursive: true });
  await writeFile(join(working, "catalog.json"), "retained working discovery");
  await expect(
    buildWebsite({
      mode: "production",
      repositoryDirectory: root,
      outputDirectory: working,
    }),
  ).rejects.toThrow(/local query artifact tree/iu);
  expect(await readFile(join(working, "catalog.json"), "utf8")).toBe(
    "retained working discovery",
  );
});

test("disjoint custom source and artifact roots remain supported without a repository override", async () => {
  const sourceDirectory = join(root, "alternate-source");
  const outputDirectory = join(root, "custom-artifacts");
  await cp(join(root, "src"), sourceDirectory, { recursive: true });
  const catalog = await generateOntologyQueryIndexes({
    sourceDirectory,
    outputDirectory,
    workerCount: 1,
  });
  expect(catalog.releases).toHaveLength(1);
  expect(
    await readFile(join(outputDirectory, "catalog.json"), "utf8"),
  ).toContain("universal/test");
  expect(await readdir(sourceDirectory)).toEqual(["universal"]);
});

test("the publication API rejects environment-specific Rolldown destinations before writing", async () => {
  await expect(
    buildWebsite({
      repositoryDirectory: root,
      environments: {
        client: {
          build: {
            rolldownOptions: {
              output: { dir: join(root, "query-artifacts/working") },
            },
          },
        },
      },
    }),
  ).rejects.toThrow(/npm run build:verify/iu);
  await expect(readdir(join(root, "query-artifacts"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

test.each(["v1", "working"])(
  "website checks the physical %s local target independently of its parent",
  async (child) => {
    const preview = join(root, "preview");
    const target = join(preview, "query/v1");
    await mkdir(target, { recursive: true });
    await mkdir(join(root, "query-artifacts"));
    await writeFile(join(target, "catalog.json"), "retained local discovery");
    await symlink(
      target,
      join(root, "query-artifacts", child),
      process.platform === "win32" ? "junction" : "dir",
    );
    await expect(
      buildWebsite({
        mode: "production",
        repositoryDirectory: root,
        outputDirectory: preview,
      }),
    ).rejects.toThrow(/local query artifact tree/iu);
    expect(await readFile(join(target, "catalog.json"), "utf8")).toBe(
      "retained local discovery",
    );
  },
);

test.each(["src/local", "source-alias/local"])(
  "custom inputs retain default website source protection for %s",
  async (destination) => {
    const sourceDirectory = join(root, "alternate-source");
    await cp(join(root, "src"), sourceDirectory, { recursive: true });
    await symlink(
      join(root, "src"),
      join(root, "source-alias"),
      process.platform === "win32" ? "junction" : "dir",
    );
    await expect(
      generateOntologyQueryIndexes({
        repositoryRoot: root,
        sourceDirectory,
        outputDirectory: join(root, destination),
        workerCount: 1,
      }),
    ).rejects.toThrow(/website source tree/iu);
    await expect(readdir(join(root, "src/local"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  },
);

test("per-artifact checks protect default website sources while reading another tree", async () => {
  const sourceDirectory = join(root, "alternate-source");
  const outputDirectory = join(root, "custom-artifacts");
  const sourceTarget = join(root, "src/publishable-artifacts");
  await cp(join(root, "src"), sourceDirectory, { recursive: true });
  await mkdir(sourceTarget);
  await mkdir(outputDirectory);
  await symlink(
    sourceTarget,
    join(outputDirectory, "releases"),
    process.platform === "win32" ? "junction" : "dir",
  );
  await expect(
    generateOntologyQueryIndexes({
      repositoryRoot: root,
      sourceDirectory,
      outputDirectory,
      workerCount: 1,
    }),
  ).rejects.toThrow(/website source tree/iu);
  expect(await readdir(sourceTarget)).toEqual([]);
  expect(await readdir(outputDirectory)).toEqual(["releases"]);
});

async function buildSite(options = {}, failure = "") {
  // Root admission needs a real publication, with the same compact legacy
  // release fixture used by the native ownership cases rather than a full build.
  const sourcePath = join(root, "src/universal/test/20260830");
  try {
    const source = await readFile(sourcePath, "utf8");
    await writeFile(
      join(root, "src/universal/test/20260101"),
      source.replaceAll("20260830", "20260101"),
    );
    await rm(sourcePath);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  await writeFile(
    join(root, "src/ontology.html"),
    '<!doctype html><html lang="en"><head><title>Ontology</title></head><body><script type="module" src="./ontology.js"></script></body></html>',
  );
  await writeFile(
    join(root, "src/ontology.js"),
    'document.body.dataset.ready="yes";',
  );
  await mkdir(join(root, "templates"), { recursive: true });
  await writeFile(
    join(root, "templates/head-icons.html"),
    '<link rel="icon" href="/icon.svg">',
  );
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      fileURLToPath(
        new URL("./run-query-publication-build.js", import.meta.url),
      ),
      root,
      options.outputDirectory ?? join(root, "dist"),
      failure,
      JSON.stringify({ mode: "development", ...options }),
    ],
    { windowsHide: true },
  );
  return JSON.parse(
    stdout
      .split(/\r?\n/u)
      .find((line) => line.startsWith("__UO_FIXTURE__"))
      .slice("__UO_FIXTURE__".length),
  );
}

test("source inventory callback failure preserves prior publication and receipt before writer entry", async () => {
  await buildSite();
  const receipt = join(
    root,
    ".sdlc/runtime/policy-reports/full-ontology-build.json",
  );
  const before = await readFile(receipt);
  const identity = await lstat(receipt, { bigint: true });
  const catalog = await readFile(join(root, "dist/query/v1/catalog.json"));
  await expect(buildSite({}, "inventory-callback")).rejects.toThrow(
    /fixture inventory callback failure/u,
  );
  expect(await readFile(receipt)).toEqual(before);
  expect((await lstat(receipt, { bigint: true })).mtimeNs).toBe(
    identity.mtimeNs,
  );
  expect(await readFile(join(root, "dist/query/v1/catalog.json"))).toEqual(
    catalog,
  );
  expect(
    (
      await readdir(join(root, ".sdlc/runtime/ontology-query-publications"))
    ).filter((name) => !name.endsWith(".json")),
  ).toEqual([]);
});

test("maintained publication source-root identity follows native casing", async () => {
  const { inventory: captured } = await buildSite({
    repositoryDirectory: root,
    sourceDirectory: join(root, process.platform === "win32" ? "SRC" : "src"),
  });
  expect(
    relative(
      await realpath(join(root, "src")),
      captured.ontologySources[0].sourcePath,
    ),
  ).toBe(join("universal", "test", "20260101"));
  expect(
    await readFile(join(root, "dist/query/v1/catalog.json"), "utf8"),
  ).toContain("universal/test");
});

test.each([false, true])(
  "publication source aliases build with preserveSymlinks=%s",
  async (preserveSymlinks) => {
    const alias = join(root, "source-alias");
    await symlink(
      join(root, "src"),
      alias,
      process.platform === "win32" ? "junction" : "dir",
    );
    await buildSite({
      repositoryDirectory: root,
      sourceDirectory: alias,
      preserveSymlinks,
    });
    expect(await readFile(join(root, "dist/ontology.js"), "utf8")).toContain(
      "dataset.ready",
    );
    expect(
      await readFile(join(root, "dist/query/v1/catalog.json"), "utf8"),
    ).toContain("universal/test");
  },
);

test("raw preserved root overrides cannot select a different source tree", async () => {
  const alias = join(root, "source-alias");
  await cp(join(root, "src"), join(root, "other-sources"), { recursive: true });
  await symlink(
    join(root, "other-sources"),
    alias,
    process.platform === "win32" ? "junction" : "dir",
  );
  await expect(
    buildWebsite({
      repositoryDirectory: root,
      root: alias,
      resolve: { preserveSymlinks: true },
    }),
  ).rejects.toThrow(/npm run build:verify/iu);
});

test("Kelvin output spelling follows the native filesystem identity", async () => {
  const outputDirectory = join(root, "release-work");
  const differentDirectory = join(root, "release-wor\u212a");
  await mkdir(outputDirectory);
  const selected = await lstat(outputDirectory, { bigint: true });
  let observed;
  try {
    observed = await lstat(differentDirectory, { bigint: true });
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (observed && (!selected.ino || !observed.ino))
    throw new Error(
      "Native directory identity is required for the Kelvin regression.",
    );
  const sameTarget =
    observed && selected.dev === observed.dev && selected.ino === observed.ino;
  await buildSite({ outputDirectory: differentDirectory });
  expect(
    await readFile(join(differentDirectory, "query/v1/catalog.json"), "utf8"),
  ).toContain("universal/test");
  if (sameTarget)
    expect(await realpath(outputDirectory)).toBe(
      await realpath(differentDirectory),
    );
  else expect(await readdir(outputDirectory)).toEqual([]);
});

test("unresolved raw output overrides are rejected before either spelling is created", async () => {
  const outputDirectory = join(root, "future-release");
  const differentDirectory = join(root, "FUTURE-RELEASE");
  await expect(
    buildWebsite({
      repositoryDirectory: root,
      outputDirectory,
      build: { outDir: differentDirectory },
    }),
  ).rejects.toThrow(/npm run build:verify/iu);
  await expect(readdir(outputDirectory)).rejects.toMatchObject({
    code: "ENOENT",
  });
  await expect(readdir(differentDirectory)).rejects.toMatchObject({
    code: "ENOENT",
  });
});

test.each([
  "query-artifacts",
  "query-artifacts/v1",
  "query-artifacts/v1/public",
])(
  "website refuses an output overlapping local artifacts: %s",
  async (destination) => {
    await expect(
      buildWebsite({
        mode: "production",
        repositoryDirectory: root,
        sourceDirectory: join(root, "src"),
        outputDirectory: join(root, destination),
      }),
    ).rejects.toThrow(/local.*(?:output|tree)|(?:output|tree).*local/iu);
    await expect(readdir(join(root, "query-artifacts"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  },
);

test("descendant aliases are refused before any local artifact is written", async () => {
  const local = join(root, "query-artifacts/v1");
  await mkdir(join(root, "dist"));
  await mkdir(local, { recursive: true });
  await symlink(
    join(root, "dist"),
    join(local, "releases"),
    process.platform === "win32" ? "junction" : "dir",
  );
  await expect(
    generateOntologyQueryIndexes({
      repositoryRoot: root,
      sourceDirectory: join(root, "src"),
      outputDirectory: local,
      workerCount: 1,
    }),
  ).rejects.toThrow(/public dist tree/u);
  expect(await readdir(local)).toEqual(["releases"]);
  expect(await readdir(join(root, "dist"))).toEqual([]);
});

test("atomic local publication does not mutate a hard-linked public discovery file", async () => {
  const local = join(root, "query-artifacts/v1");
  const publicRoot = join(root, "dist/query/v1");
  await mkdir(local, { recursive: true });
  await mkdir(publicRoot, { recursive: true });
  const previous = Buffer.from('{"previousPublicCatalog":true}\n');
  await writeFile(join(publicRoot, "catalog.json"), previous);
  await link(join(publicRoot, "catalog.json"), join(local, "catalog.json"));
  await generateOntologyQueryIndexes({
    repositoryRoot: root,
    sourceDirectory: join(root, "src"),
    outputDirectory: local,
    workerCount: 1,
  });
  expect(await readFile(join(publicRoot, "catalog.json"))).toEqual(previous);
  expect(
    JSON.parse(await readFile(join(local, "catalog.json"), "utf8")).releases,
  ).toHaveLength(1);
});

test("a source changed after capture preserves the preceding local discovery", async () => {
  const outputDirectory = join(root, "query-artifacts/v1");
  const options = {
    repositoryRoot: root,
    sourceDirectory: join(root, "src"),
    outputDirectory,
    workerCount: 1,
  };
  await generateOntologyQueryIndexes(options);
  const before = await readFile(join(outputDirectory, "catalog.json"));
  const sourcePath = join(root, "src/universal/test/20260830");
  const original = await readFile(sourcePath);
  await expect(
    generateOntologyQueryIndexes({
      ...options,
      ownershipInventory: {
        sha256: "b".repeat(64),
        modules: [],
        async assertUnchanged() {
          await writeFile(
            sourcePath,
            Buffer.concat([
              original,
              Buffer.from("\n<!-- changed after capture -->\n"),
            ]),
          );
        },
      },
    }),
  ).rejects.toThrow(/source changed during generation/iu);
  expect(await readFile(join(outputDirectory, "catalog.json"))).toEqual(before);
});

test("absent import authority remains distinct from an authored absence of imports", async () => {
  const options = {
    repositoryRoot: root,
    sourceDirectory: join(root, "src"),
    outputDirectory: join(root, "query-artifacts/v1"),
    workerCount: 1,
  };
  const withoutImports = await generateOntologyQueryIndexes(options);
  expect(withoutImports.releases[0].declaredImports).toEqual([]);
  expect(withoutImports.releases[0].importCoverage.catalogSha256).toBeNull();
  const path = join(root, "src/universal/test/20260830");
  const xml = await readFile(path, "utf8");
  await writeFile(
    path,
    xml.replace(
      "<owl:versionIRI",
      '<owl:imports rdf:resource="https://example.com/missing-import"/><owl:versionIRI',
    ),
  );
  const unresolved = await generateOntologyQueryIndexes(options);
  expect(unresolved.releases[0].declaredImports).toEqual([
    "https://example.com/missing-import",
  ]);
  expect(unresolved.releases[0].importCoverage).toEqual({
    catalogSha256: null,
    resolved: [],
    unresolved: [
      {
        importIri: "https://example.com/missing-import",
        reason: "not_catalogued",
      },
    ],
  });
});
