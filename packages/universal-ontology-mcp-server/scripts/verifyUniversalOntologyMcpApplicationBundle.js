#!/usr/bin/env node

import { isDeepStrictEqual } from "node:util";
import * as nodeFileSystem from "node:fs/promises";
import { tmpdir } from "node:os";
import process from "node:process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { formatMcpVerificationFailure } from "./formatMcpVerificationFailure.js";

import { ONTOLOGY_QUERY_ARTIFACT_CHANNEL_NAME_VALUES } from "universal-ontology-query/artifacts";
import { readOntologyDocumentIdentity } from "universal-ontology-query/node";
import {
  GET_ENTITY_CONTEXT_TOOL_NAME,
  FIND_ENTITY_CONNECTIONS_TOOL_NAME,
  RESOLVE_ENTITY_TOOL_NAME,
  SEARCH_ENTITIES_TOOL_NAME,
  UNIVERSAL_ONTOLOGY_MCP_SERVER_INFO,
  UNIVERSAL_ONTOLOGY_MCP_PROTOCOL_REVISION as PINNED_MCP_PROTOCOL_VERSION,
} from "../src/universalOntologyMcpMetadata.js";

const REPOSITORY_ROOT_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../..",
);

const MCP_OPERATION_TIMEOUT_MILLISECONDS = 30_000;
const MCP_STDIO_MAXIMUM_MESSAGE_BYTES = 10 * 1024 * 1024;
const CAPTURED_STANDARD_ERROR_MAXIMUM_BYTES = 65_536;

const SUPPORTED_ONTOLOGY_QUERY_ARTIFACT_CHANNEL_NAMES = new Set(
  ONTOLOGY_QUERY_ARTIFACT_CHANNEL_NAME_VALUES,
);
const SUPPORTED_ONTOLOGY_QUERY_ARTIFACT_SOURCE_KINDS = new Set([
  "file_system",
  "ontology_document",
  "http",
]);
const EXPECTED_READINESS_ENTITY_IRI =
  "https://haddenindustries.com/ontology/universal/core/Person";
const EXPECTED_MCP_TOOL_NAMES = Object.freeze([
  SEARCH_ENTITIES_TOOL_NAME,
  RESOLVE_ENTITY_TOOL_NAME,
  GET_ENTITY_CONTEXT_TOOL_NAME,
  FIND_ENTITY_CONNECTIONS_TOOL_NAME,
]);

function validateOntologyQueryArtifactChannelName(
  ontologyQueryArtifactChannelName,
) {
  if (
    !SUPPORTED_ONTOLOGY_QUERY_ARTIFACT_CHANNEL_NAMES.has(
      ontologyQueryArtifactChannelName,
    )
  ) {
    throw new TypeError(
      'ontologyQueryArtifactChannelName must be "stable" or "development".',
    );
  }
}

function validateOntologyQueryArtifactSourceKind(
  ontologyQueryArtifactSourceKind,
) {
  if (
    !SUPPORTED_ONTOLOGY_QUERY_ARTIFACT_SOURCE_KINDS.has(
      ontologyQueryArtifactSourceKind,
    )
  ) {
    throw new TypeError("Unknown ontology verification source.");
  }
}

function createReadinessSearchArguments() {
  return {
    queryText: "Person",
    preferredLanguageTags: ["en", "en-GB"],
    maximumResultCount: 10,
    ontologyReleaseSelection: {
      selectionKind: "latest_stable_releases",
      ontologyArtifactFamilyIds: ["universal/core"],
    },
  };
}

function assertOntologyQueryReadiness(result) {
  if (
    result?.isError === true ||
    result?.structuredContent?.outcome !== "success" ||
    !Array.isArray(result.structuredContent.matches)
  ) {
    throw new Error(
      "Universal Ontology MCP query-readiness verification failed.",
    );
  }

  const matchingEntity = result.structuredContent.matches
    .map(({ ontologyEntity }) => ontologyEntity)
    .find(({ entityIri }) => entityIri === EXPECTED_READINESS_ENTITY_IRI);

  if (!matchingEntity) {
    throw new Error(
      "Universal Ontology MCP query-readiness verification did not return the expected entity.",
    );
  }

  return Object.freeze({
    matchedEntityIri: matchingEntity.entityIri,
    outcome: "success",
  });
}

