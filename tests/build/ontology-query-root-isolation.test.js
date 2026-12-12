import {
  link,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { generateOntologyQueryIndexes } from "../../scripts/generateOntologyQueryIndexes.js";
import { readLocalOntologyMcpServerConfiguration } from "../../packages/universal-ontology-mcp-server/scripts/runLocalOntologyMcpServer.js";
import { createWebsiteConfig } from "../../scripts/build/createWebsiteConfig.js";
import { build, resolveConfig } from "vite";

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

test("Vite refuses its final relative outDir override before output preparation", async () => {
  const localRoot = join(root, "query-artifacts/v1");
  await mkdir(localRoot, { recursive: true });
  await writeFile(join(localRoot, "catalog.json"), "retained discovery");
  const config = await createWebsiteConfig({
    command: "build",
    mode: "production",
    repositoryDirectory: root,
  });
  await expect(
    resolveConfig(
      {
        ...config,
        configFile: false,
        build: {
          ...config.build,
          outDir: "../query-artifacts/v1",
          emptyOutDir: true,
        },
      },
      "build",
      "production",
    ),
  ).rejects.toThrow(/local query artifact tree/iu);
  await expect(
    build({
      ...config,
      configFile: false,
      logLevel: "silent",
      build: {
        ...config.build,
        outDir: "../query-artifacts/v1",
        emptyOutDir: true,
      },
    }),
  ).rejects.toThrow(/local query artifact tree/iu);
  expect(await readFile(join(localRoot, "catalog.json"), "utf8")).toBe(
    "retained discovery",
  );
});

test.each([
  "query-artifacts",
  "query-artifacts/v1",
  "query-artifacts/v1/public",
])(
  "website refuses an output overlapping local artifacts: %s",
  async (destination) => {
    await expect(
      createWebsiteConfig({
        command: "build",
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
