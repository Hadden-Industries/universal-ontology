/** Repository publication coordinates shared by ontology build producers. */
export const PUBLIC_ONTOLOGY_ROOT_IRI =
  "https://haddenindustries.com/ontology/";
export const DATED_ONTOLOGY_VERSION_PATTERN = /^\d{8}$/u;
const publicRoot = new URL(PUBLIC_ONTOLOGY_ROOT_IRI);

/** Route an asserted import using the website's public origin and path. */
export function ontologyPublicationPath(iri) {
  const target = new URL(iri);
  if (
    target.origin !== publicRoot.origin ||
    !target.pathname.startsWith(publicRoot.pathname)
  )
    return undefined;
  return decodeURIComponent(
    target.pathname.slice(publicRoot.pathname.length),
  ).replace(/\/$/u, "");
}

/** Encode an output route as an IRI without treating a filename as URL syntax. */
export function publishedOntologyIri(path) {
  return (
    PUBLIC_ONTOLOGY_ROOT_IRI + path.split("/").map(encodeURIComponent).join("/")
  );
}
