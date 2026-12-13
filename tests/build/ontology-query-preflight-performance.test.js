import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jest } from "@jest/globals";

const realpaths = [];
jest.unstable_mockModule("node:fs/promises", () => ({
  ...fs,
  realpath: async (path) => {
    realpaths.push(String(path));
    return fs.realpath(path);
  },
}));
const ownership =
  await import("../../scripts/ontologyQueryPublicationOwnership.js");
let afterCustody;
jest.unstable_mockModule(
  "../../scripts/ontologyQueryPublicationOwnership.js",
  () => ({
    ...ownership,
    async beginOntologyQueryPublication(options) {
      const lease = await ownership.beginOntologyQueryPublication(options);
      await afterCustody?.();
      return lease;
    },
  }),
);
const roots = await import("../../scripts/ontologyQueryArtifactRoots.js");
const { generateOntologyQueryIndexes } =
  await import("../../scripts/generateOntologyQueryIndexes.js");
let root;
beforeEach(async () => {
  root = await fs.mkdtemp(join(tmpdir(), "uo-preflight-pass-"));
  await fs.mkdir(join(root, "src"));
  await fs.mkdir(join(root, "dist"));
  realpaths.length = 0;
  afterCustody = undefined;
});
afterEach(async () => fs.rm(root, { recursive: true, force: true }));

test("one artifact preflight shares all repeated endpoint and ancestry realpaths", async () => {
  const outputDirectory = join(root, "query-artifacts/v1");
  await fs.mkdir(join(outputDirectory, "releases/core"), { recursive: true });
  const relativePaths = Array.from(
    { length: 30 },
    (_, index) => `releases/core/${index}.json`,
  );
  for (const relative of relativePaths)
    await fs.writeFile(join(outputDirectory, relative), "{}");
  await roots.assertLocalOntologyQueryArtifactPaths({
    repositoryRoot: root,
    outputDirectory,
    relativePaths,
  });
  expect(realpaths.length).toBe(new Set(realpaths).size);
  expect(realpaths.length).toBeLessThan(60);
});

test("a fresh write-boundary pass observes a newly redirected descendant", async () => {
  const outputDirectory = join(root, "query-artifacts/v1");
  const redirected = join(outputDirectory, "releases");
  await fs.mkdir(redirected, { recursive: true });
  const options = {
    repositoryRoot: root,
    outputDirectory,
    relativePaths: ["releases/catalog.json"],
  };
  await roots.assertLocalOntologyQueryArtifactPaths(options);
  await fs.rmdir(redirected);
  await fs.symlink(
    join(root, "dist"),
    redirected,
    process.platform === "win32" ? "junction" : "dir",
  );
  await expect(
    roots.assertLocalOntologyQueryArtifactPaths(options),
  ).rejects.toThrow(/public dist tree/iu);
});

test("redirected lexical source ancestry remains protected in a shared pass", async () => {
  const external = join(root, "external");
  await fs.mkdir(external);
  await fs.symlink(
    external,
    join(root, "src/redirect"),
    process.platform === "win32" ? "junction" : "dir",
  );
  await expect(
    roots.assertLocalOntologyQueryArtifactPaths({
      repositoryRoot: root,
      outputDirectory: join(root, "src/redirect"),
      relativePaths: ["catalog.json"],
    }),
  ).rejects.toThrow(/website source tree/iu);
});

test("the actual generator refreshes protected endpoints after acquiring custody and before any artifact write", async () => {
  const outputDirectory = join(root, "query-artifacts/v1");
  await fs.mkdir(join(root, "src/universal/test"), { recursive: true });
  await fs.writeFile(
    join(root, "src/universal/test/20260830"),
    await fs.readFile(
      new URL(
        "../fixtures/ontology-query/minimal-ontology-release",
        import.meta.url,
      ),
    ),
  );
  await fs.writeFile(join(root, "dist/sentinel"), "previous public bytes");
  afterCustody = async () => {
    await fs.mkdir(outputDirectory, { recursive: true });
    await fs.symlink(
      join(root, "dist"),
      join(outputDirectory, "releases"),
      process.platform === "win32" ? "junction" : "dir",
    );
  };
  await expect(
    generateOntologyQueryIndexes({
      repositoryRoot: root,
      sourceDirectory: join(root, "src"),
      outputDirectory,
      workerCount: 1,
    }),
  ).rejects.toThrow(/public dist tree/iu);
  expect(await fs.readdir(join(root, "dist"))).toEqual(["sentinel"]);
  expect(await fs.readFile(join(root, "dist/sentinel"), "utf8")).toBe(
    "previous public bytes",
  );
  expect(
    (
      await fs.readdir(join(root, ".sdlc/runtime/ontology-query-publications"))
    ).filter((name) => !name.endsWith(".json")),
  ).toEqual([]);
});
