import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import {
  access,
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import { jest } from "@jest/globals";
import { FileSystemConfigLoader, HtmlValidate } from "html-validate";

import { addOntologyReferences } from "../../scripts/build/buildWebsiteCandidate.js";
import { generateOntologyQueryIndexes } from "../../scripts/generateOntologyQueryIndexes.js";
import { createOntologyQueryModule } from "universal-ontology-query";
import { createNodeOntologyQueryModule } from "universal-ontology-query/node";
import { createFileSystemOntologyQueryArtifactRepository } from "universal-ontology-query/repositories/file-system";
import { createFetchOntologyQueryArtifactRepository } from "universal-ontology-query/repositories/same-origin-fetch";
import {
  parseNativeQualificationVerdict,
  readNativeQualificationEvidence,
} from "../../scripts/build/staticSiteRecipe.mjs";

// Each case launches one or two complete Vite builds in fresh Node processes.
jest.setTimeout(30_000);

const execFileAsync = promisify(execFile);

async function reachableQueryBytes(root) {
  const catalogBytes = await readFile(join(root, "catalog.json"));
  const catalog = JSON.parse(catalogBytes);
  const sha256 = createHash("sha256").update(catalogBytes).digest("hex");
  const paths = new Set(["catalog.json", `catalogs/${sha256}.json`]);
  for (const release of catalog.releases) {
    paths.add(release.queryIndexRelativePath);
    paths.add(release.dataset.relativePath);
  }
  return new Map(
    await Promise.all(
      [...paths]
        .sort()
        .map(async (path) => [path, await readFile(join(root, path))]),
    ),
  );
}

function ontologyDocument(moduleName, imports = "") {
  return `<?xml version="1.0" encoding="utf-8"?>
<rdf:RDF
  xml:base="https://haddenindustries.com/ontology/universal/${moduleName}/"
  xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"
  xmlns:owl="http://www.w3.org/2002/07/owl#">
  <owl:Ontology rdf:about="">
    <owl:versionIRI rdf:resource="https://haddenindustries.com/ontology/universal/${moduleName}/20260101" />
    ${imports}
  </owl:Ontology>
</rdf:RDF>
`;
}

const RDF_XML = ontologyDocument(
  "core",
  `<owl:imports rdf:resource="https://haddenindustries.com/ontology/universal/reference-data/20260101" />
    <owl:imports rdf:resource="https://example.org/ontology/universal/external/20260101" />
    <!-- <owl:imports rdf:resource="https://haddenindustries.com/ontology/universal/comment/20260101" /> -->`,
);

async function put(root, relativePath, content = relativePath) {
  const path = join(root, ...relativePath.split("/"));
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

async function expectExisting(root, relativePaths) {
  for (const relativePath of relativePaths) {
    await expect(
      access(join(root, ...relativePath.split("/"))),
    ).resolves.toBeUndefined();
  }
}

async function expectMissing(root, relativePaths) {
  for (const relativePath of relativePaths) {
    await expect(
      access(join(root, ...relativePath.split("/"))),
    ).rejects.toMatchObject({ code: "ENOENT" });
  }
}

async function createWebsiteFixture() {
  const root = await mkdtemp(join(tmpdir(), "uo-vite-build-"));
  const sourceDirectory = join(root, "src");
  const outputDirectory = join(root, "dist");
  const headPartialPath = join(root, "templates", "head-icons.html");

  await put(
    sourceDirectory,
    "ontology.html",
    `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Ontology</title>
    <link rel="stylesheet" href="./ontology.css" />
  </head>
  <body>
    <main id="app">Ontology fixture</main>
    <script type="module" src="./ontology.js"></script>
  </body>
</html>
`,
  );
  await put(
    sourceDirectory,
    "ontology.js",
    `// REMOVE_FROM_PRODUCTION_JS
const descriptiveFixtureVariableName = "loaded";
document.querySelector("#app").dataset.state = descriptiveFixtureVariableName;
window.loadDeferredFeature = () => import("./DeferredFixtureFeature.js");
`,
  );
  await put(
    sourceDirectory,
    "ontology.css",
    `/* REMOVE_FROM_PRODUCTION_CSS */
#app {
  color: red;
}
`,
  );
  await put(
    sourceDirectory,
    "DeferredFixtureFeature.js",
    "export class DeferredFixtureFeature {}\n",
  );
  await put(
    sourceDirectory,
    "nested/about.html",
    `<!doctype html><html lang="en"><head><meta charset="utf-8" /><title>About</title></head><body><script type="module" src="./about.js"></script></body></html>`,
  );
  await put(
    sourceDirectory,
    "nested/about.js",
    "document.body.dataset.about='yes';\n",
  );
  await put(sourceDirectory, "external/kept.rdf", Buffer.from([0, 255, 1]));
  await put(sourceDirectory, "external/.editorconfig", "excluded");
  await put(sourceDirectory, "external/source.url", "excluded");
  await put(sourceDirectory, "external/nested/source.url", "excluded");
  await put(sourceDirectory, "universal/core/20260101", RDF_XML);
  await put(
    sourceDirectory,
    "universal/reference-data/20260101",
    ontologyDocument("reference-data"),
  );
  await put(
    root,
    "templates/head-icons.html",
    `<link rel="icon" href="/favicon.svg" type="image/svg+xml" />
<link rel="alternate icon" href="/favicon.ico" type="image/x-icon" />
`,
  );
  await put(outputDirectory, "sentinel.txt", "preserve me");

  return { root, sourceDirectory, outputDirectory, headPartialPath };
}

async function runViteBuild(fixture, failure, reportDirectory) {
  return execFileAsync(
    process.execPath,
    [
      join(process.cwd(), "tests", "build", "run-vite-build.js"),
      fixture.root,
      fixture.sourceDirectory,
      fixture.outputDirectory,
      fixture.headPartialPath,
      ...(reportDirectory ? ["", reportDirectory] : failure ? [failure] : []),
    ],
    { cwd: process.cwd() },
  );
}

async function runViteConfiguration(
  fixture,
  {
    preserveSymlinks = false,
    outputOverride,
    configureOnly = false,
    serve = false,
  } = {},
) {
  const runner = join(fixture.root, "run-vite-config-regression.mjs");
  await writeFile(
    runner,
    `
    const { build, createServer, resolveConfig } = await import(process.argv[2]);
    const { createWebsiteConfig } = await import(process.argv[3]);
    const { fixture, preserveSymlinks, outputOverride, configureOnly, serve } = JSON.parse(process.argv[4]);
    const config = await createWebsiteConfig({command:serve?'serve':'build',mode:serve?'development':'production',repositoryDirectory:fixture.root,...fixture});
    const selected = {...config, configFile:false, logLevel:'silent',resolve:{preserveSymlinks},build:{...config.build,...(outputOverride?{outDir:outputOverride}:{})}};
    if(serve) {
      const server=await createServer({...selected,server:{host:'127.0.0.1',port:0}});
      try {
        await server.listen();
        const origin='http://127.0.0.1:'+server.httpServer.address().port+'/ontology';
        const results={};
        for(const [name,path] of [['external','/external/kept.rdf'],['projection','/projection/field-property-history.v1.json']]) {
          const response=await fetch(origin+path);
          results[name]={status:response.status,bytes:Buffer.from(await response.arrayBuffer()).toString('base64')};
        }
        console.log(JSON.stringify(results));
      } finally {await server.close();}
    } else if(configureOnly) {
      const resolved=await resolveConfig(selected,'build','production');
      console.log(JSON.stringify({outputDirectory:resolved.build.outDir}));
    }
    else await build(selected);
  `,
  );
  return execFileAsync(
    process.execPath,
    [
      runner,
      import.meta.resolve("vite"),
      new URL("../../scripts/build/createWebsiteConfig.js", import.meta.url)
        .href,
      JSON.stringify({
        fixture,
        preserveSymlinks,
        outputOverride,
        configureOnly,
        serve,
      }),
    ],
    { cwd: process.cwd() },
  );
}

test.each([false, true])(
  "real Vite builds catalogued source aliases with preserveSymlinks=%s",
  async (preserveSymlinks) => {
    const fixture = await createWebsiteFixture();
    const alias = join(fixture.root, "source-alias");
    try {
      await addFullOntologyFixture(fixture.sourceDirectory);
      await put(
        fixture.root,
        "core/catalog-v001.xml",
        `<catalog xmlns="urn:oasis:names:tc:entity:xmlns:xml:catalog"><uri name="https://haddenindustries.com/ontology/iso/example/20260713" uri="../src/iso/example/20260713"/></catalog>`,
      );
      await symlink(
        fixture.sourceDirectory,
        alias,
        process.platform === "win32" ? "junction" : "dir",
      );
      await runViteConfiguration(
        { ...fixture, sourceDirectory: alias },
        { preserveSymlinks },
      );
      await expectExisting(fixture.outputDirectory, [
        "ontology.html",
        "external/kept.rdf",
        "iso/example/20260714-full",
        "query/v1/catalog.json",
      ]);
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  },
);

test("static serving respects Vite's selected source drive spelling", async () => {
  const fixture = await createWebsiteFixture();
  try {
    const sourceDirectory =
      process.platform === "win32"
        ? fixture.sourceDirectory.replace(/^[A-Z]:/u, (drive) =>
            drive.toLowerCase(),
          )
        : fixture.sourceDirectory;
    const { stdout } = await runViteConfiguration(
      { ...fixture, sourceDirectory },
      { serve: true },
    );
    const responses = JSON.parse(stdout.trim().split("\n").at(-1));
    expect(responses.external.status).toBe(200);
    expect(Buffer.from(responses.external.bytes, "base64")).toEqual(
      Buffer.from([0, 255, 1]),
    );
    expect(responses.projection.status).toBe(200);
    expect(Buffer.from(responses.projection.bytes, "base64")).toEqual(
      await readFile(
        new URL(
          import.meta
            .resolve("universal-ontology-projection-policy/field-property-history.v1.json"),
        ),
      ),
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test.each(["release-worK", "release-work/NotCreated"])(
  "Vite refuses a different physical or unresolved output: %s",
  async (destination) => {
    const fixture = await createWebsiteFixture();
    try {
      const outputDirectory = join(fixture.root, "release-work");
      await mkdir(outputDirectory);
      await put(outputDirectory, "sentinel.txt", "retained output");
      const receipt = join(
        fixture.root,
        ".sdlc/runtime/policy-reports/full-ontology-build.json",
      );
      await put(
        fixture.root,
        ".sdlc/runtime/policy-reports/full-ontology-build.json",
        "retained receipt",
      );
      const selected = await stat(outputDirectory, { bigint: true });
      let observed;
      try {
        observed = await stat(join(fixture.root, destination), {
          bigint: true,
        });
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      if (observed && (!selected.ino || !observed.ino))
        throw new Error(
          "Native directory identity is required for the output-alias regression.",
        );
      const sameTarget =
        observed &&
        selected.dev === observed.dev &&
        selected.ino === observed.ino;
      const configured = runViteConfiguration(
        { ...fixture, outputDirectory },
        {
          configureOnly: true,
          outputOverride: join(fixture.root, destination),
        },
      );
      if (sameTarget) await expect(configured).resolves.toBeDefined();
      else await expect(configured).rejects.toThrow(/output override/iu);
      expect(await readFile(receipt, "utf8")).toBe("retained receipt");
      expect(
        await readFile(join(outputDirectory, "sentinel.txt"), "utf8"),
      ).toBe("retained output");
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  },
);

test("Vite accepts an output alias that names the selected existing directory", async () => {
  const fixture = await createWebsiteFixture();
  const alias = join(fixture.root, "output-alias");
  try {
    await symlink(
      fixture.outputDirectory,
      alias,
      process.platform === "win32" ? "junction" : "dir",
    );
    const { stdout } = await runViteConfiguration(fixture, {
      configureOnly: true,
      outputOverride: alias,
    });
    expect(JSON.parse(stdout.trim().split("\n").at(-1)).outputDirectory).toBe(
      await realpath(fixture.outputDirectory),
    );
    expect(
      await readFile(join(fixture.outputDirectory, "sentinel.txt"), "utf8"),
    ).toBe("preserve me");
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("Vite preserves the exact unresolved output suffix", async () => {
  const fixture = await createWebsiteFixture();
  try {
    await mkdir(join(fixture.root, "release-work"));
    const selected = join(fixture.root, "release-work/New");
    await expect(
      runViteConfiguration(
        { ...fixture, outputDirectory: selected },
        {
          configureOnly: true,
          outputOverride: join(fixture.root, "release-work/new"),
        },
      ),
    ).rejects.toThrow(/output override/iu);
    await expectMissing(fixture.root, ["release-work/New", "release-work/new"]);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test.each(["local-first", "website-first"])(
  "isolates real website and enriched local catalogs in %s order",
  async (order) => {
    const fixture = await createWebsiteFixture();
    const localRoot = join(fixture.root, "query-artifacts/v1");
    const publicRoot = join(fixture.outputDirectory, "query/v1");
    const originalSourceBytes = await readFile(
      new URL(
        "../fixtures/ontology-query/minimal-ontology-release",
        import.meta.url,
      ),
    );
    const importIri = "https://example.com/local-only/20260101";
    const sourceBytes = Buffer.from(
      originalSourceBytes
        .toString("utf8")
        .replace(
          "<owl:versionIRI",
          `<owl:imports rdf:resource="${importIri}"/><owl:versionIRI`,
        ),
    );
    expect(sourceBytes).not.toEqual(originalSourceBytes);
    const dependencyPath = join(fixture.root, "local-only.ttl");
    await writeFile(
      dependencyPath,
      `@prefix owl: <http://www.w3.org/2002/07/owl#> .
<https://example.com/local-only> a owl:Ontology ; owl:versionIRI <${importIri}> .
<https://example.com/local-only/LocalConcept> a owl:Class .\n`,
    );
    await put(fixture.sourceDirectory, "universal/core/20260101", sourceBytes);
    const ownershipInventory = {
      sha256: "b".repeat(64),
      modules: [
        {
          ontologyIri: "https://example.com/ontology/test",
          ownedNamespaces: ["https://example.com/ontology/test/"],
          activeArtifactPath: "src/universal/core/20260101",
          activeContentDigest: `sha256:${createHash("sha256").update(sourceBytes).digest("hex")}`,
        },
      ],
    };
    const generateLocal = () =>
      generateOntologyQueryIndexes({
        repositoryRoot: fixture.root,
        sourceDirectory: fixture.sourceDirectory,
        outputDirectory: localRoot,
        workerCount: 1,
        ownershipInventory,
        sourceCatalog: {
          sha256: "a".repeat(64),
          bindings: new Map([[importIri, dependencyPath]]),
        },
      });
    let server;
    try {
      const localFirst = order === "local-first";
      await (localFirst ? generateLocal() : runViteBuild(fixture));
      const firstRoot = localFirst ? localRoot : publicRoot;
      const preserved = await reachableQueryBytes(firstRoot);
      await (localFirst ? runViteBuild(fixture) : generateLocal());
      expect(await reachableQueryBytes(firstRoot)).toEqual(preserved);
      const localBytes = await reachableQueryBytes(localRoot);
      await expect(runViteBuild(fixture, "fail-write")).rejects.toThrow();
      expect(await reachableQueryBytes(localRoot)).toEqual(localBytes);

      const localCatalog = JSON.parse(
        (await reachableQueryBytes(localRoot)).get("catalog.json"),
      );
      const publicCatalog = JSON.parse(
        (await reachableQueryBytes(publicRoot)).get("catalog.json"),
      );
      expect(
        localCatalog.releases.some((release) => release.activePublication),
      ).toBe(true);
      expect(
        publicCatalog.releases.every(
          (release) => release.ownershipPolicySha256 === null,
        ),
      ).toBe(true);
      const localOnly = localCatalog.releases.find(
        (release) => release.ontologyIri === "https://example.com/local-only",
      );
      expect(localOnly).toBeDefined();
      expect(
        publicCatalog.releases.some(
          (release) => release.ontologyIri === localOnly.ontologyIri,
        ),
      ).toBe(false);
      const localCore = localCatalog.releases.find(
        (release) => release.ontologyArtifactFamilyId === "universal/core",
      );
      expect(localCore.importCoverage.resolved).toEqual([
        { importIri, snapshotId: localOnly.snapshotId },
      ]);
      expect(localCore.importCoverage.unresolved).toEqual([]);
      for (const local of localCatalog.releases) {
        const shared = publicCatalog.releases.find(
          (release) =>
            release.ontologyArtifactFamilyId ===
              local.ontologyArtifactFamilyId &&
            release.versionTag === local.versionTag,
        );
        if (!shared) {
          expect(local.snapshotId).toBe(localOnly.snapshotId);
          continue;
        }
        expect(
          await readFile(join(publicRoot, shared.queryIndexRelativePath)),
        ).toEqual(
          await readFile(join(localRoot, local.queryIndexRelativePath)),
        );
        expect(
          await readFile(join(publicRoot, shared.dataset.relativePath)),
        ).toEqual(await readFile(join(localRoot, local.dataset.relativePath)));
      }
      // Reopen the real filesystem query runtime after each independent
      // producer; active, root-owned Person lookup must keep working.
      for (let restart = 0; restart < 2; restart += 1) {
        const local = createNodeOntologyQueryModule({
          ontologyQueryArtifactRepository:
            createFileSystemOntologyQueryArtifactRepository({
              queryRoot: localRoot,
            }),
        });
        try {
          const result = await local.searchOntologyEntities({
            queryText: "Person",
            ontologyReleaseSelection: {
              selectionKind: "active_publications",
              ontologyArtifactFamilyIds: ["universal/core"],
            },
            ownership: "root_module",
            graphSelection: "source_graph",
          });
          expect(
            result.matches.map((match) => match.ontologyEntity.entityIri),
          ).toContain("https://example.com/ontology/test/Person");
          const context = await local.getOntologyEntityContext({
            entityIdentifier: {
              identifierKind: "entity_iri",
              identifierValue: "https://example.com/ontology/test/Person",
            },
            ontologyReleaseSelection: {
              selectionKind: "active_publications",
              ontologyArtifactFamilyIds: ["universal/core"],
            },
            graphSelection: "catalogued_imports",
            depth: 0,
          });
          expect(context.snapshotRef.snapshotIds).toContain(
            localOnly.snapshotId,
          );
          expect(context.snapshotRef.snapshotIds).toHaveLength(2);
        } finally {
          await local.close();
        }
      }
      // Use the browser's same-origin adapter against actual built public
      // files over HTTP, preserving the public /query/v1 URL convention.
      server = createServer(async (request, response) => {
        try {
          const path = new URL(request.url, "http://fixture.test").pathname;
          const bytes = await readFile(join(fixture.outputDirectory, path));
          response.writeHead(200, { "Content-Type": "application/json" });
          response.end(bytes);
        } catch {
          response.writeHead(404);
          response.end();
        }
      });
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const origin = `http://127.0.0.1:${server.address().port}`;
      const browser = createOntologyQueryModule({
        ontologyQueryArtifactRepository:
          createFetchOntologyQueryArtifactRepository({
            expectedOrigin: origin,
            ontologyQueryRootIri: `${origin}/query/v1/`,
          }),
      });
      const resolved = await browser.resolveOntologyEntity({
        entityIdentifier: {
          identifierKind: "entity_iri",
          identifierValue: "https://example.com/ontology/test/Person",
        },
        ontologyReleaseSelection: {
          selectionKind: "specified_releases",
          ontologyReleases: [
            {
              ontologyArtifactFamilyId: "universal/core",
              versionTag: "20260101",
            },
          ],
        },
      });
      expect(resolved.outcome).toBe("success");
      expect(resolved.resolutionStatus).toBe("found");
      expect(
        resolved.ontologyEntities.map((entity) => entity.entityIri),
      ).toEqual(["https://example.com/ontology/test/Person"]);
    } finally {
      if (server) await new Promise((resolve) => server.close(resolve));
      await rm(fixture.root, { recursive: true, force: true });
    }
  },
  60000,
);

test("factory-selected custom source and output roots keep every website writer together", async () => {
  const fixture = await createWebsiteFixture();
  const sourceDirectory = join(fixture.root, "custom-website-sources");
  const outputDirectory = join(fixture.root, "preview");
  try {
    await rename(fixture.sourceDirectory, sourceDirectory);
    await addFullOntologyFixture(sourceDirectory);
    await put(
      fixture.root,
      "core/catalog-v001.xml",
      `<?xml version="1.0"?>
<catalog xmlns="urn:oasis:names:tc:entity:xmlns:xml:catalog">
  <uri name="https://haddenindustries.com/ontology/iso/example/20260713" uri="../custom-website-sources/iso/example/20260713"/>
</catalog>`,
    );
    await runViteBuild({
      ...fixture,
      sourceDirectory:
        process.platform === "win32"
          ? sourceDirectory.toUpperCase()
          : sourceDirectory,
      outputDirectory,
    });
    await expectExisting(outputDirectory, [
      "ontology.html",
      "ontology.js",
      "query/v1/catalog.json",
      "universal/core/20260101",
      "universal/core/20260101.jsonld",
      "projection/field-property-history.v1.json",
      "iso/example/20260714-full",
    ]);
    expect(
      await readFile(join(fixture.outputDirectory, "sentinel.txt"), "utf8"),
    ).toBe("preserve me");
    await expectMissing(fixture.outputDirectory, [
      "query/v1/catalog.json",
      "ontology.html",
    ]);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

async function addFullOntologyFixture(sourceDirectory) {
  const document = (date, imports = "") =>
    `<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:owl="http://www.w3.org/2002/07/owl#"><owl:Ontology rdf:about="https://haddenindustries.com/ontology/iso/example/"><owl:versionIRI rdf:resource="https://haddenindustries.com/ontology/iso/example/${date}"/>${imports}</owl:Ontology></rdf:RDF>`;
  await put(sourceDirectory, "iso/example/20260713", document("20260713"));
  await put(
    sourceDirectory,
    "iso/example/20260714",
    document(
      "20260714",
      '<owl:imports rdf:resource="https://haddenindustries.com/ontology/iso/example/20260713"/>',
    ),
  );
}

test("a fresh recipe emits the website and its native receipt in separate attempt directories", async () => {
  const fixture = await createWebsiteFixture();
  const attempt = await mkdtemp(join(tmpdir(), "uo-vite-candidate-"));
  try {
    const outputDirectory = join(attempt, "dist");
    const reportDirectory = join(attempt, "private", "reports");
    await mkdir(outputDirectory);
    await addFullOntologyFixture(fixture.sourceDirectory);
    await put(
      fixture.sourceDirectory,
      "external/personasonto.owl",
      '<ontology:Ontology xmlns:ontology="http://www.w3.org/2002/07/owl#"/>',
    );
    await put(fixture.sourceDirectory, "external/personas.rdf.xml", RDF_XML);
    await put(fixture.sourceDirectory, "external/persönas'onto.rdfs", RDF_XML);
    await put(
      fixture.root,
      ".sdlc/runtime/policy-reports/full-ontology-build.json",
      "stale verification evidence",
    );
    const { stdout } = await runViteBuild(
      { ...fixture, outputDirectory },
      undefined,
      reportDirectory,
    );
    const declarations = JSON.parse(stdout.trim().split("\n").at(-1));
    const paths = new Map(
      declarations.map(({ path, ...data }) => [path, data]),
    );
    expect(paths.get("ontology.html").references).toEqual(
      expect.arrayContaining([
        "ontology.css",
        "ontology.js",
        "query/v1/catalog.json",
        "universal/core/20260101",
        "iso/example/20260714-full",
      ]),
    );
    expect(paths.get("ontology.js").references).toContain(
      "DeferredFixtureFeature.js",
    );
    expect(paths.has("projection/field-property-history.v1.json")).toBe(true);
    expect(paths.has("external/kept.rdf")).toBe(true);
    expect(paths.has("universal/core/latest.jsonld")).toBe(true);
    expect(paths.get("universal/core/20260101").references).toEqual([
      "universal/core/20260101.csv",
      "universal/core/20260101.jsonld",
      "universal/reference-data/20260101",
    ]);
    expect(paths.get("universal/core/latest").references).toEqual([
      "universal/core/20260101",
      "universal/core/latest.csv",
      "universal/core/latest.jsonld",
      "universal/reference-data/20260101",
    ]);
    expect(paths.get("universal/core/latest-unstable").references).toEqual([
      "universal/core/20260101",
      "universal/core/latest-unstable.csv",
      "universal/core/latest-unstable.jsonld",
      "universal/reference-data/latest-unstable",
    ]);
    expect(paths.get("iso/example/20260714").references).toContain(
      "iso/example/20260714-full",
    );
    expect(paths.get("iso/example/20260714-full").references).toEqual([
      "iso/example/20260714-full.csv",
      "iso/example/20260714-full.jsonld",
      "iso/example/20260714-full.xmi",
    ]);
    expect(paths.get("iso/example/20260714-full.xmi").contentType).toBe(
      "application/vnd.xmi+xml",
    );
    expect(paths.get("external/personasonto.owl")).toMatchObject({
      contentType: "application/owl+xml",
      contentDisposition:
        "inline; filename=\"personasonto.owl\"; filename*=UTF-8''personasonto.owl",
    });
    expect(paths.get("external/personas.rdf.xml").contentType).toBe(
      "application/rdf+xml",
    );
    expect(paths.get("external/persönas'onto.rdfs")).toMatchObject({
      contentType: "application/rdf+xml",
      contentDisposition:
        "inline; filename=\"pers_nas'onto.rdfs\"; filename*=UTF-8''pers%C3%B6nas%27onto.rdfs",
    });
    const missingRepresentation = new Map(
      declarations.map(({ path, references }) => [
        path,
        { references: new Set(references) },
      ]),
    );
    missingRepresentation.delete("universal/core/20260101.jsonld");
    await expect(
      addOntologyReferences(
        missingRepresentation,
        [{ outputPath: "universal/core/20260101" }],
        { candidates: [] },
        outputDirectory,
      ),
    ).rejects.toThrow(
      "Missing routed ontology dependency: universal/core/20260101 -> universal/core/20260101.jsonld",
    );
    const missingImport = new Map(
      declarations.map(({ path, references }) => [
        path,
        { references: new Set(references) },
      ]),
    );
    missingImport.delete("universal/reference-data/20260101");
    await expect(
      addOntologyReferences(
        missingImport,
        [{ outputPath: "universal/core/20260101" }],
        { candidates: [] },
        outputDirectory,
      ),
    ).rejects.toThrow(
      "Missing routed ontology dependency: universal/core/20260101 -> universal/reference-data/20260101",
    );
    expect(paths.has("sentinel.txt")).toBe(false);
    await expectMissing(outputDirectory, [
      "sentinel.txt",
      "full-ontology-build.json",
      "qualification-receipt.json",
    ]);
    await expectExisting(reportDirectory, ["full-ontology-build.json"]);
    await expect(
      readFile(join(fixture.outputDirectory, "sentinel.txt"), "utf8"),
    ).resolves.toBe("preserve me");
    await expect(
      readFile(
        join(
          fixture.root,
          ".sdlc/runtime/policy-reports/full-ontology-build.json",
        ),
        "utf8",
      ),
    ).resolves.toBe("stale verification evidence");
    await expect(
      runViteBuild({ ...fixture, outputDirectory }, undefined, reportDirectory),
    ).rejects.toThrow("requires an empty, unlinked output directory");
  } finally {
    await rm(attempt, { recursive: true, force: true });
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("the recipe requires a recognizable native verdict bound to the exact qualification", () => {
  const policyIdentity = `sha256:${"a".repeat(64)}`;
  const locator = "src/universal/core/20260912";
  const qualification = { policyIdentity, modules: [{ locator }] };
  const passed = {
    receipt_purpose: "latest-active",
    policy_identity: policyIdentity,
    bound_artifacts: [locator],
  };
  expect(
    parseNativeQualificationVerdict(JSON.stringify(passed), qualification),
  ).toEqual(passed);
  for (const invalid of [
    {},
    { ...passed, receipt_purpose: "draft" },
    { ...passed, policy_identity: `sha256:${"b".repeat(64)}` },
    { ...passed, bound_artifacts: ["src/universal/core/other"] },
  ]) {
    expect(() =>
      parseNativeQualificationVerdict(JSON.stringify(invalid), qualification),
    ).toThrow("did not return the expected qualification verdict");
  }
});

test("private native evidence retains the exact report and graph named by the receipt", async () => {
  const root = await mkdtemp(join(tmpdir(), "uo-native-product-evidence-"));
  const issuedAt = "20261207T104803Z";
  const run = `${issuedAt}-latest-active`;
  const report = `${run}/report.json`;
  const graph = `${run}/results.ttl`;
  const qualification = `${JSON.stringify({ issuedAt, purpose: "latest-active", report })}\n`;
  const full = '{ "validation": true }\n';
  const reportText = '{ "scope": "active" }\r\n';
  const graphText = "# Résultats\n";
  try {
    await put(root, "qualification-receipt.json", qualification);
    await put(root, "full-ontology-build.json", full);
    await put(root, report, reportText);
    await put(root, graph, graphText);
    await expect(readNativeQualificationEvidence(root)).resolves.toEqual({
      receipts: {
        "qualification-receipt.json": qualification,
        "full-ontology-build.json": full,
      },
      reports: { [report]: reportText, [graph]: graphText },
    });
    await rm(join(root, graph));
    await expect(readNativeQualificationEvidence(root)).rejects.toMatchObject({
      code: "ENOENT",
    });
    await put(
      root,
      "qualification-receipt.json",
      JSON.stringify({
        issuedAt,
        purpose: "latest-active",
        report: "../report.json",
      }),
    );
    await expect(readNativeQualificationEvidence(root)).rejects.toThrow(
      "invalid report locator",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a failing Vite output hook cannot seal a receipt even when full files already exist", async () => {
  const fixture = await createWebsiteFixture();
  try {
    await addFullOntologyFixture(fixture.sourceDirectory);
    await runViteBuild(fixture);
    const receipt = join(
      fixture.root,
      ".sdlc/runtime/policy-reports/full-ontology-build.json",
    );
    await expect(access(receipt)).resolves.toBeUndefined();
    await expectExisting(fixture.outputDirectory, [
      "iso/example/20260714-full",
      "iso/example/20260714-full.jsonld",
      "iso/example/20260714-full.csv",
    ]);
    await expect(runViteBuild(fixture, "fail-write")).rejects.toThrow(
      "injected output failure",
    );
    await expect(access(receipt)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test.each([
  "field-property-history.v1.json",
  "field-property-history.v1.schema.json",
])(
  "rejects a source asset that collides with the package policy asset %s",
  async (name) => {
    const fixture = await createWebsiteFixture();

    try {
      const outputPath = `projection/${name}`;
      await put(
        fixture.sourceDirectory,
        outputPath,
        "conflicting authored copy",
      );
      await expect(runViteBuild(fixture)).rejects.toThrow(
        `Static asset output collision: ${outputPath}`,
      );
      await expect(
        readFile(join(fixture.outputDirectory, "sentinel.txt"), "utf8"),
      ).resolves.toBe("preserve me");
      await expectMissing(fixture.outputDirectory, [outputPath]);
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  },
);

test("builds multi-page website and ontology assets with stable public paths", async () => {
  const fixture = await createWebsiteFixture();

  try {
    await runViteBuild(fixture);

    await expectExisting(fixture.outputDirectory, [
      "ontology.html",
      "ontology.js",
      "ontology.css",
      "DeferredFixtureFeature.js",
      "nested/about.html",
      "nested/about.js",
      "external/kept.rdf",
      "universal/core/20260101",
      "universal/core/20260101.csv",
      "universal/core/20260101.jsonld",
      "universal/core/latest",
      "universal/core/latest.csv",
      "universal/core/latest.jsonld",
      "universal/core/latest-unstable",
      "universal/core/latest-unstable.csv",
      "universal/core/latest-unstable.jsonld",
      "sentinel.txt",
    ]);
    await expectMissing(fixture.outputDirectory, [
      "external/.editorconfig",
      "external/source.url",
      "external/nested/source.url",
      "favicon.svg",
      "favicon.ico",
    ]);

    const html = await readFile(
      join(fixture.outputDirectory, "ontology.html"),
      "utf8",
    );
    const htmlValidator = new HtmlValidate(new FileSystemConfigLoader());
    const htmlReport = await htmlValidator.validateString(
      html,
      join(process.cwd(), "dist", "ontology.html"),
    );
    expect(htmlReport.results.flatMap(({ messages }) => messages)).toEqual([]);
    expect(html).toContain('src="/ontology/ontology.js"');
    expect(html).toContain('href="/ontology/ontology.css"');
    expect(html.match(/href="\/favicon\.svg"/gu)).toHaveLength(1);
    expect(html.match(/href="\/favicon\.ico"/gu)).toHaveLength(1);
    expect(
      await readFile(join(fixture.outputDirectory, "sentinel.txt"), "utf8"),
    ).toBe("preserve me");

    const builtJavaScript = await readFile(
      join(fixture.outputDirectory, "ontology.js"),
      "utf8",
    );
    const builtCss = await readFile(
      join(fixture.outputDirectory, "ontology.css"),
      "utf8",
    );
    expect(builtJavaScript).not.toContain("REMOVE_FROM_PRODUCTION_JS");
    expect(builtJavaScript).not.toContain("descriptiveFixtureVariableName");
    expect(builtCss).not.toContain("REMOVE_FROM_PRODUCTION_CSS");
    expect(builtCss).toContain("color:red");
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("preserves mtimes for byte-identical outputs on a second build", async () => {
  const fixture = await createWebsiteFixture();

  try {
    await runViteBuild(fixture);
    const oldTime = new Date("2001-02-03T04:05:06.000Z");
    const unchangedPaths = [
      "ontology.html",
      "ontology.js",
      "ontology.css",
      "external/kept.rdf",
      "universal/core/latest",
      "universal/core/latest.csv",
      "universal/core/latest.jsonld",
      "sentinel.txt",
    ].map((relativePath) =>
      join(fixture.outputDirectory, ...relativePath.split("/")),
    );

    for (const path of unchangedPaths) {
      await utimes(path, oldTime, oldTime);
    }

    await runViteBuild(fixture);

    for (const path of unchangedPaths) {
      expect((await stat(path)).mtimeMs).toBe(oldTime.getTime());
    }
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("writes changed output while preserving unrelated and stale files", async () => {
  const fixture = await createWebsiteFixture();

  try {
    await runViteBuild(fixture);
    const oldTime = new Date("2001-02-03T04:05:06.000Z");
    const cssPath = join(fixture.outputDirectory, "ontology.css");
    const javaScriptPath = join(fixture.outputDirectory, "ontology.js");
    const orphanPath = join(fixture.outputDirectory, "orphan.jsonld");
    const originalCss = await readFile(cssPath);
    await writeFile(orphanPath, "preserve stale output");

    for (const path of [cssPath, javaScriptPath, orphanPath]) {
      await utimes(path, oldTime, oldTime);
    }

    await writeFile(
      join(fixture.sourceDirectory, "ontology.css"),
      "#app { color: blue; }\n",
    );
    await runViteBuild(fixture);

    expect(await readFile(cssPath)).not.toEqual(originalCss);
    expect((await stat(cssPath)).mtimeMs).not.toBe(oldTime.getTime());
    expect((await stat(javaScriptPath)).mtimeMs).toBe(oldTime.getTime());
    expect((await stat(orphanPath)).mtimeMs).toBe(oldTime.getTime());
    expect(await readFile(orphanPath, "utf8")).toBe("preserve stale output");
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});
