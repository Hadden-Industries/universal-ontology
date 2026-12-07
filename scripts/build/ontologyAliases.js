import { readFile } from "node:fs/promises";
import { posix } from "node:path";
import { parseRdfXmlToQuads } from "../rdfXmlToJsonLd.js";
import {
  PUBLIC_ONTOLOGY_ROOT_IRI,
  DATED_ONTOLOGY_VERSION_PATTERN as DATED_VERSION,
} from "./ontologyPublication.js";

const ISO_IEC_ED_4_PREFIX = `${PUBLIC_ONTOLOGY_ROOT_IRI}iso-iec/11179/-3/ed-4/`;
const INTERNAL_IMPORT = new RegExp(
  `(<owl:imports\\b[^>]*\\brdf:resource\\s*=\\s*)(["'])(${RegExp.escape(PUBLIC_ONTOLOGY_ROOT_IRI)}[^"']+)\\2`,
  "gu",
);

function replaceTerminalVersion(url, aliasName) {
  const withoutTrailingSlash = url.endsWith("/") ? url.slice(0, -1) : url;
  const finalSeparator = withoutTrailingSlash.lastIndexOf("/");
  return `${withoutTrailingSlash.slice(0, finalSeparator + 1)}${aliasName}`;
}

async function createUnstableAlias(stableBytes, outputPath) {
  const quads = await parseRdfXmlToQuads({
    rdfXml: stableBytes,
    sourceName: outputPath,
    fallbackBaseIri: `${PUBLIC_ONTOLOGY_ROOT_IRI}${outputPath}`,
  });
  // Import-free releases have no dependency aliases to rewrite, including comments.
  if (
    !quads.some(
      (q) => q.predicate.value === "http://www.w3.org/2002/07/owl#imports",
    )
  )
    return stableBytes;
  let rewrittenImportCount = 0;
  const rewritten = stableBytes
    .toString("utf8")
    .replace(INTERNAL_IMPORT, (match, attributeStart, quote, url) => {
      rewrittenImportCount += 1;
      const aliasName = url.startsWith(ISO_IEC_ED_4_PREFIX)
        ? "latest"
        : "latest-unstable";
      return (
        `${attributeStart}${quote}` +
        `${replaceTerminalVersion(url, aliasName)}${quote}`
      );
    });

  if (rewrittenImportCount === 0) {
    throw new Error(
      `${outputPath}: no eligible internal owl:imports resources were found.`,
    );
  }

  return Buffer.from(rewritten, "utf8");
}

export function selectOntologyAliasSources(ontologySources) {
  const candidatesByDirectory = new Map();

  for (const source of ontologySources) {
    const name = posix.basename(source.outputPath);

    if (!DATED_VERSION.test(name)) {
      continue;
    }

    const directory = posix.dirname(source.outputPath);
    const candidates = candidatesByDirectory.get(directory) ?? [];
    candidates.push({ ...source, name });
    candidatesByDirectory.set(directory, candidates);
  }

  const aliases = new Map();

  for (const directory of [...candidatesByDirectory.keys()].sort()) {
    const candidates = candidatesByDirectory
      .get(directory)
      .sort(({ name: left }, { name: right }) =>
        left < right ? -1 : left > right ? 1 : 0,
      );
    const selected = candidates.at(-1);
    aliases.set(posix.join(directory, "latest"), selected);

    if (directory === "universal" || directory.startsWith("universal/")) {
      aliases.set(posix.join(directory, "latest-unstable"), selected);
    }
  }

  return aliases;
}

export async function generateOntologyAliases({ ontologySources }) {
  const aliases = new Map();
  const sourceBytes = new Map();
  for (const [path, { sourcePath }] of selectOntologyAliasSources(
    ontologySources,
  )) {
    if (!sourceBytes.has(sourcePath))
      sourceBytes.set(sourcePath, await readFile(sourcePath));
    const bytes = sourceBytes.get(sourcePath);
    aliases.set(
      path,
      posix.basename(path) === "latest-unstable"
        ? await createUnstableAlias(bytes, path)
        : bytes,
    );
  }
  return aliases;
}
