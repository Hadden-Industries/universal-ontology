/** Repository publication coordinates shared by ontology build producers. */
import { posix } from "node:path";

export const PUBLIC_ONTOLOGY_ROOT_IRI =
  "https://haddenindustries.com/ontology/";
export const DATED_ONTOLOGY_VERSION_PATTERN = /^\d{8}$/u;
const publicRoot = new URL(PUBLIC_ONTOLOGY_ROOT_IRI);

/** Route an asserted import using the website's public origin and path. */
export function ontologyPublicationPath(iri) {
  let target;
  try {
    target = new URL(iri);
  } catch {
    // Valid foreign RDF identifiers need not be browser URLs.
    return undefined;
  }
  if (
    target.origin !== publicRoot.origin ||
    !target.pathname.startsWith(publicRoot.pathname)
  )
    return undefined;
  return decodeURIComponent(
    target.pathname.slice(publicRoot.pathname.length),
  ).replace(/\/$/u, "");
}

/** A captured file can match the spelling of an undecorated publication path. */
export function ontologyPublicationFilePath(iri) {
  if (/%(?![0-9a-f]{2})/iu.test(iri))
    throw new URIError("An ontology IRI contains a malformed percent escape.");
  if (/[?#]/u.test(iri)) return undefined;
  try {
    return ontologyPublicationPath(iri);
  } catch (error) {
    if (error instanceof URIError) return undefined;
    throw error;
  }
}

/** Encode an output route as an IRI without treating a filename as URL syntax. */
export function publishedOntologyIri(path) {
  return (
    PUBLIC_ONTOLOGY_ROOT_IRI + path.split("/").map(encodeURIComponent).join("/")
  );
}

/** Match relative OWL terms to the same output directory in every representation. */
export function ontologyPublicationBaseIri(outputPath) {
  return publishedOntologyIri(`${posix.dirname(outputPath)}/`);
}
