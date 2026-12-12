import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { readRepositoryActiveCore } from "../../scripts/build/readRepositoryActiveCore.js";
import { runOntologyMcpDevelopment } from "../../scripts/runOntologyMcpDevelopment.js";
import { createFileOntologyWorkspace } from "universal-ontology-query/node";

const root = fileURLToPath(new URL("../../", import.meta.url));
const core = "https://haddenindustries.com/ontology/universal/core/";
const digest = `sha256:${"a".repeat(64)}`;

function registry({
  version = "20260913",
  path = `src/universal/core/${version}`,
  versionIri = `${core}${version}`,
  ontologyIri = core,
  extra = "",
  membership = "uoa:core",
  fields = "",
  contentDigest = digest,
} = {}) {
  return `@prefix uop: <https://haddenindustries.com/ontology/policy#>.
    @prefix uoa: <https://haddenindustries.com/ontology/policy/activation/>.
    @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#>.
    uoa:ActiveSet a uop:ActiveSet; uop:module ${membership}.
    uoa:core a uop:OwnedModule; uop:ontologyIri <${ontologyIri}>;
      rdfs:label "Core"; uop:ownedNamespace <${core}>;
      uop:activeVersionIri <${versionIri}>; uop:activeArtifactPath "${path}";
      uop:activeContentDigest "${contentDigest}"; ${fields} uop:workingPath "core/universal-core.owl".
    ${extra}`;
}

