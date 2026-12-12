import { jest } from "@jest/globals";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { generateOntologyQueryIndexes } from "../../scripts/generateOntologyQueryIndexes.js";
import { beginOntologyQueryPublication } from "../../scripts/ontologyQueryPublicationOwnership.js";

const source = `<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:owl="http://www.w3.org/2002/07/owl#">
  <owl:Ontology rdf:about="https://example.test/ontology"/>
</rdf:RDF>`;

let root;
let outputDirectory;
let controls;
let generation;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "uo-artifact-publication-output-"));
  const sourceDirectory = join(root, "src");
  outputDirectory = join(root, "local");
  controls = join(root, ".sdlc/runtime/ontology-query-publications");
  const file = join(sourceDirectory, "universal/test/20260830");
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, source);
  generation = {
    repositoryRoot: root,
    sourceDirectory,
    outputDirectory,
    workerCount: 1,
  };
});

afterEach(async () => {
  jest.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

test.each([
  ["releases", "the custom website tree"],
  ["catalogs", "private ownership metadata"],
])("confines %s before an alias can write into %s", async (folder) => {
  const preview = join(root, "preview");
  await mkdir(preview);
  await writeFile(join(preview, "retained.txt"), "existing website");
  const site = await beginOntologyQueryPublication({
    producer: "website",
    repositoryRoot: root,
    outputDirectory: preview,
  });
  await site.release();

  const target = folder === "releases" ? preview : controls;
  const before = (await readdir(target)).sort();
  await mkdir(outputDirectory);
  await symlink(
    target,
    join(outputDirectory, folder),
    process.platform === "win32" ? "junction" : "dir",
  );
  await expect(generateOntologyQueryIndexes(generation)).rejects.toThrow(
    /artifact paths cannot use symbolic links/u,
  );
  expect((await readdir(target)).sort()).toEqual(before);
  expect(await readdir(outputDirectory)).toEqual([folder]);
  expect(await readFile(join(preview, "retained.txt"), "utf8")).toBe(
    "existing website",
  );
});

test("reports a committed catalog alongside unresolved custody cleanup", async () => {
  const warn = jest.spyOn(process, "emitWarning").mockImplementation(() => {});
  const observedToken = '{"token":"observed changed ownership"}';
  let retained;
  const result = await generateOntologyQueryIndexes({
    ...generation,
    ownershipInventory: {
      sha256: "a".repeat(64),
      modules: [],
      async assertUnchanged() {
        const activeFiles = (await readdir(controls)).filter((name) =>
          name.endsWith(".active"),
        );
        expect(activeFiles).toHaveLength(1);
        retained = join(controls, activeFiles[0]);
        await writeFile(retained, observedToken);
      },
    },
  });
  expect(
    JSON.parse(await readFile(join(outputDirectory, "catalog.json"), "utf8")),
  ).toEqual(result);
  expect(await readFile(retained, "utf8")).toBe(observedToken);
  expect(warn).toHaveBeenCalledWith(
    expect.stringMatching(/catalog was published.*cleanup/u),
    { code: "ONTOLOGY_QUERY_PUBLICATION_CLEANUP_UNVERIFIED" },
  );
});