async function verifyDirectCoreReadiness(client, captured) {
  async function call(name, args) {
    const result = await client.callTool(
      { name, arguments: args },
      { timeout: MCP_OPERATION_TIMEOUT_MILLISECONDS },
    );
    if (result.isError || !result.structuredContent)
      throw new Error("Direct ontology readiness failed at " + name);
    return result.structuredContent;
  }
  const search = await call("search_entities", {
    queryText: "Person",
    maximumResultCount: 10,
  });
  const hit = search.matches.find(
    (m) => m.entityHandle.iri === EXPECTED_READINESS_ENTITY_IRI,
  );
  if (!hit)
    throw new Error("The configured core ontology did not return Person.");
  const { entityHandle } = hit;
  const { ontologies } = await call("list_ontologies", {});
  const document = ontologies.find(
    ({ ontologyId }) => ontologyId === entityHandle.ontologyId,
  );
  const exact = await call("resolve_entity", {
    ontologyId: entityHandle.ontologyId,
    name: entityHandle.iri,
  });
  const card = await call("get_entity_context", {
    entityHandle,
    depth: 0,
    maximumResultBytes: 131072,
  });
  const connections = await call("find_entity_connections", {
    entityHandle,
    targetEntityHandle: entityHandle,
    depth: 0,
    maximumResultBytes: 131072,
  });
  if (
    !exact.matches.some((m) =>
      isDeepStrictEqual(m.entityHandle, entityHandle),
    ) ||
    !document ||
    card.context.entityIri !== entityHandle.iri ||
    card.snapshotRef?.rootSnapshotId !== captured.snapshotId ||
    connections.context.entityIri !== entityHandle.iri ||
    connections.status !== "paths_found" ||
    !connections.paths.some((path) => Array.isArray(path) && path.length === 0)
  )
    throw new Error("Direct ontology follow-up identity mismatch.");
  return {
    matchedEntityIri: entityHandle.iri,
    sourceSha256: captured.sourceSha256,
    versionIri: document.versionIri,
    ontologyIri: document.ontologyIri,
    outcome: "success",
  };
}

async function requireApplicationBundleFile(applicationBundlePath) {
  if (
    typeof applicationBundlePath !== "string" ||
    applicationBundlePath.length === 0
  ) {
    throw new TypeError(
      "applicationBundlePath must name an application bundle file.",
    );
  }

  const resolvedApplicationBundlePath = resolve(applicationBundlePath);
  let status;

  try {
    status = await nodeFileSystem.stat(resolvedApplicationBundlePath);
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw new Error(
        `Universal Ontology MCP application bundle is not a file: ${resolvedApplicationBundlePath}`,
        { cause: error },
      );
    }

    throw error;
  }

  if (!status.isFile()) {
    throw new Error(
      `Universal Ontology MCP application bundle is not a file: ${resolvedApplicationBundlePath}`,
    );
  }

  return resolvedApplicationBundlePath;
}

function createBoundedStandardErrorCapture(standardErrorStream) {
  let standardErrorBytes = Buffer.alloc(0);
  let exceededMaximum = false;

  standardErrorStream.on("data", (chunk) => {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const remainingByteCount = Math.max(
      0,
      CAPTURED_STANDARD_ERROR_MAXIMUM_BYTES - standardErrorBytes.byteLength,
    );

    if (bytes.byteLength > remainingByteCount) {
      exceededMaximum = true;
    }

    if (remainingByteCount > 0) {
      standardErrorBytes = Buffer.concat([
        standardErrorBytes,
        bytes.subarray(0, remainingByteCount),
      ]);
    }
  });

  return () => ({
    exceededMaximum,
    text: standardErrorBytes.toString("utf8"),
  });
}

