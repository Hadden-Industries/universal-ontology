import { readFile } from "node:fs/promises";
import { posix } from "node:path";
import { SaxesParser } from "@rubensworks/saxes";
import rdfCanonize from "rdf-canonize";
import { parseRdfXmlToQuads } from "../rdfXmlToJsonLd.js";
import {
  PUBLIC_ONTOLOGY_ROOT_IRI,
  DATED_ONTOLOGY_VERSION_PATTERN as DATED_VERSION,
} from "./ontologyPublication.js";

const ISO_IEC_ED_4_PREFIX = `${PUBLIC_ONTOLOGY_ROOT_IRI}iso-iec/11179/-3/ed-4/`;
const OWL_NAMESPACE = "http://www.w3.org/2002/07/owl#";
const RDF_NAMESPACE = "http://www.w3.org/1999/02/22-rdf-syntax-ns#";
const XML_NAMESPACE = "http://www.w3.org/XML/1998/namespace";
const IMPORT_IRI = `${OWL_NAMESPACE}imports`;

/** Locate target attribute values in the admitted XML without serializing it. */
function replaceImportAttributes(source, base, targets) {
  const parser = new SaxesParser({ xmlns: true });
  const attributes = new Map();
  const elements = [{ base, literal: false, importProperty: false }];
  const spans = [];
  parser.on("opentagstart", () => attributes.clear());
  parser.on("attribute", ({ name }) =>
    attributes.set(name, parser.position - 1),
  );
  parser.on("opentag", ({ uri, local, attributes: resolved }) => {
    const parent = elements.at(-1);
    const values = Object.values(resolved);
    const get = (namespace, name) =>
      values.find(
        (attribute) => attribute.uri === namespace && attribute.local === name,
      );
    const xmlBase = get(XML_NAMESPACE, "base");
    const frame = {
      base: xmlBase ? new URL(xmlBase.value, parent.base).href : parent.base,
      literal:
        parent.literal || get(RDF_NAMESPACE, "parseType")?.value === "Literal",
      importProperty: uri === OWL_NAMESPACE && local === "imports",
    };
    elements.push(frame);
    if (frame.literal) return;
    const attribute = frame.importProperty
      ? get(RDF_NAMESPACE, "resource")
      : parent.importProperty
        ? get(RDF_NAMESPACE, "about")
        : undefined;
    if (!attribute) return;

    const iri = new URL(attribute.value, frame.base).href;
    const replacement = targets.get(iri);
    if (!replacement && iri.startsWith(PUBLIC_ONTOLOGY_ROOT_IRI))
      throw new Error(
        `RDF/XML readers disagree on the ontology import ${iri}.`,
      );
    if (!replacement) return;

    // The attribute event follows its closing quote. Validated XML has no
    // intervening raw occurrence of the delimiter, even with entity references.
    const end = attributes.get(attribute.name);
    const quote = source[end];
    const opening = source.lastIndexOf(quote, end - 1);
    if ((quote !== '"' && quote !== "'") || opening < 0)
      throw new Error("Cannot locate the ontology import attribute value.");
    spans.push({
      start: opening + 1,
      end,
      replacement: replacement.replaceAll("&", "&amp;"),
    });
  });
  parser.on("closetag", () => elements.pop());
  parser.write(source).close();
  const parts = [];
  let endOfPrevious = 0;
  for (const { start, end, replacement } of spans) {
    if (start < endOfPrevious)
      throw new Error("Overlapping ontology import values.");
    parts.push(source.slice(endOfPrevious, start), replacement);
    endOfPrevious = end;
  }
  parts.push(source.slice(endOfPrevious));
  return parts.join("");
}

async function createUnstableAlias(
  stableBytes,
  outputPath,
  aliasSources,
  sourcePaths,
) {
  const base = new URL(
    `${posix.dirname(outputPath)}/`,
    PUBLIC_ONTOLOGY_ROOT_IRI,
  ).href;
  const parse = (rdfXml) =>
    parseRdfXmlToQuads({
      rdfXml,
      sourceName: outputPath,
      fallbackBaseIri: base,
    });
  // Fatal decoding preserves the byte identity of untouched UTF-8 regions.
  const source = new TextDecoder("utf-8", {
    fatal: true,
    ignoreBOM: true,
  }).decode(stableBytes);
  const quads = await parse(source);
  const targets = new Map();
  const expected = quads.map((quad) => {
    if (
      quad.predicate.value !== IMPORT_IRI ||
      quad.object.termType !== "NamedNode" ||
      !quad.object.value.startsWith(PUBLIC_ONTOLOGY_ROOT_IRI)
    )
      return quad;

    const iri = quad.object.value;
    const path = iri.slice(PUBLIC_ONTOLOGY_ROOT_IRI.length).replace(/\/$/u, "");
    const suffix = iri.startsWith(ISO_IEC_ED_4_PREFIX)
      ? "latest"
      : "latest-unstable";
    const alias = posix.join(posix.dirname(path), suffix);
    if (!sourcePaths.has(path) || !aliasSources.has(alias))
      throw new Error(
        `${outputPath}: missing dated source or alias for ${iri}`,
      );
    const value = new URL(alias, PUBLIC_ONTOLOGY_ROOT_IRI).href;
    targets.set(iri, value);
    return {
      subject: quad.subject,
      predicate: quad.predicate,
      object: { termType: "NamedNode", value },
      graph: quad.graph,
    };
  });
  // The XML reader must agree with the RDF parser even when the latter saw
  // only foreign imports. This catches disagreement over effective xml:base.
  if (!quads.some(({ predicate }) => predicate.value === IMPORT_IRI))
    return stableBytes;
  const rewrittenSource = replaceImportAttributes(source, base, targets);
  if (!targets.size) return stableBytes;
  const content = Buffer.from(rewrittenSource, "utf8");
  const canonicalize = (graph) =>
    rdfCanonize.canonize([...graph], {
      algorithm: "RDFC-1.0",
      maxWorkFactor: 3,
    });
  const [rewritten, intended] = await Promise.all([
    parse(content).then(canonicalize),
    canonicalize(expected),
  ]);
  if (rewritten !== intended)
    throw new Error(
      `${outputPath}: alias rewrite did not preserve the expected RDF graph.`,
    );
  return content;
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
  const aliasSources = selectOntologyAliasSources(ontologySources);
  const sourcePaths = new Set(
    ontologySources.map(({ outputPath }) => outputPath),
  );
  if (sourcePaths.size !== ontologySources.length)
    throw new Error("Ontology source routes must be unique.");
  for (const [path, { sourcePath }] of aliasSources) {
    if (!sourceBytes.has(sourcePath))
      sourceBytes.set(sourcePath, await readFile(sourcePath));
    const bytes = sourceBytes.get(sourcePath);
    aliases.set(
      path,
      posix.basename(path) === "latest-unstable"
        ? await createUnstableAlias(bytes, path, aliasSources, sourcePaths)
        : bytes,
    );
  }
  return aliases;
}
