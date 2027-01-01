import { createHash } from "node:crypto";
import * as nodeFileSystem from "node:fs/promises";
import { findPackageJSON } from "node:module";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { build } from "esbuild";
import {
  PUBLIC_PACKAGE_DIRECTORY_PATH,
  PUBLIC_PACKAGE_JSON_PATH,
  APPLICATION_BUNDLE_METADATA_PATH,
} from "./universalOntologyMcpPackageLayout.js";

const REPOSITORY_ROOT_PATH = fileURLToPath(
  new URL("../../../", import.meta.url),
);

const PUBLIC_PACKAGE_NOTICES_PATH = join(
  PUBLIC_PACKAGE_DIRECTORY_PATH,
  "THIRD_PARTY_NOTICES.md",
);
const APPLICATION_ENTRY_POINT_RELATIVE_PATH =
  "packages/universal-ontology-mcp-server/scripts/runPackagedUniversalOntologyMcpStdioServer.js";
const APPLICATION_ENTRY_POINT_PATH = join(
  REPOSITORY_ROOT_PATH,
  ...APPLICATION_ENTRY_POINT_RELATIVE_PATH.split("/"),
);
const APPLICATION_BUNDLE_RELATIVE_PATH =
  "packages/universal-ontology-mcp-server/dist/universal-ontology-mcp-server.mjs";
const APPLICATION_BUNDLE_PATH = join(
  REPOSITORY_ROOT_PATH,
  ...APPLICATION_BUNDLE_RELATIVE_PATH.split("/"),
);

const APPLICATION_BUNDLE_CANDIDATE_DIRECTORY_NAME_PREFIX =
  ".universal-ontology-mcp-application-bundle-candidate-";
const ALLOWED_REPOSITORY_INPUT_PREFIXES = Object.freeze([
  "packages/universal-ontology-mcp-server/src/",
  "packages/universal-ontology-query/src/",
  "packages/universal-ontology-projection-policy/src/",
]);
const ALLOWED_REPOSITORY_INPUT_PATHS = new Set([
  APPLICATION_ENTRY_POINT_RELATIVE_PATH,
  "packages/universal-ontology-mcp-server/package.json",
  "packages/universal-ontology-projection-policy/data/field-property-history.v1.json",
]);
const ALLOWED_DIRECT_BUNDLED_COMPONENT_NAMES = new Set([
  "@modelcontextprotocol/core",
  "@modelcontextprotocol/server",
  "@opentelemetry/api",
  "zod",
  "oxigraph",
  "@hyperjump/uri",
  "@rdfjs/data-model",
  "@rdfjs/dataset",
  "@rubensworks/saxes",
  "@xmldom/xmldom",
  "abort-controller",
  "bcp-47",
  "event-target-shim",
  "is-alphabetical",
  "is-alphanumerical",
  "is-decimal",
  "n3",
  "owlapi",
  "process",
  "rdf-data-factory",
  "rdfxml-streaming-parser",
  "readable-stream",
  "relative-to-absolute-iri",
  "safe-buffer",
  "string_decoder",
  "validate-iri",
  "xmlchars",
]);
const COMPONENT_NOTICE_FILES = {
  owlapi: ["LICENSE", "NOTICE", "LICENSES/Apache-2.0.txt"],
  "@rdfjs/data-model": ["LICENSE.md"],
  "@rdfjs/dataset": ["LICENSE.md"],
  "bcp-47": ["license"],
  "is-alphabetical": ["license"],
  "is-alphanumerical": ["license"],
  "is-decimal": ["license"],
  n3: ["LICENSE.md"],
  "rdf-data-factory": ["LICENSE.txt"],
  "rdfxml-streaming-parser": ["LICENSE.txt"],
  "relative-to-absolute-iri": ["LICENSE.txt"],
  "validate-iri": ["LICENSE.txt"],
};
// The published MCP server artifact is itself prebundled. esbuild attributes
// these validators to @modelcontextprotocol/server in its metafile. These
// records therefore describe the source-region identities in that official
// artifact, rather than unrelated versions installed for this build toolchain.
const PREBUNDLED_SERVER_COMPONENTS = Object.freeze([
  Object.freeze({
    name: "ajv",
    version: "8.18.0",
    license: "MIT",
    packageStoreEntryName: "ajv@8.18.0",
  }),
  Object.freeze({
    name: "ajv-formats",
    version: "3.0.1",
    license: "MIT",
    packageStoreEntryName: "ajv-formats@3.0.1_ajv@8.18.0",
  }),
  Object.freeze({
    name: "fast-deep-equal",
    version: "3.1.3",
    license: "MIT",
    packageStoreEntryName: "fast-deep-equal@3.1.3",
  }),
  Object.freeze({
    name: "fast-uri",
    version: "3.1.9",
    license: "BSD-3-Clause",
    packageStoreEntryName: "fast-uri@3.1.9",
  }),
  Object.freeze({
    name: "json-schema-traverse",
    version: "1.0.0",
    license: "MIT",
    packageStoreEntryName: "json-schema-traverse@1.0.0",
  }),
]);
const MCP_SERVER_AJV_PROVIDER_INPUT_PATTERN = /^dist\/ajvProvider-[^/]+\.mjs$/u;
const ALLOWED_NETWORK_ORIGINS = new Set([
  "http://json-schema.org",
  "http://purl.org",
  "http://www.w3.org",
  "https://github.com",
  "https://haddenindustries.com",
  "https://json-schema.org",
  "https://opensource.org",
  "https://raw.githubusercontent.com",
]);
const APPROVED_AJV_DYNAMIC_FUNCTION_CONSTRUCTOR =
  "new Function(`${names_1.default.self}`, `${names_1.default.scope}`, sourceCode)(this, this.scope.get())";