function assertJsonLinesStandardError({ exceededMaximum, text }) {
  if (exceededMaximum) {
    throw new Error(
      "Universal Ontology MCP application bundle exceeded the stderr verification bound.",
    );
  }

  for (const line of text.split("\n").filter(Boolean)) {
    try {
      JSON.parse(line);
    } catch {
      throw new Error(
        "Universal Ontology MCP application bundle emitted a non-JSON stderr line.",
      );
    }
  }
}

/**
 * Verify the installed application's actual MCP interface through the official
 * v2 client. Callers may additionally require a real ontology query when they
 * are proving a configured installation is ready, rather than only proving the
 * data-free software bundle's identity and tool surface.
 */
export async function verifyUniversalOntologyMcpApplicationBundle({
  applicationBundlePath,
  ontologyQueryArtifactSourceKind = "http",
  ontologyQueryArtifactRootDirectoryPath,
  ontologyQueryArtifactChannelName,
  ontologyQueryArtifactBaseUrl,
  ontologyFile,
  ontologyRoot,
  verifyOntologyQueryReadiness = false,
} = {}) {
  validateOntologyQueryArtifactSourceKind(ontologyQueryArtifactSourceKind);
  if (
    ontologyQueryArtifactSourceKind !== "ontology_document" &&
    (ontologyFile !== undefined || ontologyRoot !== undefined)
  )
    throw new TypeError(
      "Direct file and root options require a direct ontology source.",
    );
  if (
    ontologyQueryArtifactSourceKind === "ontology_document" &&
    (ontologyQueryArtifactChannelName !== undefined ||
      ontologyQueryArtifactRootDirectoryPath !== undefined ||
      ontologyQueryArtifactBaseUrl !== undefined)
  )
    throw new TypeError("Direct verification cannot use an artifact source.");
  if (typeof verifyOntologyQueryReadiness !== "boolean") {
    throw new TypeError("verifyOntologyQueryReadiness must be a boolean.");
  }
  if (ontologyQueryArtifactSourceKind === "http") {
    ontologyQueryArtifactChannelName ??= "development";
    validateOntologyQueryArtifactChannelName(ontologyQueryArtifactChannelName);
  } else if (ontologyQueryArtifactSourceKind === "ontology_document") {
    if (
      ontologyRoot !== undefined &&
      (typeof ontologyRoot !== "string" ||
        !ontologyRoot.trim() ||
        ontologyRoot.trim() !== ontologyRoot)
    )
      throw new TypeError("Supply a nonempty ontology root.");
    if (
      typeof ontologyFile !== "string" ||
      !ontologyFile.trim() ||
      ontologyFile.trim() !== ontologyFile
    )
      throw new TypeError("A direct ontology file is required.");
  } else if (
    typeof ontologyQueryArtifactRootDirectoryPath !== "string" ||
    ontologyQueryArtifactRootDirectoryPath.length === 0
  ) {
    throw new TypeError(
      "ontologyQueryArtifactRootDirectoryPath must name the filesystem query-artifact root.",
    );
  }
  const resolvedApplicationBundlePath = await requireApplicationBundleFile(
    applicationBundlePath,
  );
  const verifierOwnedOntologyQueryArtifactCacheDirectoryPath =
    await nodeFileSystem.mkdtemp(
      join(
        tmpdir(),
        "universal-ontology-mcp-application-bundle-verifier-cache-",
      ),
    );
  let readCapturedStandardError;
  let client;
  let verificationFailure;
  let serverInfo;
  let toolNames;
  let queryReadiness;

  try {
    const direct = ontologyQueryArtifactSourceKind === "ontology_document";
    const capturedDocument =
      direct && verifyOntologyQueryReadiness
        ? await readOntologyDocumentIdentity(resolve(ontologyFile))
        : undefined;
    const ontologyQueryArtifactArguments =
      ontologyQueryArtifactSourceKind === "ontology_document"
        ? [
            "--ontology-file=" + resolve(ontologyFile),
            ...(ontologyRoot
              ? ["--ontology-root=" + resolve(ontologyRoot)]
              : []),
          ]
        : ontologyQueryArtifactSourceKind === "file_system"
          ? [
              "--query-artifact-source=file-system",
              `--query-artifact-root-directory=${resolve(ontologyQueryArtifactRootDirectoryPath)}`,
            ]
          : [
              "--query-artifact-source=http",
              `--artifact-channel=${ontologyQueryArtifactChannelName}`,
              ...(ontologyQueryArtifactBaseUrl === undefined
                ? []
                : [`--artifact-base-url=${ontologyQueryArtifactBaseUrl}`]),
              "--cache-directory",
              verifierOwnedOntologyQueryArtifactCacheDirectoryPath,
            ];
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [resolvedApplicationBundlePath, ...ontologyQueryArtifactArguments],
      cwd: REPOSITORY_ROOT_PATH,
      stderr: "pipe",
      maxBufferSize: MCP_STDIO_MAXIMUM_MESSAGE_BYTES,
    });
    readCapturedStandardError = createBoundedStandardErrorCapture(
      transport.stderr,
    );
    client = new Client(
      {
        name: "universal-ontology-mcp-application-bundle-verifier",
        version: "1.0.0",
      },
      {
        enforceStrictCapabilities: true,
        listMaxPages: 2,
        versionNegotiation: {
          mode: { pin: PINNED_MCP_PROTOCOL_VERSION },
        },
      },
    );

    await client.connect(transport, {
      timeout: MCP_OPERATION_TIMEOUT_MILLISECONDS,
      maxTotalTimeout: MCP_OPERATION_TIMEOUT_MILLISECONDS,
    });
    serverInfo = client.getServerVersion();

    if (!isDeepStrictEqual(serverInfo, UNIVERSAL_ONTOLOGY_MCP_SERVER_INFO)) {
      throw new Error(
        `Universal Ontology MCP server identity mismatch. Expected ${JSON.stringify(UNIVERSAL_ONTOLOGY_MCP_SERVER_INFO)}; received ${JSON.stringify(serverInfo)}.`,
      );
    }

    const toolList = await client.listTools(undefined, {
      cacheMode: "bypass",
      timeout: MCP_OPERATION_TIMEOUT_MILLISECONDS,
      maxTotalTimeout: MCP_OPERATION_TIMEOUT_MILLISECONDS,
    });
    toolNames = toolList.tools.map(({ name }) => name);

    const expectedTools = direct
      ? [
          "open_ontology",
          "list_ontologies",
          "close_ontology",
          ...EXPECTED_MCP_TOOL_NAMES,
        ]
      : EXPECTED_MCP_TOOL_NAMES;
    if (!isDeepStrictEqual(toolNames, expectedTools)) {
      throw new Error(
        `Universal Ontology MCP tool surface mismatch. Expected ${JSON.stringify(expectedTools)}; received ${JSON.stringify(toolNames)}.`,
      );
    }

    if (verifyOntologyQueryReadiness && direct) {
      queryReadiness = await verifyDirectCoreReadiness(
        client,
        capturedDocument,
      );
    } else if (verifyOntologyQueryReadiness) {
      const result = await client.callTool(
        {
          name: SEARCH_ENTITIES_TOOL_NAME,
          arguments: createReadinessSearchArguments(),
        },
        {
          timeout: MCP_OPERATION_TIMEOUT_MILLISECONDS,
          maxTotalTimeout: MCP_OPERATION_TIMEOUT_MILLISECONDS,
        },
      );
      queryReadiness = assertOntologyQueryReadiness(result);
    }
  } catch (error) {
    verificationFailure = error;
  } finally {
    if (client !== undefined) {
      try {
        await client.close();
      } catch (error) {
        verificationFailure ??= error;
      }
    }

    try {
      await nodeFileSystem.rm(
        verifierOwnedOntologyQueryArtifactCacheDirectoryPath,
        {
          recursive: true,
          force: true,
        },
      );
    } catch (error) {
      // Cache cleanup is part of verifier ownership, but it must not conceal a
      // more useful protocol, transport, or server verification failure.
      verificationFailure ??= error;
    }
  }

  if (verificationFailure !== undefined) {
    throw verificationFailure;
  }

  assertJsonLinesStandardError(readCapturedStandardError());
  return {
    ontologyQueryArtifactSourceKind,
    ...(ontologyQueryArtifactSourceKind === "http"
      ? { ontologyQueryArtifactChannelName }
      : {}),
    ...(queryReadiness === undefined ? {} : { queryReadiness }),
    serverInfo,
    toolNames,
  };
}

