import { OntologyVersionTagSchema } from "./ontologyQuerySchemas.js";
import {
  hasOntologyProjectionHistory,
  resolveOntologyEvidenceProjectionPolicy,
} from "universal-ontology-projection-policy";

const uoSeries =
  /^https:\/\/haddenindustries\.com\/ontology\/([a-z0-9-]+(?:\/[a-z0-9-]+)*)\/?$/u;
const skos = "http://www.w3.org/2004/02/skos/core#";
const rdfs = "http://www.w3.org/2000/01/rdf-schema#";

/** Apply the existing history declaration only when both authored identities
 * identify the same dated UO series. Physical filenames are never evidence.
 */
export function documentProjectionPolicy({ ontologyIRI, versionIRI }) {
  const candidate = uoSeries.exec(ontologyIRI?.value ?? "")?.[1];
  const series =
    candidate && hasOntologyProjectionHistory(`/${candidate}/`)
      ? candidate
      : undefined;
  const prefix = `https://haddenindustries.com/ontology/${series}/`;
  const version = versionIRI?.value?.startsWith(prefix)
    ? versionIRI.value.slice(prefix.length)
    : "";
  if (
    !series ||
    !/^\d{8}$/.test(version) ||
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