function normalizeRelativePath(path) {
  return path.split(sep).join("/");
}

function calculateSha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function readJsonDocument(path) {
  return JSON.parse(await nodeFileSystem.readFile(path, "utf8"));
}

function getNodeModulesPackageName(inputPath) {
  const normalizedPath = normalizeRelativePath(inputPath);
  const nodeModulesMarker = "node_modules/";
  const markerIndex = normalizedPath.lastIndexOf(nodeModulesMarker);

  if (markerIndex < 0) {
    return null;
  }

  const pathAfterNodeModules = normalizedPath.slice(
    markerIndex + nodeModulesMarker.length,
  );
  const [firstSegment, secondSegment] = pathAfterNodeModules.split("/");

  if (!firstSegment) {
    return null;
  }

  return firstSegment.startsWith("@")
    ? `${firstSegment}/${secondSegment ?? ""}`
    : firstSegment;
}

async function collectAndValidateBundledPackageInputs(metafile) {
  const bundledPackages = new Map();

  for (const inputPath of Object.keys(metafile.inputs)) {
    const normalizedInputPath = normalizeRelativePath(inputPath);
    const packageName = getNodeModulesPackageName(normalizedInputPath);

    if (packageName) {
      if (!ALLOWED_DIRECT_BUNDLED_COMPONENT_NAMES.has(packageName)) {
        throw new Error(
          `Application bundle contains an unapproved runtime package: ${packageName}`,
        );
      }

      // Resolve the root manifest from the actual bundled module. A bare
      // self-reference uses Node's package resolution even when exports hide
      // package.json or a nested subdirectory declares its own package scope.
      const absoluteInputPath = await nodeFileSystem.realpath(
        resolve(REPOSITORY_ROOT_PATH, inputPath),
      );
      const resolvedManifestPath = findPackageJSON(
        packageName,
        pathToFileURL(absoluteInputPath),
      );
      if (!resolvedManifestPath) {
        throw new Error(
          `Bundled package manifest is missing for ${packageName}.`,
        );
      }
      const packageJsonPath =
        await nodeFileSystem.realpath(resolvedManifestPath);
      const packageRelativeInputPath = relative(
        dirname(packageJsonPath),
        absoluteInputPath,
      );
      if (
        packageRelativeInputPath === ".." ||
        packageRelativeInputPath.startsWith(`..${sep}`) ||
        isAbsolute(packageRelativeInputPath)
      ) {
        throw new Error(
          `Bundled input does not belong to its resolved package: ${inputPath}`,
        );
      }
      const existingPackage = bundledPackages.get(packageJsonPath);
      const bundledPackage = existingPackage ?? {
        name: packageName,
        packageJsonPath,
        inputs: [],
      };
      bundledPackage.inputs.push({
        absolutePath: absoluteInputPath,
        relativePath: normalizeRelativePath(packageRelativeInputPath),
      });
      bundledPackages.set(packageJsonPath, bundledPackage);
      continue;
    }

    const repositoryInputIsAllowed =
      ALLOWED_REPOSITORY_INPUT_PATHS.has(normalizedInputPath) ||
      ALLOWED_REPOSITORY_INPUT_PREFIXES.some((prefix) =>
        normalizedInputPath.startsWith(prefix),
      );

    if (!repositoryInputIsAllowed) {
      throw new Error(
        `Application bundle contains an unapproved repository input: ${normalizedInputPath}`,
      );
    }
  }

  return [...bundledPackages.values()].sort(({ name: left }, { name: right }) =>
    left.localeCompare(right),
  );
}

