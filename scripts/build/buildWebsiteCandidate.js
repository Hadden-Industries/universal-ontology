import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, realpath, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import process from "node:process";
import { promisify } from "node:util";

import { Config, Parser } from "html-validate";
import { build } from "vite";

import {
  findLockDifferences,
  readLockedDistributions,
} from "../setUpDevelopmentEnvironment.js";
import { createWebsiteConfig } from "./createWebsiteConfig.js";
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
  [".owl", "application/rdf+xml"],
  [".rdf", "application/rdf+xml"],
  [".rdfs", "application/rdf+xml"],
  [".ttl", "text/turtle; charset=utf-8"],
  [".xmi", "application/xml"],
  [".xml", "application/xml"],
]);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function servingType(path) {
  const extension = extname(path);
  if (!extension && /^(?:universal|iso|iso-iec)\//u.test(path))
    return "application/rdf+xml";
  const type = publicMediaTypes.get(extension);
  if (!type) throw new Error(`No ontology serving type registered for ${path}`);
  return type;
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

export async function buildWebsiteCandidate({
  repositoryDirectory,
  sourceDirectory,
  headPartialPath,
  outputDirectory,
  reportDirectory,
}) {
  let staticAssets;
  const config = await createWebsiteConfig({
    command: "build",
    mode: "production",
    repositoryDirectory,
    sourceDirectory,
    headPartialPath,
    outputDirectory,
    reportDirectory,
    requireEmptyOutput: true,
    onStaticAssets: (assets) => {
      staticAssets = assets;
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
      references: new Set(references),
    });
  }
  for (const { sourcePath, outputPath } of staticAssets) {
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
  await addWebsiteReferences(outputDirectory, members, config.base);
  await addQueryReferences(outputDirectory, members);
  return [...members].map(([path, member]) => ({
    path,
    sha256: member.sha256,
    contentType: servingType(path),
    contentEncoding: null,
    contentDisposition: "inline",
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