function parseCommandLineArguments(commandLineArguments) {
  let applicationBundlePath, ontologyFile, ontologyRoot;
  let ontologyQueryArtifactSourceKind = "http";
  let ontologyQueryArtifactRootDirectoryPath;
  let ontologyQueryArtifactChannelName;
  let ontologyQueryArtifactBaseUrl;
  let verifyOntologyQueryReadiness = false;
  const documentOptions = commandLineArguments.some((value) =>
    /^--ontology-(?:file|root)=/u.test(value),
  );
  const artifactOptions = commandLineArguments.some((value) =>
    /^--(?:query-artifact-|artifact-)/u.test(value),
  );
  if (
    (documentOptions && artifactOptions) ||
    commandLineArguments.filter(
      (value) =>
        value.startsWith("--ontology-file=") ||
        value.startsWith("--query-artifact-source="),
    ).length > 1
  )
    throw new TypeError("Choose one ontology source for verification.");

  for (let index = 0; index < commandLineArguments.length; index += 1) {
    const argument = commandLineArguments[index];

    if (argument === "--application-bundle") {
      applicationBundlePath = commandLineArguments[index + 1];
      index += 1;
    } else if (argument.startsWith("--query-artifact-source=")) {
      const sourceValue = argument.slice("--query-artifact-source=".length);
      ontologyQueryArtifactSourceKind =
        sourceValue === "file-system" ? "file_system" : sourceValue;
    } else if (argument.startsWith("--query-artifact-root-directory=")) {
      ontologyQueryArtifactRootDirectoryPath = argument.slice(
        "--query-artifact-root-directory=".length,
      );
    } else if (argument.startsWith("--artifact-channel=")) {
      ontologyQueryArtifactChannelName = argument.slice(
        "--artifact-channel=".length,
      );
    } else if (argument.startsWith("--artifact-base-url=")) {
      ontologyQueryArtifactBaseUrl = argument.slice(
        "--artifact-base-url=".length,
      );
    } else if (argument.startsWith("--ontology-file=")) {
      ontologyFile = argument.slice("--ontology-file=".length);
      ontologyQueryArtifactSourceKind = "ontology_document";
    } else if (argument.startsWith("--ontology-root=")) {
      ontologyRoot = argument.slice("--ontology-root=".length);
    } else if (argument === "--verify-query-readiness") {
      verifyOntologyQueryReadiness = true;
    } else {
      throw new TypeError(`Unknown verifier argument: ${argument}`);
    }
  }

  if (
    documentOptions &&
    (!ontologyFile ||
      commandLineArguments.filter((value) =>
        value.startsWith("--ontology-root="),
      ).length > 1)
  )
    throw new TypeError(
      "Direct verification requires one ontology file and at most one root.",
    );
  return {
    applicationBundlePath,
    ontologyFile,
    ontologyRoot,
    ontologyQueryArtifactSourceKind,
    ontologyQueryArtifactRootDirectoryPath,
    ontologyQueryArtifactChannelName,
    ontologyQueryArtifactBaseUrl,
    verifyOntologyQueryReadiness,
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  try {
    const verificationResult =
      await verifyUniversalOntologyMcpApplicationBundle(
        parseCommandLineArguments(process.argv.slice(2)),
      );
    process.stdout.write(`${JSON.stringify(verificationResult)}\n`);
  } catch (error) {
    process.stderr.write(
      `Universal Ontology MCP application-bundle verification failed: ${formatMcpVerificationFailure(error)}\n`,
    );
    process.exitCode = 1;
  }
}
