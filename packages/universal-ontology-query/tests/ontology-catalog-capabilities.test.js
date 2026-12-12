import { selectOntologyCatalogReleases } from "../src/selectOntologyCatalogReleases.js";
import { createOntologyQueryModule } from "../src/createOntologyQueryModule.js";
import { createNodeOntologyQueryModule } from "../src/createNodeOntologyQueryModule.js";
import {
  createInMemoryOntologyReleaseArtifact,
  createInMemoryOntologyQueryArtifactRepositoryFixture,
} from "../../../tests/fixtures/ontology-query/createInMemoryOntologyQueryFixture.js";

const release = {
  ontologyArtifactFamilyId: "universal/core",
  versionTag: "20260912",
  activePublication: false,
  latestStableRelease: true,
  ownershipPolicySha256: null,
};
const active = { selectionKind: "active_publications" };

test("active selection explicitly refuses a catalog without ownership-policy evidence", () => {
  expect(() => selectOntologyCatalogReleases([release], active)).toThrow(
    /activation.*policy|policy.*activation/iu,
  );
  expect(() => selectOntologyCatalogReleases([release], active)).toThrow(
    expect.objectContaining({ errorCode: "QUERY_CAPABILITY_UNAVAILABLE" }),
  );
});

test("a policy-backed empty active set is a valid result, including a working or foreign corpus", () => {
  expect(
    selectOntologyCatalogReleases(
      [{ ...release, ownershipPolicySha256: "a".repeat(64) }],
      active,
    ),
  ).toEqual([]);
});

test("latest and exact selections remain available without activation authority", () => {
  expect(selectOntologyCatalogReleases([release])).toEqual([release]);
  expect(
    selectOntologyCatalogReleases([release], {
      selectionKind: "specified_releases",
      ontologyReleases: [
        {
          ontologyArtifactFamilyId: "universal/core",
          versionTag: "20260912",
        },
      ],
    }),
  ).toEqual([release]);
});

test.each([createOntologyQueryModule, createNodeOntologyQueryModule])(
  "the real query consumer refuses unsupported activation before index or dataset reads",
  async (createQuery) => {
    const artifact = await createInMemoryOntologyReleaseArtifact({
      ontologyArtifactFamilyId: "universal/core",
      versionTag: "20260912",
    });
    expect(artifact.catalogRelease.ownershipPolicySha256).toBeNull();
    const { ontologyQueryArtifactRepository: repository } =
      createInMemoryOntologyQueryArtifactRepositoryFixture([artifact]);
    let resourceReads = 0;
    const query = createQuery({
      ontologyQueryArtifactRepository: {
        ...repository,
        async readOntologyReleaseQueryIndex(...args) {
          resourceReads += 1;
          return repository.readOntologyReleaseQueryIndex(...args);
        },
        async readOntologyDataset(...args) {
          resourceReads += 1;
          return repository.readOntologyDataset(...args);
        },
      },
    });
    try {
      await expect(
        query.searchOntologyEntities({
          queryText: "Person",
          ontologyReleaseSelection: {
            selectionKind: "active_publications",
            ontologyArtifactFamilyIds: ["universal/core"],
          },
        }),
      ).rejects.toMatchObject({ errorCode: "QUERY_CAPABILITY_UNAVAILABLE" });
      expect(resourceReads).toBe(0);
    } finally {
      await query.close?.();
    }
  },
);