async function readBundledComponents(bundledPackages) {
  const components = await Promise.all(
    bundledPackages.map(async ({ name, packageJsonPath }) => {
      const packageMetadata = await readJsonDocument(packageJsonPath);

      if (
        packageMetadata.name !==
          (name === "owlapi" ? "@hadden-industries/owlapi" : name) ||
        typeof packageMetadata.version !== "string" ||
        typeof packageMetadata.license !== "string"
      ) {
        throw new Error(
          `Bundled component metadata is incomplete for ${name}.`,
        );
      }

      return Object.freeze({
        name: packageMetadata.name,
        version: packageMetadata.version,
        license: packageMetadata.license,
      });
    }),
  );
  const componentsByName = new Map();
  for (const component of components) {
    const preceding = componentsByName.get(component.name);
    if (
      preceding &&
      (preceding.version !== component.version ||
        preceding.license !== component.license)
    ) {
      throw new Error(
        `Bundled installations disagree on component identity for ${component.name}.`,
      );
    }
    componentsByName.set(component.name, component);
  }
  return [...componentsByName.values()];
}

async function readAndValidatePrebundledServerComponents(bundledPackages) {
  const ajvProviderInputs = bundledPackages
    .flatMap(({ name, inputs }) =>
      name === "@modelcontextprotocol/server" ? inputs : [],
    )
    .filter(({ relativePath }) =>
      MCP_SERVER_AJV_PROVIDER_INPUT_PATTERN.test(relativePath),
    );

  if (ajvProviderInputs.length !== 1) {
    throw new Error(
      "Application bundle must contain exactly one official MCP server AJV provider input.",
    );
  }

  const ajvProviderSourceText = await nodeFileSystem.readFile(
    ajvProviderInputs[0].absolutePath,
    "utf8",
  );
  const sourceRegionIdentityPattern =
    /\/\/#region [^\r\n]*\/\.pnpm\/([^/\r\n]+)\/node_modules\/((?:@[^/\r\n]+\/)?[^/\r\n]+)\//gu;
  const discoveredSourceRegionIdentities = new Set(
    [...ajvProviderSourceText.matchAll(sourceRegionIdentityPattern)].map(
      ([, packageStoreEntryName, packageName]) =>
        `${packageStoreEntryName}|${packageName}`,
    ),
  );
  const expectedSourceRegionIdentities = new Set(
    PREBUNDLED_SERVER_COMPONENTS.map(
      ({ name, packageStoreEntryName }) => `${packageStoreEntryName}|${name}`,
    ),
  );
  const missingSourceRegionIdentities = [
    ...expectedSourceRegionIdentities,
  ].filter((identity) => !discoveredSourceRegionIdentities.has(identity));
  const unexpectedSourceRegionIdentities = [
    ...discoveredSourceRegionIdentities,
  ].filter((identity) => !expectedSourceRegionIdentities.has(identity));

  if (
    missingSourceRegionIdentities.length > 0 ||
    unexpectedSourceRegionIdentities.length > 0
  ) {
    throw new Error(
      `Official MCP server AJV provider component identities changed (missing: ${missingSourceRegionIdentities.join(", ") || "none"}; unexpected: ${unexpectedSourceRegionIdentities.join(", ") || "none"}).`,
    );
  }

  return PREBUNDLED_SERVER_COMPONENTS.map(({ name, version, license }) =>
    Object.freeze({ name, version, license }),
  );
}

function createMcpPackageVersionProjectionPlugin(mcpPackageVersion) {
  return {
    name: "mcp-package-version-projection",
    setup(buildContext) {
      // esbuild's filter syntax is RE2-compatible and therefore must not use
      // JavaScript-only regular-expression flags such as `u`.
      buildContext.onLoad({ filter: /package\.json$/ }, (arguments_) => {
        if (resolve(arguments_.path) !== resolve(PUBLIC_PACKAGE_JSON_PATH)) {
          return null;
        }

        // Runtime metadata needs only the version. Projecting that single
        // property prevents scripts and build dependencies from leaking into
        // the distributable application while retaining package.json as the
        // one authoritative version source.
        return {
          contents: `${JSON.stringify({ version: mcpPackageVersion })}\n`,
          loader: "json",
        };
      });
    },
  };
}

