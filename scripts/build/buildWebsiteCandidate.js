import { Buffer } from "node:buffer";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, realpath, writeFile } from "node:fs/promises";
import { extname, join, posix } from "node:path";
import process from "node:process";
import { promisify } from "node:util";

import { SaxesParser } from "@rubensworks/saxes";
import { Config, Parser } from "html-validate";
import { build } from "vite";

import {
  findLockDifferences,
  readLockedDistributions,
} from "../setUpDevelopmentEnvironment.js";
import { parseRdfXmlToQuads } from "../rdfXmlToJsonLd.js";
import { createWebsiteConfig } from "./createWebsiteConfig.js";
import { selectOntologyAliasSources } from "./ontologyAliases.js";
import {
  DATED_ONTOLOGY_VERSION_PATTERN,
  PUBLIC_ONTOLOGY_ROOT_IRI,
} from "./ontologyPublication.js";
import { resolveOutputPath } from "./sourceInventory.js";

const execute = promisify(execFile);
const publicMediaTypes = new Map([
  [".css", "text/css; charset=utf-8"],
  [".csv", "text/csv; charset=utf-8"],
  [".html", "text/html; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".json", "application/json"],
  [".jsonld", "application/ld+json"],
  [".nq", "application/n-quads"],
  [".rdf", "application/rdf+xml"],
  [".ttl", "text/turtle; charset=utf-8"],
  [".xmi", "application/vnd.xmi+xml"],
  [".xml", "application/xml"],
]);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function ontologyXmlType(path, bytes) {
  const parser = new SaxesParser({ xmlns: true });
  let root;
  parser.on("opentag", (tag) => {
    root ??= tag;
  });
  parser.on("error", (error) => {
    if (!root)
      throw new Error(`Cannot determine XML root for ${path}.`, {
        cause: error,
      });
  });
  parser.write(Buffer.from(bytes).toString("utf8"));
  if (!root) parser.close();
  if (
    root?.uri === "http://www.w3.org/2002/07/owl#" &&
    root.local === "Ontology"
  )
    return "application/owl+xml";
  if (
    root?.uri === "http://www.w3.org/1999/02/22-rdf-syntax-ns#" &&
    root.local === "RDF"
  )
    return "application/rdf+xml";
  throw new Error(`Cannot determine RDF/XML versus OWL/XML for ${path}.`);
}

function servingType(path, bytes) {
  if (path.toLowerCase().endsWith(".rdf.xml")) return "application/rdf+xml";
  const extension = extname(path).toLowerCase();
  if (extension === ".owl" || extension === ".rdfs")
    return ontologyXmlType(path, bytes);
  if (!extension && /^(?:universal|iso|iso-iec)\//u.test(path))
    return "application/rdf+xml";
  const type = publicMediaTypes.get(extension);
  if (!type) throw new Error(`No ontology serving type registered for ${path}`);
  return type;
}

function contentDisposition(path) {
  const name = posix.basename(path);
  const ascii = name.replace(/[^ -~]|["\\%]/gu, "_");
  const fallback = ascii.replace(/[._ ]/gu, "") ? ascii : "download";
  const encoded = name.replace(/[^A-Za-z0-9!#$&+.^_`|~-]/gu, (character) =>
    [...Buffer.from(character)]
      .map((byte) => "%" + byte.toString(16).toUpperCase().padStart(2, "0"))
      .join(""),
  );
  return `inline; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

function addMountedReference(edges, mount, path, value) {
  if (!value) return;
  const origin = "https://ontology.invalid";
  const url = new URL(value, `${origin}${mount}${path}`);
  if (url.origin === origin && url.pathname.startsWith(mount)) {
    const target = decodeURIComponent(url.pathname.slice(mount.length));
    if (target && target !== path) edges.add(target);
  }
}

async function addWebsiteReferences(outputDirectory, members, mount) {
  const parser = new Parser(await Config.defaultConfig().resolve());
  for (const [path, { references }] of members) {
    if (!/\.(?:html|css)$/u.test(path)) continue;
    const text = await readFile(
      resolveOutputPath(outputDirectory, path),
      "utf8",
    );
    const add = (value) => addMountedReference(references, mount, path, value);
    if (path.endsWith(".html")) {
      const dom = parser.parseHtml(text);
      for (const element of dom.querySelectorAll("[src], [href]")) {
        add(element.getAttributeValue("src"));
        add(element.getAttributeValue("href"));
      }
      const downloads = text.match(
        /<script id="ontology-xmi-exports" type="application\/json">\s*([^<]+)<\/script>/u,
      );
      if (downloads) {
        for (const { source, full, href } of JSON.parse(downloads[1]).exports) {
          add(source);
          add(full);
          add(href);
        }
      }
    } else {
      for (const match of text.matchAll(
        /url\(\s*(?:"([^"]*)"|'([^']*)'|([^\s)]*))\s*\)/giu,
      )) {
        add(match[1] ?? match[2] ?? match[3]);
      }
    }
  }
}

async function verifyPythonEnvironment({ repositoryDirectory, python }) {
  const run = (...args) =>
    execute(python.executable, ["-I", "-B", "-X", "utf8", ...args], {
      windowsHide: true,
    });
  const { stdout } = await run(
    "-c",
    "import json, platform, sys; print(json.dumps([sys.prefix, sys.base_prefix, platform.python_version()]))",
  );
  const [installation, runtime, version] = JSON.parse(stdout);
  const expectedVersion = (
    await readFile(join(repositoryDirectory, ".python-version"), "utf8")
  ).trim();
  if (
    (await realpath(installation)) !== python.installation ||
    (await realpath(runtime)) !== python.runtime ||
    version !== expectedVersion
  ) {
    throw new Error(
      `The ontology Python environment does not match the approved installation and ${expectedVersion} runtime.`,
    );
  }
  const lock = await readFile(
    join(repositoryDirectory, "requirements.lock.txt"),
    "utf8",
  );
  const installed = await run(
    "-m",
    "pip",
    "--disable-pip-version-check",
    "list",
    "--format=json",
  );
  const drift = findLockDifferences(
    readLockedDistributions(lock),
    JSON.parse(installed.stdout),
  );
  if (drift.length)
    throw new Error(`Ontology Python lock mismatch:\n${drift.join("\n")}`);
}

async function addQueryReferences(outputDirectory, members) {
  const prefix = "query/v1/";
  const path = prefix + "catalog.json";
  const catalog = members.get(path);
  if (!catalog) throw new Error("Missing ontology query catalog.");
  members.get("ontology.html").references.add(path);
  const catalogBytes = await readFile(resolveOutputPath(outputDirectory, path));
  const immutable = prefix + `catalogs/${catalog.sha256}.json`;
  const catalogCopy = members.get(immutable);
  if (catalogCopy?.sha256 !== catalog.sha256)
    throw new Error(
      "Missing identical content-addressed ontology query catalog.",
    );
  catalog.references.add(immutable);
  function bind(path, sha256) {
    if (members.get(path)?.sha256 !== sha256)
      throw new Error(`Ontology query catalog did not bind ${path}.`);
    catalogCopy.references.add(path);
    catalog.references.add(path);
  }
  for (const release of JSON.parse(catalogBytes).releases) {
    bind(release.sourceArtifactRelativePath, release.sourceArtifactSha256);
    bind(prefix + release.queryIndexRelativePath, release.queryIndexSha256);
    bind(prefix + release.dataset.relativePath, release.dataset.sha256);
  }
}

export async function addOntologyReferences(
  members,
  ontologySources,
  fullBuild,
  outputDirectory,
) {
  function reference(from, to) {
    if (!members.has(from) || !members.has(to))
      throw new Error(`Missing routed ontology dependency: ${from} -> ${to}.`);
    members.get(from).references.add(to);
  }
  function route(path) {
    reference("ontology.html", path);
    reference(path, `${path}.jsonld`);
    reference(path, `${path}.csv`);
  }
  for (const { outputPath } of ontologySources) route(outputPath);
  const aliases = selectOntologyAliasSources(ontologySources);
  for (const [alias, { outputPath }] of aliases) {
    reference(alias, outputPath);
    route(alias);
  }
  for (const { outputPath, imports } of fullBuild.candidates) {
    if (imports.length) {
      const full = `${outputPath}-full`;
      reference(outputPath, full);
      route(full);
      reference(full, `${full}.xmi`);
    }
  }
  const ontologyRoot = new URL(PUBLIC_ONTOLOGY_ROOT_IRI);
  const datedPaths = ontologySources
    .map(({ outputPath }) => outputPath)
    .filter((path) =>
      DATED_ONTOLOGY_VERSION_PATTERN.test(posix.basename(path)),
    );
  for (const path of [...datedPaths, ...aliases.keys()]) {
    const rdfXml = await readFile(resolveOutputPath(outputDirectory, path));
    const quads = await parseRdfXmlToQuads({
      rdfXml,
      sourceName: path,
      fallbackBaseIri: new URL(`${posix.dirname(path)}/`, ontologyRoot).href,
    });
    for (const { predicate, object } of quads) {
      if (
        predicate.value !== "http://www.w3.org/2002/07/owl#imports" ||
        object.termType !== "NamedNode"
      )
        continue;
      const target = new URL(object.value);
      if (
        target.origin !== ontologyRoot.origin ||
        !target.pathname.startsWith(ontologyRoot.pathname)
      )
        continue;
      const relativePath = decodeURIComponent(
        target.pathname.slice(ontologyRoot.pathname.length),
      ).replace(/\/$/u, "");
      reference(path, relativePath);
    }
  }
}

export async function buildWebsiteCandidate({
  repositoryDirectory,
  sourceDirectory,
  headPartialPath,
  outputDirectory,
  reportDirectory,
}) {
  let inventory;
  const config = await createWebsiteConfig({
    command: "build",
    mode: "production",
    repositoryDirectory,
    sourceDirectory,
    headPartialPath,
    outputDirectory,
    reportDirectory,
    requireEmptyOutput: true,
    onSourceInventory: (source) => {
      inventory = source;
    },
  });
  const written = await build({
    ...config,
    configFile: false,
    mode: "production",
  });
  const members = new Map();
  function declare(path, bytes, references = []) {
    if (members.has(path))
      throw new Error(`Duplicate website candidate declaration for ${path}.`);
    members.set(path, {
      sha256: sha256(bytes),
      contentType: servingType(path, bytes),
      references: new Set(references),
    });
  }
  for (const { sourcePath, outputPath } of inventory.staticAssets) {
    declare(outputPath, await readFile(sourcePath));
  }
  for (const { output } of Array.isArray(written) ? written : [written]) {
    for (const entry of output) {
      if (entry.type === "asset") {
        declare(entry.fileName, entry.source);
      } else {
        declare(entry.fileName, entry.code, [
          ...entry.imports,
          ...entry.dynamicImports,
          ...(entry.referencedFiles ?? []),
          ...(entry.viteMetadata?.importedCss ?? []),
          ...(entry.viteMetadata?.importedAssets ?? []),
        ]);
      }
    }
  }
  if (!members.has("ontology.html"))
    throw new Error("Missing ontology website entry.");
  const fullBuild = JSON.parse(
    await readFile(
      join(
        reportDirectory ??
          join(repositoryDirectory, ".sdlc/runtime/policy-reports"),
        "full-ontology-build.json",
      ),
      "utf8",
    ),
  );
  await addOntologyReferences(
    members,
    inventory.ontologySources,
    fullBuild,
    outputDirectory,
  );
  await addWebsiteReferences(outputDirectory, members, config.base);
  await addQueryReferences(outputDirectory, members);
  return [...members].map(([path, member]) => ({
    path,
    sha256: member.sha256,
    contentType: member.contentType,
    contentEncoding: null,
    contentDisposition: contentDisposition(path),
    cacheClass: path.endsWith(`/${member.sha256}${extname(path)}`)
      ? "immutable"
      : "revalidate",
    references: [...member.references].sort(),
  }));
}

if (process.argv[1] === import.meta.filename) {
  const request = JSON.parse(await readFile(process.argv[2], "utf8"));
  await verifyPythonEnvironment(request);
  const declarations = await buildWebsiteCandidate(request);
  await writeFile(request.declarationsPath, JSON.stringify(declarations), {
    flag: "wx",
  });
}