async function fixture(turtle, callback) {
  const directory = await mkdtemp(join(tmpdir(), "uo-active-core-"));
  try {
    await mkdir(join(directory, "policy"));
    await writeFile(join(directory, "policy/activation.ttl"), turtle);
    return await callback(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("selects reviewed active Core rather than the newest available dated file", async () => {
  await fixture(registry(), async (directory) => {
    await mkdir(join(directory, "src/universal/core"), { recursive: true });
    await writeFile(
      join(directory, "src/universal/core/20260914"),
      "not reviewed",
    );
    expect(await readRepositoryActiveCore(directory)).toEqual({
      relativePath: "src/universal/core/20260913",
      digest,
      ontologyIri: core,
      activeVersionIri: `${core}20260913`,
    });
  });
});

test.each([
  ["missing current member", registry({ membership: "uoa:missing" })],
  [
    "duplicate Core",
    registry({
      membership: "uoa:core,uoa:other",
      extra: `uoa:other a uop:OwnedModule; uop:ontologyIri <${core}>.`,
    }),
  ],
  [
    "duplicate ontology identity",
    registry({ fields: `uop:ontologyIri <https://example.com/other>;` }),
  ],
  [
    "unlisted owned module",
    registry({ extra: "uoa:other a uop:OwnedModule." }),
  ],
  ["path escape", registry({ path: "src/universal/core/../20260913" })],
  ["unrelated locator", registry({ path: "src/universal/extended/20260913" })],
  ["dishonest version", registry({ versionIri: `${core}20260912` })],
  ["invalid calendar date", registry({ version: "20260230" })],
  [
    "missing digest",
    registry().replace(`uop:activeContentDigest "${digest}";`, ""),
  ],
  ["uppercase digest", registry().replace(digest, `sha256:${"A".repeat(64)}`)],
  [
    "IRI path",
    registry().replace('"src/universal/core/20260913"', "<urn:path>"),
  ],
  [
    "literal version",
    registry().replace(`<${core}20260913>`, `"${core}20260913"`),
  ],
])("refuses %s", async (_name, turtle) => {
  await fixture(turtle, async (directory) => {
    await expect(readRepositoryActiveCore(directory)).rejects.toThrow();
  });
});

test("supports authorized trailing slashes and Node-only startup without Python on PATH", async () => {
  await fixture(
    registry({
      ontologyIri: core.slice(0, -1),
      versionIri: `${core}20260913/`,
    }),
    async (directory) => {
      const script =
        "const {readRepositoryActiveCore}=await import(process.argv[1]);console.log(JSON.stringify(await readRepositoryActiveCore(process.argv[2])));";
      const result = JSON.parse(
        execFileSync(
          process.execPath,
          [
            "--input-type=module",
            "--eval",
            script,
            new URL(
              "../../scripts/build/readRepositoryActiveCore.js",
              import.meta.url,
            ).href,
            directory,
          ],
          {
            cwd: directory,
            encoding: "utf8",
            windowsHide: true,
            env: { ...process.env, PATH: "" },
          },
        ),
      );
      expect(result).toEqual({
        relativePath: "src/universal/core/20260913",
        digest,
        ontologyIri: core.slice(0, -1),
        activeVersionIri: `${core}20260913/`,
      });
    },
  );
});

test("matches actual reviewed Core coordinates and authoritative bytes", async () => {
  const selected = await readRepositoryActiveCore(root);
  expect([core, core.slice(0, -1)]).toContain(selected.ontologyIri);
  const date = /^src\/universal\/core\/(\d{8})$/u.exec(
    selected.relativePath,
  )?.[1];
  expect(date).toBeDefined();
  expect([`${core}${date}`, `${core}${date}/`]).toContain(
    selected.activeVersionIri,
  );
  const bytes = await readFile(join(root, selected.relativePath));
  expect(`sha256:${createHash("sha256").update(bytes).digest("hex")}`).toBe(
    selected.digest,
  );
});

test("the first document capture must match the reviewed bytes and version", async () => {
  const identity = await readRepositoryActiveCore(root);
  const file = join(root, identity.relativePath);
  const verified = await createFileOntologyWorkspace({
    file,
    reviewedStartupDocument: identity,
  });
  try {
    expect(verified.list().ontologies[0].versionIri).toBe(
      identity.activeVersionIri,
    );
  } finally {
    await verified.close();
  }
  for (const reviewedStartupDocument of [
    { ...identity, digest },
    { ...identity, activeVersionIri: `${identity.activeVersionIri}#other` },
  ]) {
    let incorrect;
    try {
      await expect(
        createFileOntologyWorkspace({ file, reviewedStartupDocument }).then(
          (view) => {
            incorrect = view;
            return view;
          },
        ),
      ).rejects.toMatchObject({ errorCode: "ONTOLOGY_DOCUMENT_REFUSED" });
    } finally {
      await incorrect?.close();
    }
  }
});

function coreDocument(versionIri, headers = [core]) {
  return `<rdf:RDF
    xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"
    xmlns:owl="http://www.w3.org/2002/07/owl#"
    xmlns:dcterms="http://purl.org/dc/terms/">
    ${headers.map((header) => `<owl:Ontology rdf:about="${header}"><owl:versionIRI rdf:resource="${versionIri}"/></owl:Ontology>`).join("")}
    <owl:Class rdf:about="${core}Person">
      <dcterms:title xml:lang="en">Person</dcterms:title>
      <dcterms:description xml:lang="en">A person in the historical Core.</dcterms:description>
    </owl:Class>
  </rdf:RDF>`;
}

test.each([
  [
    "an unrelated ontology with the reviewed version",
    ["https://example.com/other"],
  ],
  [
    "both terminal slash spellings of the reviewed ontology",
    [core, core.slice(0, -1)],
  ],
])("refuses a reviewed capture declaring %s", async (_name, headers) => {
  const versionIri = `${core}20260913`;
  const content = coreDocument(versionIri, headers);
  await fixture(registry(), async (directory) => {
    const file = join(directory, "document.owl");
    await writeFile(file, content);
    let incorrect;
    try {
      await expect(
        createFileOntologyWorkspace({
          file,
          reviewedStartupDocument: {
            ontologyIri: core,
            activeVersionIri: versionIri,
            digest: `sha256:${createHash("sha256").update(content).digest("hex")}`,
          },
        }).then((view) => (incorrect = view)),
      ).rejects.toMatchObject({ errorCode: "ONTOLOGY_DOCUMENT_REFUSED" });
    } finally {
      await incorrect?.close();
    }
  });
});

test("keeps the authored trailing slash and answers with historical Core definitions", async () => {
  const version = "20260624";
  const versionIri = `${core}${version}/`;
  const ontologyIri = core.slice(0, -1);
  const content = coreDocument(versionIri);
  const contentDigest = `sha256:${createHash("sha256").update(content).digest("hex")}`;
  await fixture(
    registry({ version, versionIri, ontologyIri, contentDigest }),
    async (directory) => {
      const actual = await readRepositoryActiveCore(directory);
      const file = join(directory, actual.relativePath);
      await mkdir(join(directory, "src/universal/core"), { recursive: true });
      await writeFile(file, content);
      const workspace = await createFileOntologyWorkspace({
        file,
        reviewedStartupDocument: actual,
      });
      try {
        expect(workspace.list().ontologies[0]).toMatchObject({
          versionIri,
          interpretation: "uo_field_property_history_v1",
        });
        const { matches } = await workspace.request("resolve", {
          name: `${core}Person`,
        });
        const context = await workspace.request("context", {
          entityHandle: matches[0].entityHandle,
          depth: 0,
        });
        expect(context.context.nodes[0].definitions).toEqual([
          expect.objectContaining({
            predicateIri: "http://purl.org/dc/terms/description",
            term: expect.objectContaining({
              value: "A person in the historical Core.",
              language: "en",
            }),
          }),
        ]);
      } finally {
        await workspace.close();
      }
    },
  );
});

test("development opens the reviewed Core through the actual listener and preserves explicit sources", async () => {
  const document = (version) => `<rdf:RDF
    xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"
    xmlns:owl="http://www.w3.org/2002/07/owl#"
    xmlns:skos="http://www.w3.org/2004/02/skos/core#">
    <owl:Ontology rdf:about="${core}"><owl:versionIRI rdf:resource="${core}${version}"/></owl:Ontology>
    <owl:Class rdf:about="${core}Person"><skos:prefLabel xml:lang="en">Person</skos:prefLabel></owl:Class>
  </rdf:RDF>`;
  const active = document("20260913");
  const contentDigest = `sha256:${createHash("sha256").update(active).digest("hex")}`;

  await fixture(registry({ contentDigest }), async (projectRoot) => {
    const activePath = join(projectRoot, "src/universal/core/20260913");
    const otherPath = join(projectRoot, "src/universal/core/20260914");
    await mkdir(join(projectRoot, "src/universal/core"), { recursive: true });
    await writeFile(activePath, active);
    await writeFile(otherPath, document("20260914"));
    await writeFile(
      join(projectRoot, "src/universal/core/20260912"),
      document("20260912"),
    );
    async function withDevelopment(arguments_, verify) {
      const probe = createServer();
      await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
      const port = probe.address().port;
      await new Promise((resolve, reject) =>
        probe.close((error) => (error ? reject(error) : resolve())),
      );
      const signalHandlers = new Map(
        ["SIGINT", "SIGTERM"].map((signal) => [
          signal,
          new Set(process.listeners(signal)),
        ]),
      );
      let listener;
      const client = new Client({ name: "active-core-proof", version: "1" });
      try {
        await verify(async () => {
          listener = await runOntologyMcpDevelopment({
            projectRoot,
            arguments: arguments_,
            environment: { UNIVERSAL_ONTOLOGY_MCP_PORT: String(port) },
          });
          await client.connect(
            new StreamableHTTPClientTransport(
              new URL(`http://127.0.0.1:${port}/mcp`),
            ),
          );
          return client;
        });
      } finally {
        await client.close();
        await listener?.shutdown();
        for (const [signal, original] of signalHandlers)
          for (const handler of process.listeners(signal))
            if (!original.has(handler)) process.off(signal, handler);
      }
    }

    await withDevelopment([], async (start) => {
      const client = await start();
      const list = (
        await client.callTool({ name: "list_ontologies", arguments: {} })
      ).structuredContent;
      expect(list.ontologies.map(({ versionIri }) => versionIri)).toEqual([
        `${core}20260913`,
      ]);
      const found = await client.callTool({
        name: "search_entities",
        arguments: { queryText: "Person" },
      });
      const { entityHandle } = found.structuredContent.matches[0];
      const resolved = await client.callTool({
        name: "resolve_entity",
        arguments: {
          name: entityHandle.iri,
          ontologyId: entityHandle.ontologyId,
        },
      });
      expect(resolved.structuredContent.matches[0].entityHandle).toEqual(
        entityHandle,
      );
      const context = await client.callTool({
        name: "get_entity_context",
        arguments: { entityHandle, depth: 0 },
      });
      expect(context.structuredContent.context.entityIri).toBe(`${core}Person`);
    });

    await writeFile(activePath, `${active}\n`);
    await withDevelopment([], async (start) => {
      await expect(start()).rejects.toMatchObject({
        errorCode: "ONTOLOGY_DOCUMENT_REFUSED",
      });
    });
    await withDevelopment([`--ontology-file=${otherPath}`], async (start) => {
      const client = await start();
      const list = (
        await client.callTool({ name: "list_ontologies", arguments: {} })
      ).structuredContent;
      expect(list.ontologies.map(({ versionIri }) => versionIri)).toEqual([
        `${core}20260914`,
      ]);
    });
  });
}, 30000);
