import { OntologyVersionTagSchema } from "./ontologyQuerySchemas.js";
import {
  hasOntologyProjectionHistory,
  resolveOntologyEvidenceProjectionPolicy,
} from "universal-ontology-projection-policy";

const uoSeries =
  /^(https:\/\/haddenindustries\.com\/ontology\/)([a-z0-9-]+(?:\/[a-z0-9-]+)*)\/?$/u;
const historicalIsoSeries =
  /^(http:\/\/standards\.iso\.org\/)(iso-iec\/11179\/-3\/ed-[34])\/?$/u;
const skos = "http://www.w3.org/2004/02/skos/core#";
const rdfs = "http://www.w3.org/2000/01/rdf-schema#";

/** Apply the existing history declaration only when both authored identities
 * identify the same dated UO series. Physical filenames are never evidence.
 */
export function documentProjectionPolicy({ ontologyIRI, versionIRI }) {
  const ontology = ontologyIRI?.value ?? "";
  const uoIdentity = uoSeries.exec(ontology);
  const historicalIdentity = historicalIsoSeries.exec(ontology);
  const [, publicationRoot, candidate] = uoIdentity ?? historicalIdentity ?? [];
  const series =
    candidate && hasOntologyProjectionHistory(`/${candidate}/`)
      ? candidate
      : undefined;
  const prefix = `${publicationRoot}${series}/`;
  const authoredVersion = versionIRI?.value?.startsWith(prefix)
    ? versionIRI.value.slice(prefix.length)
    : "";
  const version = uoIdentity
    ? authoredVersion.replace(/^(\d{8})\/$/u, "$1")
    : authoredVersion;
  const namedEditionThree =
    historicalIdentity &&
    !ontology.endsWith("/") &&
    series === "iso-iec/11179/-3/ed-3" &&
    version === "v1";
  if (
    !series ||
    (!namedEditionThree && !/^\d{8}$/.test(version)) ||
    !OntologyVersionTagSchema.safeParse(version).success
  )
    return {
      definitionPredicates: [`${skos}definition`],
      labelPredicates: [`${skos}prefLabel`, `${rdfs}label`],
      legacySources: [],
      interpretation: series
        ? "unverified_release_metadata"
        : "standard_annotations",
    };
  const path = `/${series}/${version}`;
  return {
    ...resolveOntologyEvidenceProjectionPolicy(path),
    interpretation: "uo_field_property_history_v1",
  };
}
