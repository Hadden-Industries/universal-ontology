import {
  mkdir,
  mkdtemp,
  lstat,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { beginOntologyQueryPublication } from "../../scripts/ontologyQueryPublicationOwnership.js";
import { createOntologyQueryArtifacts } from "../../scripts/build/createOntologyQueryArtifacts.js";

let root;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "uo-legacy-sibling-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function site() {
  const lease = await beginOntologyQueryPublication({
    producer: "website",
    repositoryRoot: root,
    outputDirectory: join(root, "tests/query"),
  });
  await lease.release();
}
async function catalogAt(path) {
  const sourcePath = join(root, "source.owl");
  await writeFile(
    sourcePath,
    '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:owl="http://www.w3.org/2002/07/owl#"><owl:Ontology rdf:about="https://example.com/fixture"/></rdf:RDF>',
  );
  const artifacts = await createOntologyQueryArtifacts({
    ontologySources: [{ sourcePath, outputPath: "universal/core/20260101" }],
    workerCount: 1,
  });
  await mkdir(dirname(path), { recursive: true });
  for (const [relative, content] of artifacts.artifactContentsByRelativePath) {
    if (relative === "catalog.json") continue;
    const product = join(dirname(path), relative);
    await mkdir(dirname(product), { recursive: true });
    await writeFile(product, content);
  }
  await writeFile(path, artifacts.catalogContent);
  return artifacts.catalogContent;
}
const local = () =>
  beginOntologyQueryPublication({
    producer: "local",
    repositoryRoot: root,
    outputDirectory: join(root, "tests/query-artifacts/v1"),
  });

test("an absent guessed route cannot widen a recorded nested website into its disjoint sibling", async () => {
  await site();
  await (await local()).release();
  const controls = join(root, ".sdlc/runtime/ontology-query-publications");
  expect(
    (await readdir(controls)).filter((name) => name.endsWith(".active")),
  ).toEqual([]);
  expect(
    (await readdir(controls)).filter((name) => name.endsWith(".json")),
  ).toHaveLength(2);
});

test("an existing catalog covered by a known disjoint website does not enlarge that website", async () => {
  await site();
  const path = join(root, "tests/query/v1/catalog.json");
  const bytes = await catalogAt(path);
  await (await local()).release();
  expect(await readFile(path)).toEqual(bytes);
});

test("an actual unowned legacy route still protects the wider publication tree", async () => {
  const path = join(root, "tests/query/v1/catalog.json");
  const bytes = await catalogAt(path);
  await expect(local()).rejects.toThrow(/website|unverified|conflict/iu);
  expect(await readFile(path)).toEqual(bytes);
});

test("an impossible guessed route below an ordinary file is not legacy website evidence", async () => {
  await mkdir(join(root, "tests"));
  await writeFile(join(root, "tests/query"), "unrelated ordinary file");
  await (await local()).release();
  expect(await readFile(join(root, "tests/query"), "utf8")).toBe(
    "unrelated ordinary file",
  );
});

const website = (outputDirectory = join(root, "preview")) =>
  beginOntologyQueryPublication({
    producer: "website",
    repositoryRoot: root,
    outputDirectory,
  });

test("native discovery filename lookup protects case aliases without assuming filesystem case behavior", async () => {
  const path = join(root, "preview/custom/Catalog.json");
  const bytes = await catalogAt(path);
  const nativeAlias = await lstat(join(dirname(path), "catalog.json")).then(
    () => true,
    (error) => {
      if (error.code !== "ENOENT") throw error;
      return false;
    },
  );
  if (nativeAlias) await expect(website()).rejects.toThrow(/catalog|legacy/iu);
  else await (await website()).release();
  expect(await readFile(path)).toEqual(bytes);
});

test.each([
  ['{"queryArtifactKind":', "query/v1"],
  ['{"releases":', "query/v1"],
  [JSON.stringify({ queryArtifactFormatVersion: 2, releases: [] }), "custom"],
])(
  "incomplete discovery %s retains corroborating immutable products",
  async (content, relative) => {
    const catalogRoot = join(root, "preview", relative);
    const bytes = await catalogAt(join(catalogRoot, "catalog.json"));
    const { createHash } = await import("node:crypto");
    const hash = createHash("sha256").update(bytes).digest("hex");
    await mkdir(join(catalogRoot, "catalogs"), { recursive: true });
    await writeFile(join(catalogRoot, "catalogs", `${hash}.json`), bytes);
    await writeFile(join(catalogRoot, "catalog.json"), content);
    await expect(website()).rejects.toThrow(/legacy|unverified/iu);
    expect(await readFile(join(catalogRoot, "catalog.json"), "utf8")).toBe(
      content,
    );
    expect(
      await readFile(join(catalogRoot, "catalogs", `${hash}.json`)),
    ).toEqual(bytes);
  },
);

test("unrelated catalog metadata remains usable beside immutable-looking files", async () => {
  const catalogRoot = join(root, "preview/custom");
  await mkdir(join(catalogRoot, "catalogs"), { recursive: true });
  await writeFile(
    join(catalogRoot, "catalogs", `${"a".repeat(64)}.json`),
    "{}",
  );
  await writeFile(
    join(catalogRoot, "catalog.json"),
    '{"application":"unrelated"}',
  );
  await (await website()).release();
  expect(await readFile(join(catalogRoot, "catalog.json"), "utf8")).toBe(
    '{"application":"unrelated"}',
  );
});
