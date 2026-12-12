import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { serializeCanonicalOntologyQueryJsonDocument } from "universal-ontology-query/artifacts";
import { createInMemoryOntologyReleaseArtifact } from "../../../tests/fixtures/ontology-query/createInMemoryOntologyQueryFixture.js";
import { buildUniversalOntologyMcpApplicationBundle } from "../scripts/buildUniversalOntologyMcpApplicationBundle.js";

let root;
let application;
let explicitRoot;

async function writeCatalog(directory, versionTag) {
  const release = await createInMemoryOntologyReleaseArtifact({
    ontologyArtifactFamilyId: "universal/core",
    versionTag,
  });
  const entries = [
    [
      "catalog.json",
      Buffer.from(
        serializeCanonicalOntologyQueryJsonDocument({
          queryArtifactKind: "universal_ontology_query_catalog",
          queryArtifactFormatVersion: 2,
          releases: [release.catalogRelease],
        }),
      ),
    ],
    [release.queryIndexRelativePath, release.indexBytes],
    [release.catalogRelease.dataset.relativePath, release.datasetBytes],
  ];
  for (const [relative, bytes] of entries) {
    const path = join(directory, relative);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes);
  }
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "uo-packaged-filesystem-default-"));
  application = join(root, "installed", "application");
  explicitRoot = join(root, "explicit-query-root");
  await mkdir(application, { recursive: true });
  await buildUniversalOntologyMcpApplicationBundle();
  for (const name of [
    "universal-ontology-mcp-server.mjs",
    "ontologyStoreWorker.cjs",
    "node_bg.wasm",
  ])
    await copyFile(
      new URL(`../dist/${name}`, import.meta.url),
      join(application, name),
    );
  await writeCatalog(join(root, "dist", "query", "v1"), "20260714");
  await writeCatalog(explicitRoot, "20260715");
}, 20000);

afterAll(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

test.each([
  [
    "omitted root uses dist/query/v1 relative to the working directory",
    false,
    "20260714",
  ],
  ["explicit root overrides the standalone default", true, "20260715"],
])(
  "the actual bundle's %s",
  async (_label, explicit, expectedVersion) => {
    const client = new Client({ name: "packaged-root-contract", version: "1" });
    try {
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [
            join(application, "universal-ontology-mcp-server.mjs"),
            "--query-artifact-source=file-system",
            ...(explicit
              ? [`--query-artifact-root-directory=${explicitRoot}`]
              : []),
          ],
          cwd: root,
          stderr: "pipe",
        }),
      );
      const result = await client.callTool({
        name: "search_entities",
        arguments: { queryText: "Person" },
      });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent.matches[0].ontologyEntity.entityIri).toBe(
        "https://example.com/ontology/test/Person",
      );
      expect(
        result.structuredContent.resolvedOntologyReleases[0].versionTag,
      ).toBe(expectedVersion);
    } finally {
      await client.close();
    }
  },
  15000,
);
