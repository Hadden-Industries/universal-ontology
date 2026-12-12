import { readFile } from "node:fs/promises";
import { posix } from "node:path";
import { SaxesParser } from "@rubensworks/saxes";
import rdfCanonize from "rdf-canonize";
import { RdfXmlParser } from "rdfxml-streaming-parser";
import { parseRdfXmlToQuads } from "../rdfXmlToJsonLd.js";
import { registerRdfXmlLocalEntities } from "../ontology/rdfXmlLocalEntities.js";
import {
  DATED_ONTOLOGY_VERSION_PATTERN as DATED_VERSION,
  ontologyPublicationBaseIri,
  ontologyPublicationPath,
  publishedOntologyIri,
} from "./ontologyPublication.js";

const OWL_NAMESPACE = "http://www.w3.org/2002/07/owl#";
const RDF_NAMESPACE = "http://www.w3.org/1999/02/22-rdf-syntax-ns#";
const XML_NAMESPACE = "http://www.w3.org/XML/1998/namespace";
const IMPORT_IRI = `${OWL_NAMESPACE}imports`;

/** Locate target attribute values in the admitted XML without serializing it. */
function replaceImportAttributes(source, base, replacementFor) {
  const parser = new SaxesParser({ xmlns: true });
  const rdfIris = new RdfXmlParser({ validateUri: true });
  const resolveIri = (value, baseIRI) =>
    rdfIris.valueToUri(value, { baseIRI }).value;
  const attributes = new Map();
  const elements = [{ base, literal: false, importProperty: false }];
  const spans = [];
  const reifiedImports = new Map();
  const localEntities = registerRdfXmlLocalEntities(parser);
  parser.on("opentagstart", () => attributes.clear());
  parser.on("attribute", ({ name }) =>
    attributes.set(name, parser.position - 1),
  );
  const quotedValue = (attribute) => {
    const end = attributes.get(attribute.name);
    const quote = source[end];
    const opening = source.lastIndexOf(quote, end - 1);
    if ((quote !== '"' && quote !== "'") || opening < 0)
      throw new Error("Cannot locate the ontology import attribute value.");
    const start = opening + 1;
    return { start, end, quote, written: source.slice(start, end) };
  };
  const needsExpansion = ({ written }) =>
    [...written.matchAll(/&([^#;\s]+);/gu)].some(
      ([, name]) => localEntities.get(name)?.needsExpansion,
    );
  parser.on("opentag", ({ uri, local, attributes: resolved }) => {
    const parent = elements.at(-1);
    if (parent.literal) {
      elements.push(parent);
      return;
    }
    const values = Object.values(resolved);
    const get = (namespace, name) =>
      values.find(
        (attribute) => attribute.uri === namespace && attribute.local === name,
      );
    if (get(RDF_NAMESPACE, "parseType")?.value === "Literal") {
      elements.push({ literal: true });
      return;
    }
    const xmlBase = get(XML_NAMESPACE, "base");
    const frame = {
      base: xmlBase ? resolveIri(xmlBase.value, parent.base) : parent.base,
      unresolvedBaseEntity:
        parent.unresolvedBaseEntity ||
        (xmlBase && needsExpansion(quotedValue(xmlBase))),
      importProperty: uri === OWL_NAMESPACE && local === "imports",
    };
    const statementId = frame.importProperty && get(RDF_NAMESPACE, "ID");
    if (statementId)
      frame.statementIri = resolveIri(`#${statementId.value}`, frame.base);
    elements.push(frame);
    const attribute = frame.importProperty
      ? get(RDF_NAMESPACE, "resource")
      : parent.importProperty
        ? get(RDF_NAMESPACE, "about")
        : undefined;
    if (!attribute) return;
    // The native XML reader handles literal entity values. Refuse an import
    // that would require another expansion stage to determine its target.
    const { start, end, quote, written } = quotedValue(attribute);
    if (frame.unresolvedBaseEntity || needsExpansion({ written }))
      throw new Error(
        "Ontology import uses a local XML entity requiring additional expansion.",
      );

    const iri = resolveIri(attribute.value, frame.base);
    const replacement = replacementFor(iri);
    if (!replacement) return;
    const statementIri = frame.importProperty
      ? frame.statementIri
      : parent.statementIri;
    if (statementIri) reifiedImports.set(statementIri, { iri, replacement });

    // The attribute event follows its closing quote. Validated XML has no
    // intervening raw occurrence of the delimiter, even with entity references.
    spans.push({
      start,
      end,
      replacement: replacement
        .replaceAll("&", "&amp;")
        .replaceAll(quote, quote === '"' ? "&quot;" : "&apos;"),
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
  return { xml: parts.join(""), reifiedImports };
}

async function createUnstableAlias(
  stableBytes,
  outputPath,
  aliasSources,
  sourcePaths,
) {
  const base = ontologyPublicationBaseIri(outputPath);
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
  const knownImports = new Set(
    quads
      .filter(
        ({ predicate, object }) =>
          predicate.value === IMPORT_IRI && object.termType === "NamedNode",
      )
      .map(({ object }) => object.value),
  );
  if (!knownImports.size) return stableBytes;
  const replacementFor = (iri) => {
    if (targets.has(iri)) return targets.get(iri);
    const path = ontologyPublicationPath(iri);
    if (path === undefined) return undefined;
    if (!knownImports.has(iri))
      throw new Error(
        `RDF/XML readers disagree on the ontology import ${iri}.`,
      );
    const directory = posix.dirname(path);
    const unstableRoute = posix.join(directory, "latest-unstable");
    const alias = aliasSources.has(unstableRoute)
      ? unstableRoute
      : posix.join(directory, "latest");
    if (!sourcePaths.has(path) || !aliasSources.has(alias))
      throw new Error(
        `${outputPath}: missing dated source or alias for ${iri}`,
      );
    const replacement = publishedOntologyIri(alias);
    targets.set(iri, replacement);
    return replacement;
  };
  const { xml, reifiedImports } = replaceImportAttributes(
    source,
    base,
    replacementFor,
  );
  // Account for semantic imports without a replaceable attribute too. The
  // final graph comparison refuses any partial change.
  for (const iri of knownImports) replacementFor(iri);
  if (!targets.size) return stableBytes;
  const expected = quads.map((quad) => {
    if (quad.object.termType !== "NamedNode") return quad;
    const reified = reifiedImports.get(quad.subject.value);
    const replacement =
      quad.predicate.value === IMPORT_IRI
        ? targets.get(quad.object.value)
        : quad.predicate.value === `${RDF_NAMESPACE}object` &&
            reified?.iri === quad.object.value
          ? reified.replacement
          : undefined;
    return replacement
      ? {
          subject: quad.subject,
          predicate: quad.predicate,
          object: { termType: "NamedNode", value: replacement },
          graph: quad.graph,
        }
      : quad;
  });
  const content = Buffer.from(xml, "utf8");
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