async function readEmbeddedOwlApiComponents(bundledPackages, notices) {
  const owlApi = bundledPackages.find(({ name }) => name === "owlapi");
  const provider = owlApi?.inputs.find(
    ({ relativePath }) =>
      relativePath === "internal/parsing/jsonld/provider/jsonld.js",
  );
  if (!provider) throw new Error("Expected bundled OwlAPI provider is absent.");
  const directory = dirname(provider.absolutePath);
  const manifest = await nodeFileSystem.readFile(
    join(directory, "build-manifest.json"),
  );
  // The installed manifest fixes component identities and all licence paths.
  if (
    calculateSha256(manifest) !==
    "4700970722ac7dfb1f39de93680b067a607554463b0120382818e527717b9ede"
  )
    throw new Error("OwlAPI provider inventory changed.");
  const { output, bundledPackages: embedded } = JSON.parse(manifest);
  if (
    calculateSha256(await nodeFileSystem.readFile(provider.absolutePath)) !==
    output.sha256
  )
    throw new Error("OwlAPI provider differs from its inventory.");
  for (const component of embedded) {
    for (const notice of component.notices) {
      const bytes = await nodeFileSystem.readFile(join(directory, notice.path));
      if (
        calculateSha256(bytes) !== notice.sha256 ||
        !notices.includes(
          bytes.toString("utf8").replaceAll("\r\n", "\n").trimEnd(),
        )
      ) {
        throw new Error(
          `Embedded OwlAPI component notice missing or changed for ${component.name}.`,
        );
      }
    }
  }
  return embedded.map(({ name, version, license }) => ({
    name,
    version,
    license,
  }));
}

