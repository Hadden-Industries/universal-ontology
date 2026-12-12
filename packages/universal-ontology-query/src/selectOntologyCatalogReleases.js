import { OntologyQueryError } from "./ontologyQueryErrors.js";

function requireActivationPolicy(releases) {
  if (
    !releases.length ||
    releases.some((release) => !release.ownershipPolicySha256)
  )
    throw new OntologyQueryError("QUERY_CAPABILITY_UNAVAILABLE");
}

/** Validate every requested reference before callers consume any release. */
export function selectOntologyCatalogReleases(
  releases,
  selection,
  defaultFamilyIds,
) {
  const selectionKind = selection?.selectionKind ?? "latest_stable_releases";
  const isExact = selectionKind === "specified_releases";
  const isActive = selectionKind === "active_publications";
  const familyIds = selection?.ontologyArtifactFamilyIds ?? defaultFamilyIds;
  const references = isExact
    ? selection.ontologyReleases
    : familyIds?.map((ontologyArtifactFamilyId) => ({
        ontologyArtifactFamilyId,
      }));
  const matchesPreference = (release) =>
    isActive ? release.activePublication : release.latestStableRelease;

  if (!references) {
    if (isActive) requireActivationPolicy(releases);
    return releases.filter(matchesPreference);
  }

  const releasesByFamily = new Map();
  for (const release of releases) {
    const familyId = release.ontologyArtifactFamilyId;
    if (!releasesByFamily.has(familyId)) releasesByFamily.set(familyId, []);
    releasesByFamily.get(familyId).push(release);
  }

  const selected = new Set();
  for (const { ontologyArtifactFamilyId: familyId, versionTag } of references) {
    const family = releasesByFamily.get(familyId);
    if (!family)
      throw new OntologyQueryError("UNKNOWN_ONTOLOGY_ARTIFACT_FAMILY", {
        message: `Ontology artifact family "${familyId}" is not cataloged.`,
      });
    if (isActive) requireActivationPolicy(family);

    const matches = isExact
      ? family.filter((release) => release.versionTag === versionTag)
      : family.filter(matchesPreference);
    const requested = isExact
      ? `release "${familyId}/${versionTag}"`
      : `${isActive ? "active publication" : "latest stable release"} in "${familyId}"`;
    if (matches.length !== 1)
      throw new OntologyQueryError("UNKNOWN_ONTOLOGY_RELEASE", {
        message: matches.length
          ? `Ontology ${requested} is ambiguous in the catalog.`
          : `Ontology ${requested} is not cataloged.`,
      });
    selected.add(matches[0]);
  }
  return [...selected];
}
