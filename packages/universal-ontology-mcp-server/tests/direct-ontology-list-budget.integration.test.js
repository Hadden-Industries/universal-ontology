import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { ONTOLOGY_AUTHORED_CONTENT_WARNING } from "../src/renderOntologyToolResultAsText.js";
import { readRepositoryActiveCore } from "../../../scripts/build/readRepositoryActiveCore.js";
import { verifyUniversalOntologyMcpApplicationBundle } from "../scripts/verifyUniversalOntologyMcpApplicationBundle.js";

const entry = fileURLToPath(
  new URL("../scripts/runUniversalOntologyMcpStdioServer.js", import.meta.url),
);
const repository = fileURLToPath(new URL("../../../", import.meta.url));
const byteLength = (value) => Buffer.byteLength(JSON.stringify(value), "utf8");
const warningPrefix = `${ONTOLOGY_AUTHORED_CONTENT_WARNING}\n`;
function readListText(result) {
  expect(result.content).toHaveLength(1);
  expect(result.content[0].type).toBe("text");
  expect(result.content[0].text.startsWith(warningPrefix)).toBe(true);
  return JSON.parse(result.content[0].text.slice(warningPrefix.length));
}

test("the wire lists eight valid multilingual views within its unchanged byte budget", async () => {
  const root = await mkdtemp(join(tmpdir(), "uo-list-budget-"));
  const client = new Client({ name: "list-budget-contract", version: "1" });
  const iris = Array.from(
    { length: 8 },
    (_, index) => `urn:list:${index}:${"界λ".repeat(245)}`,
  );
  const files = iris.map((_, index) => join(root, `view-${index}.ttl`));
  try {
    expect(iris.map((iri) => iri.length)).toEqual(Array(8).fill(501));
    await Promise.all(
      files.map((file, index) =>
        writeFile(
          file,
          `@prefix owl:<http://www.w3.org/2002/07/owl#>. <${iris[index]}> a owl:Ontology; owl:versionIRI <${iris[index]}/v>. <urn:Entity${index}> a owl:Class.`,
        ),
      ),
    );
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [entry, `--ontology-file=${files[0]}`, `--ontology-root=${root}`],
        stderr: "pipe",
      }),
    );
    const initial = await client.callTool({
      name: "list_ontologies",
      arguments: {},
    });
    expect(initial.isError).not.toBe(true);
    expect(initial.structuredContent.ontologies[0].ontologyIri).toBe(iris[0]);
    expect(readListText(initial)).toEqual(initial.structuredContent);
    const opened = [initial.structuredContent.ontologies[0]];
    for (const file of files.slice(1)) {
      const result = await client.callTool({
        name: "open_ontology",
        arguments: { path: file },
      });
      expect(result.isError).not.toBe(true);
      opened.push(result.structuredContent);
    }
    const metadata = {
      ontologies: opened.map(
        ({
          ontologyId,
          title,
          parsingMode,
          format,
          classCount,
          versionIri,
          ontologyIri,
          interpretation,
        }) => ({
          ontologyId,
          title,
          parsingMode,
          format,
          classCount,
          versionIri,
          ontologyIri,
          interpretation,
        }),
      ),
    };
    const verboseReply = {
      content: [
        {
          type: "text",
          text: `${ONTOLOGY_AUTHORED_CONTENT_WARNING}\n${JSON.stringify(metadata)}`,
        },
      ],
      structuredContent: metadata,
    };
    expect(byteLength(verboseReply)).toBeGreaterThan(32768);
    const listed = await client.callTool({
      name: "list_ontologies",
      arguments: {},
    });
    expect(listed.isError).not.toBe(true);
    expect(byteLength(listed)).toBeLessThanOrEqual(32768);
    expect(
      listed.structuredContent.ontologies.map((view) => view.ontologyIri),
    ).toEqual(iris);
    const handles = listed.structuredContent.ontologies.map(
      (view) => view.ontologyId,
    );
    expect(new Set(handles).size).toBe(8);
    expect(handles).toEqual(opened.map((view) => view.ontologyId));
    expect(readListText(listed)).toEqual({
      ontologies: handles.map((ontologyId) => ({ ontologyId })),
    });
    const ninth = join(root, "ninth.ttl");
    await writeFile(
      ninth,
      "@prefix owl:<http://www.w3.org/2002/07/owl#>. <urn:ninth> a owl:Ontology.",
    );
    const refused = await client.callTool({
      name: "open_ontology",
      arguments: { path: ninth },
    });
    expect(refused.structuredContent.error.errorCode).toBe(
      "DATASET_LIMIT_EXCEEDED",
    );
    const repeated = await client.callTool({
      name: "list_ontologies",
      arguments: {},
    });
    expect(repeated.isError).not.toBe(true);
    expect(repeated.structuredContent).toEqual(listed.structuredContent);
    const tools = await client.listTools();
    expect(
      tools.tools.find((tool) => tool.name === "list_ontologies").inputSchema
        .properties,
    ).not.toHaveProperty("maximumResultBytes");
  } finally {
    await client.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30000);

test("compact-list support preserves the native reviewed Core readiness proof", async () => {
  const selected = await readRepositoryActiveCore(repository);
  const result = await verifyUniversalOntologyMcpApplicationBundle({
    applicationBundlePath: entry,
    ontologyQueryArtifactSourceKind: "ontology_document",
    ontologyFile: join(repository, selected.relativePath),
    verifyOntologyQueryReadiness: true,
  });
  expect(result.queryReadiness).toMatchObject({
    matchedEntityIri:
      "https://haddenindustries.com/ontology/universal/core/Person",
    ontologyIri: selected.ontologyIri,
    versionIri: selected.activeVersionIri,
    sourceSha256: selected.digest.slice("sha256:".length),
    outcome: "success",
  });
}, 20000);