async function assertNoticesCoverBundledComponents(
  noticesText,
  bundledComponents,
  bundledPackages,
) {
  for (const component of bundledComponents) {
    const componentHeading = `## ${component.name} ${component.version}`;
    const licenseDeclaration = `License: ${component.license}`;

    if (
      !noticesText.includes(componentHeading) ||
      !noticesText.includes(licenseDeclaration)
    ) {
      throw new Error(
        `THIRD_PARTY_NOTICES.md does not identify ${component.name}@${component.version} under ${component.license}.`,
      );
    }
  }
  const normalizedNotices = noticesText.replaceAll("\r\n", "\n");
  for (const { name, packageJsonPath } of bundledPackages) {
    if (name === "@rubensworks/saxes") {
      // This published npm tarball omits LICENSE. Verify the vendored text
      // from its gitHead without fetching any network resources at build time.
      const section = normalizedNotices
        .split("## @rubensworks/saxes 6.0.1\n")[1]
        ?.split("\n## ")[0];
      const text = section?.match(/^(`{3,})text\n([\s\S]*?)\n\1$/mu)?.[2];
      if (
        !text ||
        createHash("sha256").update(text).digest("hex") !==
          "29f03bc214f25a56e480a01a6c54e227e5327904f000944ada35e5f361a389ce"
      )
        throw new Error(
          "THIRD_PARTY_NOTICES.md omits the upstream saxes LICENSE.",
        );
      continue;
    }
    const files =
      name === "oxigraph"
        ? [
            join(
              PUBLIC_PACKAGE_DIRECTORY_PATH,
              "third-party",
              "oxigraph",
              "LICENSE-MIT",
            ),
          ]
        : (COMPONENT_NOTICE_FILES[name] ?? ["LICENSE"]).map((file) =>
            join(dirname(packageJsonPath), file),
          );
    for (const file of files) {
      const text = await nodeFileSystem.readFile(file, "utf8");
      if (
        !normalizedNotices.includes(text.replaceAll("\r\n", "\n").trimEnd())
      ) {
        throw new Error(
          `THIRD_PARTY_NOTICES.md omits the complete published ${basename(file)} for ${name}.`,
        );
      }
    }
  }
}

function assertBundleContainsOnlyAllowedNetworkOrigins(bundleText) {
  const networkOriginPattern = /https?:\/\/[A-Za-z0-9._:-]+/gu;

  // These complete quoted vocabulary literals describe authored positions.
  const inspectedText = bundleText
    .replace('"https://schema.org/position": "Position"', "")
    .replace('"http://schema.org/position": "Position"', "");
  for (const match of inspectedText.matchAll(networkOriginPattern)) {
    const origin = new URL(match[0]).origin;

    if (!ALLOWED_NETWORK_ORIGINS.has(origin)) {
      throw new Error(
        `Application bundle contains an unexpected network origin: ${origin}`,
      );
    }
  }
}

// Record complete emitted lines, including their multiplicity and surrounding
// expressions. This admits reviewed vocabulary, documentation and parser tables
// while detecting an added occurrence even when it repeats an existing URL.
function assertQualifiedWorker(workerText) {
  const lines = workerText.split(/\r?\n/u);
  const expressions = lines
    .filter((line) => /https?:\/\/[A-Za-z0-9._:-]+/u.test(line))
    .map((line) => line.trim())
    .sort();
  // The evidence projection uses three literal SKOS/RDFS annotation IRIs.
  // The direct reader derives the version prefix from the matched namespace.
  // Reviewed startup identity adds rdf:type, owl:Ontology and owl:versionIRI
  // as local RDF term expressions; the qualified inventory contains 235 lines.
  if (
    calculateSha256(expressions.join("\n")) !==
    "274001ddba1bf1a89d11d84645f132acf8c014fcf269bd8d60427a2560e826c9"
  )
    throw new Error(
      "Parser worker URL expressions differ from the qualified inventory.",
    );
  const fallback = 'callback = new Function("" + callback);';
  const end = workerText.indexOf(fallback),
    start = workerText.lastIndexOf("require_setImmediate =", end);
  if (
    start < 0 ||
    end < 0 ||
    calculateSha256(workerText.slice(start, end + fallback.length)) !==
      "e303f089ea307f97f27b6c31f5bd5faa9eacdfed4e28c248523ad4c7ed1fbd31"
  )
    throw new Error(
      "Parser worker setimmediate fallback differs from the qualified native guard.",
    );
  // These are a JSDoc type, RDF/JS sink method declarations and a method call.
  const remaining = workerText
    .replace(fallback, "")
    .replace(
      '/** @param {import("../model/owlDocumentFormat.js").OWLDocumentFormat} format */',
      "",
    )
    .replaceAll(/^ {6}import\(stream\) \{$/gmu, "")
    .replace("return this.filtered.import(stream);", "");
  if (/\beval\s*\(|\bnew\s+Function\s*\(|\bimport\s*\(/u.test(remaining))
    throw new Error(
      "Parser worker contains unexpected dynamic code or a runtime import.",
    );
  assertNoForbiddenBuildContent(workerText);
}
function assertNoForbiddenBuildContent(bundleText) {
  const normalizedRepositoryRoot = normalizeRelativePath(
    resolve(REPOSITORY_ROOT_PATH),
  );
  for (const { name, pattern } of [
    { name: "AWS access key", pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/u },
    { name: "GitHub token", pattern: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/u },
  ]) {
    if (pattern.test(bundleText))
      throw new Error("Application bundle contains forbidden " + name + ".");
  }
  const forbiddenTextFragments = [
    normalizedRepositoryRoot,
    resolve(REPOSITORY_ROOT_PATH),
    "extended/universal-extended.owl",
    "reference-data/reference-data.owl",
    "tests/fixtures/ontology-query",
    "packages/universal-ontology-mcp-server/tests/",
    "packages/universal-ontology-query/tests/",
    "packages/universal-ontology-projection-policy/tests/",
    "sourceMappingURL=",
    "sourcesContent",
    "-----BEGIN PRIVATE KEY-----",
  ];

  for (const forbiddenTextFragment of forbiddenTextFragments) {
    if (bundleText.includes(forbiddenTextFragment)) {
      throw new Error(
        `Application bundle contains forbidden build or source content: ${forbiddenTextFragment}`,
      );
    }
  }
}

function assertBundleExcludesForbiddenContent(bundleBytes) {
  const bundleText = bundleBytes.toString("utf8");
  assertNoForbiddenBuildContent(bundleText);
  const approvedAjvConstructorIndex = bundleText.indexOf(
    APPROVED_AJV_DYNAMIC_FUNCTION_CONSTRUCTOR,
  );

  if (
    approvedAjvConstructorIndex < 0 ||
    approvedAjvConstructorIndex !==
      bundleText.lastIndexOf(APPROVED_AJV_DYNAMIC_FUNCTION_CONSTRUCTOR)
  ) {
    throw new Error(
      "Application bundle must contain exactly one pinned AJV schema compiler constructor.",
    );
  }

  // The official Node MCP validator uses AJV's code generator. With AJV and
  // esbuild pinned, this one byte-exact constructor is deliberate; remove it
  // before applying the general dynamic-code prohibition to the rest.
  const bundleTextWithoutApprovedAjvConstructor = bundleText.replace(
    APPROVED_AJV_DYNAMIC_FUNCTION_CONSTRUCTOR,
    "",
  );
  const forbiddenPatterns = [
    { name: "dynamic eval", pattern: /\beval\s*\(/u },
    { name: "dynamic function constructor", pattern: /\bnew\s+Function\s*\(/u },
    { name: "runtime dynamic import", pattern: /\bimport\s*\(/u },
  ];

  for (const { name, pattern } of forbiddenPatterns) {
    if (pattern.test(bundleTextWithoutApprovedAjvConstructor)) {
      throw new Error(`Application bundle contains forbidden ${name}.`);
    }
  }

  assertBundleContainsOnlyAllowedNetworkOrigins(bundleText);
}

function assertOwnedOutputPath(path, expectedParentPath) {
  const relativePath = relative(resolve(expectedParentPath), resolve(path));

  if (
    relativePath === "" ||
    relativePath.startsWith(`..${sep}`) ||
    relativePath === ".." ||
    isAbsolute(relativePath)
  ) {
    throw new Error("Distribution output escaped its owned directory.");
  }
}

async function assertDirectoryPathHasNoSymbolicLinkComponents(
  directoryPath,
  repositoryRootPath,
) {
  const resolvedRepositoryRootPath = resolve(repositoryRootPath);
  const resolvedDirectoryPath = resolve(directoryPath);
  const repositoryRelativeDirectoryPath = relative(
    resolvedRepositoryRootPath,
    resolvedDirectoryPath,
  );

  if (
    repositoryRelativeDirectoryPath === "" ||
    repositoryRelativeDirectoryPath.startsWith(`..${sep}`) ||
    repositoryRelativeDirectoryPath === ".." ||
    isAbsolute(repositoryRelativeDirectoryPath)
  ) {
    throw new Error("Distribution directory escaped the repository.");
  }

  let inspectedPath = resolvedRepositoryRootPath;

  for (const pathComponent of repositoryRelativeDirectoryPath.split(sep)) {
    inspectedPath = join(inspectedPath, pathComponent);
    // lstat is the authoritative distinction here: stat/realpath deliberately
    // follow symbolic links and Windows directory junctions, which is exactly
    // what destructive package-output cleanup must refuse to do.
    const status = await nodeFileSystem.lstat(inspectedPath);

    if (status.isSymbolicLink()) {
      throw new Error(
        `Distribution directory contains a symbolic link or junction: ${inspectedPath}`,
      );
    }

    if (!status.isDirectory()) {
      throw new Error(
        `Distribution directory component is not a directory: ${inspectedPath}`,
      );
    }
  }

  // The component walk rejects links directly. This canonical containment
  // check provides a second platform-authoritative guard against an unusual
  // filesystem redirect that lstat does not classify as a symbolic link.
  const [canonicalRepositoryRootPath, canonicalDirectoryPath] =
    await Promise.all([
      nodeFileSystem.realpath(resolvedRepositoryRootPath),
      nodeFileSystem.realpath(resolvedDirectoryPath),
    ]);
  const canonicalRepositoryRelativeDirectoryPath = relative(
    canonicalRepositoryRootPath,
    canonicalDirectoryPath,
  );

  if (
    canonicalRepositoryRelativeDirectoryPath === "" ||
    canonicalRepositoryRelativeDirectoryPath.startsWith(`..${sep}`) ||
    canonicalRepositoryRelativeDirectoryPath === ".." ||
    isAbsolute(canonicalRepositoryRelativeDirectoryPath)
  ) {
    throw new Error(
      "Distribution directory resolves outside the repository through a symbolic link or junction.",
    );
  }
}

async function synchronizeFileContents(path) {
  const fileHandle = await nodeFileSystem.open(path, "r+");

  try {
    await fileHandle.sync();
  } finally {
    await fileHandle.close();
  }
}

async function writeUtf8FileAndSynchronize(path, contents, mode) {
  const fileHandle = await nodeFileSystem.open(path, "wx", mode);

  try {
    await fileHandle.writeFile(contents, "utf8");
    await fileHandle.sync();
  } finally {
    await fileHandle.close();
  }
}

export async function removeUnexpectedPublicPackageDistributionEntries(
  publicPackageDistributionPath,
  repositoryRootPath = REPOSITORY_ROOT_PATH,
) {
  await assertDirectoryPathHasNoSymbolicLinkComponents(
    publicPackageDistributionPath,
    repositoryRootPath,
  );
  const applicationBundleFileName = basename(APPLICATION_BUNDLE_PATH);
  const entries = await nodeFileSystem.readdir(publicPackageDistributionPath, {
    withFileTypes: true,
  });

  for (const { name } of entries) {
    if (
      [
        applicationBundleFileName,
        "ontologyStoreWorker.cjs",
        "node_bg.wasm",
      ].includes(name)
    ) {
      continue;
    }

    // Revalidate the parent at each destructive boundary. Node intentionally
    // owns traversal and removal semantics; this repository check contributes
    // only the containment invariant Node cannot infer from the path string.
    await assertDirectoryPathHasNoSymbolicLinkComponents(
      publicPackageDistributionPath,
      repositoryRootPath,
    );
    await nodeFileSystem.rm(join(publicPackageDistributionPath, name), {
      recursive: true,
      force: true,
    });
  }
}

/**
 * Build the one canonical, dependency-bundled MCP application used by every
 * distribution format. The function is intentionally deterministic: no clock,
 * temporary path, host name, or Git state enters the emitted bytes or metadata.
 */
export async function buildUniversalOntologyMcpApplicationBundle() {
  const [publicPackage, noticesText] = await Promise.all([
    readJsonDocument(PUBLIC_PACKAGE_JSON_PATH),
    nodeFileSystem.readFile(PUBLIC_PACKAGE_NOTICES_PATH, "utf8"),
  ]);
  if (
    typeof publicPackage.version !== "string" ||
    publicPackage.version === ""
  ) {
    throw new Error("The public MCP package must declare its version.");
  }
  const publicPackageDistPath = join(PUBLIC_PACKAGE_DIRECTORY_PATH, "dist");
  assertOwnedOutputPath(APPLICATION_BUNDLE_PATH, publicPackageDistPath);
  assertOwnedOutputPath(
    APPLICATION_BUNDLE_METADATA_PATH,
    join(REPOSITORY_ROOT_PATH, "dist", "release-work"),
  );
  await Promise.all([
    nodeFileSystem.mkdir(dirname(APPLICATION_BUNDLE_PATH), { recursive: true }),
    nodeFileSystem.mkdir(dirname(APPLICATION_BUNDLE_METADATA_PATH), {
      recursive: true,
    }),
  ]);
  await Promise.all([
    assertDirectoryPathHasNoSymbolicLinkComponents(
      publicPackageDistPath,
      REPOSITORY_ROOT_PATH,
    ),
    assertDirectoryPathHasNoSymbolicLinkComponents(
      dirname(APPLICATION_BUNDLE_METADATA_PATH),
      REPOSITORY_ROOT_PATH,
    ),
  ]);
  const candidateDirectoryPath = await nodeFileSystem.mkdtemp(
    join(
      dirname(APPLICATION_BUNDLE_METADATA_PATH),
      APPLICATION_BUNDLE_CANDIDATE_DIRECTORY_NAME_PREFIX,
    ),
  );
  const applicationBundleCandidatePath = join(
    candidateDirectoryPath,
    basename(APPLICATION_BUNDLE_PATH),
  );
  const applicationBundleMetadataCandidatePath = join(
    candidateDirectoryPath,
    basename(APPLICATION_BUNDLE_METADATA_PATH),
  );

  try {
    const buildResult = await build({
      absWorkingDir: REPOSITORY_ROOT_PATH,
      // An absolute entry point avoids drive-relative resolution ambiguity in
      // esbuild's native Windows service while absWorkingDir keeps metafile
      // input names stable and repository-relative on every host. A unique
      // candidate path prevents concurrent builders from deleting or partially
      // rewriting the application bundle another verifier is already using.
      entryPoints: [APPLICATION_ENTRY_POINT_PATH],
      outfile: applicationBundleCandidatePath,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node24",
      minify: false,
      treeShaking: true,
      legalComments: "eof",
      metafile: true,
      sourcemap: false,
      charset: "utf8",
      logLevel: "silent",
      plugins: [createMcpPackageVersionProjectionPlugin(publicPackage.version)],
    });
    const workerCandidatePath = join(
      candidateDirectoryPath,
      "ontologyStoreWorker.cjs",
    );
    const workerBuild = await build({
      absWorkingDir: REPOSITORY_ROOT_PATH,
      entryPoints: [
        join(
          REPOSITORY_ROOT_PATH,
          "packages/universal-ontology-query/src/ontologyStoreWorker.cjs",
        ),
      ],
      outfile: workerCandidatePath,
      bundle: true,
      platform: "node",
      format: "cjs",
      target: "node24",
      metafile: true,
      sourcemap: false,
      legalComments: "eof",
      logLevel: "silent",
    });
    const combinedMetafile = {
      inputs: {
        ...buildResult.metafile.inputs,
        ...workerBuild.metafile.inputs,
      },
    };
    const bundledPackages =
      await collectAndValidateBundledPackageInputs(combinedMetafile);
    const oxigraphPackage = bundledPackages.find(
      (component) => component.name === "oxigraph",
    );
    const wasmBytes = await nodeFileSystem.readFile(
      join(dirname(oxigraphPackage.packageJsonPath), "node_bg.wasm"),
    );
    if (
      calculateSha256(wasmBytes) !==
      "2757d3856a529d9fa48301604b429b13766a19ec57f0e5db83fd74b1b9f935aa"
    )
      throw new Error(
        "Oxigraph WASM differs from the qualified 0.5.14 artifact.",
      );
    await nodeFileSystem.writeFile(
      join(candidateDirectoryPath, "node_bg.wasm"),
      wasmBytes,
    );
    const [directBundledComponents, prebundledServerComponents] =
      await Promise.all([
        readBundledComponents(bundledPackages),
        readAndValidatePrebundledServerComponents(bundledPackages),
      ]);
    const bundledComponents = [
      ...directBundledComponents,
      ...prebundledServerComponents,
      ...(await readEmbeddedOwlApiComponents(
        bundledPackages,
        noticesText.replaceAll("\r\n", "\n"),
      )),
    ].sort(({ name: leftName }, { name: rightName }) =>
      leftName.localeCompare(rightName),
    );
    await assertNoticesCoverBundledComponents(
      noticesText,
      bundledComponents,
      bundledPackages,
    );
    const bundleBytes = await nodeFileSystem.readFile(
      applicationBundleCandidatePath,
    );
    assertBundleExcludesForbiddenContent(bundleBytes);
    assertQualifiedWorker(
      await nodeFileSystem.readFile(workerCandidatePath, "utf8"),
    );

    if (process.platform !== "win32") {
      await nodeFileSystem.chmod(applicationBundleCandidatePath, 0o755);
    }

    await synchronizeFileContents(applicationBundleCandidatePath);
    const metadata = Object.freeze({
      applicationBundleMetadataFormatVersion: 1,
      packageName: publicPackage.name,
      packageVersion: publicPackage.version,
      bundleRelativePath: APPLICATION_BUNDLE_RELATIVE_PATH,
      bundleByteLength: bundleBytes.byteLength,
      bundleSha256: calculateSha256(bundleBytes),
      runtimeAssets: await Promise.all(
        ["ontologyStoreWorker.cjs", "node_bg.wasm"].map(async (name) => {
          const bytes = await nodeFileSystem.readFile(
            join(candidateDirectoryPath, name),
          );
          return {
            relativePath: name,
            byteLength: bytes.length,
            sha256: calculateSha256(bytes),
          };
        }),
      ),
      approvedDynamicCodeGeneration: [
        {
          componentName: "ajv",
          componentVersion: "8.18.0",
          occurrenceCount: 1,
          purpose: "Compile MCP JSON Schemas into validation functions",
        },
        {
          componentName: "setimmediate",
          componentVersion: "1.0.5",
          occurrenceCount: 1,
          purpose:
            "Embedded legacy string-callback fallback skipped by native Node setImmediate",
        },
      ],
      bundledComponents,
      bundledInputPaths: Object.keys(combinedMetafile.inputs)
        .map(normalizeRelativePath)
        .sort((left, right) => left.localeCompare(right)),
    });
    await writeUtf8FileAndSynchronize(
      applicationBundleMetadataCandidatePath,
      `${JSON.stringify(metadata, null, 2)}\n`,
      0o600,
    );

    // Each rename is an atomic replace of a fully validated, synchronized
    // candidate. The bundle is published first because it is the executable
    // primary artifact; metadata publication follows without ever exposing a
    // truncated metadata document.
    await Promise.all([
      assertDirectoryPathHasNoSymbolicLinkComponents(
        publicPackageDistPath,
        REPOSITORY_ROOT_PATH,
      ),
      assertDirectoryPathHasNoSymbolicLinkComponents(
        dirname(APPLICATION_BUNDLE_METADATA_PATH),
        REPOSITORY_ROOT_PATH,
      ),
    ]);
    for (const name of ["ontologyStoreWorker.cjs", "node_bg.wasm"])
      await nodeFileSystem.rename(
        join(candidateDirectoryPath, name),
        join(publicPackageDistPath, name),
      );
    await nodeFileSystem.rename(
      applicationBundleCandidatePath,
      APPLICATION_BUNDLE_PATH,
    );
    await nodeFileSystem.rename(
      applicationBundleMetadataCandidatePath,
      APPLICATION_BUNDLE_METADATA_PATH,
    );
    await removeUnexpectedPublicPackageDistributionEntries(
      publicPackageDistPath,
    );
    return metadata;
  } finally {
    await nodeFileSystem.rm(candidateDirectoryPath, {
      recursive: true,
      force: true,
    });
  }
}

const invokedScriptPath = process.argv[1]
  ? resolve(process.argv[1])
  : undefined;

if (invokedScriptPath === fileURLToPath(import.meta.url)) {
  try {
    await buildUniversalOntologyMcpApplicationBundle();
  } catch (error) {
    process.stderr.write(
      `Universal Ontology MCP application bundle build failed: ${error?.message ?? "unknown error"}\n`,
    );
    process.exitCode = 1;
  }
}
