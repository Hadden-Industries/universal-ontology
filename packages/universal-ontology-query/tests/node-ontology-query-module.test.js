import { mkdtemp, mkdir, writeFile, rm, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { createOntologyQueryArtifacts } from "../../../scripts/build/createOntologyQueryArtifacts.js";
import { createFileSystemOntologyQueryArtifactRepository } from "../src/fileSystemOntologyQueryArtifactRepository.js";
import { createNodeOntologyQueryModule } from "../src/node.js";
import { generateOntologyQueryIndexes } from "../../../scripts/generateOntologyQueryIndexes.js";
import { reverseObjectMembers } from "../../../tests/fixtures/json/reverseObjectMembers.js";
import {
  calculateOntologyQueryArtifactSha256,
  createInMemoryOntologyQueryArtifactRepositoryFixture,
  createInMemoryOntologyReleaseArtifact,
  serializeOntologyQueryArtifact,
} from "../../../tests/fixtures/ontology-query/createInMemoryOntologyQueryFixture.js";

const coreSelection = {
  selectionKind: "latest_stable_releases",
  ontologyArtifactFamilyIds: ["universal/core"],
};
const personContext = {
  ontologyReleaseSelection: coreSelection,
  entityIdentifier: {
    identifierKind: "preferred_label",
    identifierValue: "Person",
  },
  graphSelection: "source_graph",
  depth: 0,
};
const personResolution = {
  ontologyReleaseSelection: coreSelection,
  entityIdentifier: personContext.entityIdentifier,
};

async function createSwitchableCatalogs() {
  const releases = await Promise.all(
    ["20260714", "20260912"].map((versionTag) =>
      createInMemoryOntologyReleaseArtifact({
        ontologyArtifactFamilyId: "universal/core",
        versionTag,
      }),
    ),
  );
  const [july, september] = releases.map(({ catalogRelease }) =>
    serializeOntologyQueryArtifact({
      queryArtifactKind: "universal_ontology_query_catalog",
      queryArtifactFormatVersion: 2,
      releases: [catalogRelease],
    }),
  );
  const generations = new Map(
    [july, september].map((bytes) => [
      calculateOntologyQueryArtifactSha256(bytes),
      bytes,
    ]),
  );
  const { ontologyQueryArtifactRepository } =
    createInMemoryOntologyQueryArtifactRepositoryFixture(releases);
  return { july, september, generations, ontologyQueryArtifactRepository };
}

test.each(["readiness", "resolution"])(
  "shares one discovery catalog when %s is called first",
  async (firstOperation) => {
    const { july, september, generations, ontologyQueryArtifactRepository } =
      await createSwitchableCatalogs();
    let current = july;
    let discoveryReads = 0;
    const createQuery = () =>
      createNodeOntologyQueryModule({
        ontologyQueryArtifactRepository: {
          ...ontologyQueryArtifactRepository,
          async readOntologyQueryCatalog({ catalogSha256 } = {}) {
            if (catalogSha256) {
              const found = generations.get(catalogSha256);
              if (!found) throw new Error("Missing historical catalog");
              return found;
            }
            discoveryReads += 1;
            return current;
          },
        },
      });
    const original = createQuery();
    const restarted = createQuery();
    const retired = createQuery();
    try {
      if (firstOperation === "readiness") await original.checkReadiness();
      else {
        expect(
          (await original.resolveOntologyEntity(personResolution))
            .resolvedOntologyReleases[0].versionTag,
        ).toBe("20260714");
      }

      current = september;
      const search = await original.searchOntologyEntities({
        queryText: "Person",
        ontologyReleaseSelection: coreSelection,
        graphSelection: "source_graph",
      });
      expect(search.resolvedOntologyReleases[0].versionTag).toBe("20260714");
      expect(
        (await original.resolveOntologyEntity(personResolution))
          .resolvedOntologyReleases[0].versionTag,
      ).toBe("20260714");
      expect(discoveryReads).toBe(1);

      const pinned = {
        entityIdentifier: personContext.entityIdentifier,
        snapshotRef: search.snapshotRef,
        depth: 0,
      };
      expect(
        (await restarted.getOntologyEntityContext(pinned)).snapshotRef,
      ).toEqual(search.snapshotRef);
      expect(discoveryReads).toBe(1);
      expect(
        (await restarted.resolveOntologyEntity(personResolution))
          .resolvedOntologyReleases[0].versionTag,
      ).toBe("20260912");
      expect(discoveryReads).toBe(2);
      generations.delete(search.snapshotRef.catalogSha256);
      await expect(
        retired.getOntologyEntityContext(pinned),
      ).rejects.toMatchObject({
        errorCode: "QUERY_INDEX_CATALOG_UNAVAILABLE",
      });
      expect(discoveryReads).toBe(2);

      await original.close();
      const requests = [
        original.checkReadiness(),
        original.resolveOntologyEntity(personResolution),
        original.searchOntologyEntities({ queryText: "Person" }),
        original.getOntologyEntityContext(personContext),
        original.findOntologyEntityConnections({
          ...personContext,
          targetEntityIdentifier: personContext.entityIdentifier,
        }),
      ];
      expect(await Promise.allSettled(requests)).toEqual(
        requests.map(() => ({
          status: "rejected",
          reason: expect.objectContaining({ errorCode: "QUERY_CANCELLED" }),
        })),
      );
    } finally {
      await Promise.all([original.close(), restarted.close(), retired.close()]);
    }
  },
);

test("coalesces cold operations and cancels pending discovery on close", async () => {
  const { july, ontologyQueryArtifactRepository } =
    await createSwitchableCatalogs();
  const catalogRead = Promise.withResolvers();
  const firstRead = Promise.withResolvers();
  const reads = [];
  const query = createNodeOntologyQueryModule({
    ontologyQueryArtifactRepository: {
      ...ontologyQueryArtifactRepository,
      async readOntologyQueryCatalog({ signal }) {
        reads.push(signal);
        firstRead.resolve();
        return catalogRead.promise;
      },
    },
  });
  try {
    const readiness = query.checkReadiness();
    const resolution = query.resolveOntologyEntity(personResolution);
    const requests = Promise.allSettled([readiness, resolution]);
    await firstRead.promise;
    expect(reads).toHaveLength(1);
    await query.close();
    expect(reads[0].aborted).toBe(true);
    catalogRead.resolve(july);
    expect(await requests).toEqual([
      {
        status: "rejected",
        reason: expect.objectContaining({ errorCode: "QUERY_CANCELLED" }),
      },
      {
        status: "rejected",
        reason: expect.objectContaining({ errorCode: "QUERY_CANCELLED" }),
      },
    ]);
  } finally {
    catalogRead.resolve(july);
    await query.close();
  }
});

test("hashes and parses the same bytes when the repository reuses its buffer", async () => {
  const { july, september, generations, ontologyQueryArtifactRepository } =
    await createSwitchableCatalogs();
  expect(september).toHaveLength(july.length);
  const reusable = Buffer.alloc(july.length + 2).subarray(1, july.length + 1);
  july.copy(reusable);
  const createQuery = () =>
    createNodeOntologyQueryModule({
      ontologyQueryArtifactRepository: {
        ...ontologyQueryArtifactRepository,
        async readOntologyQueryCatalog({ catalogSha256 } = {}) {
          return catalogSha256 ? generations.get(catalogSha256) : reusable;
        },
      },
    });
  const live = createQuery();
  const restarted = createQuery();
  try {
    const pending = live.searchOntologyEntities({
      queryText: "Person",
      ontologyReleaseSelection: coreSelection,
      graphSelection: "source_graph",
    });
    await Promise.resolve();
    september.copy(reusable);
    const { snapshotRef, resolvedOntologyReleases } = await pending;
    expect(snapshotRef.catalogSha256).toBe(
      calculateOntologyQueryArtifactSha256(july),
    );
    expect(resolvedOntologyReleases[0].versionTag).toBe("20260714");
    const replay = await restarted.getOntologyEntityContext({
      entityIdentifier: personContext.entityIdentifier,
      snapshotRef,
      depth: 0,
    });
    expect(replay.snapshotRef).toEqual(snapshotRef);
  } finally {
    await Promise.all([live.close(), restarted.close()]);
  }
});

test("retries abandoned or invalid discovery without publishing it", async () => {
  const { july, september, ontologyQueryArtifactRepository } =
    await createSwitchableCatalogs();
  const abandoned = Promise.withResolvers();
  const caller = new AbortController();
  let reads = 0;
  const query = createNodeOntologyQueryModule({
    ontologyQueryArtifactRepository: {
      ...ontologyQueryArtifactRepository,
      async readOntologyQueryCatalog() {
        reads += 1;
        if (reads === 1) return abandoned.promise;
        if (reads === 2) return Buffer.from("{}");
        return september;
      },
    },
  });
  try {
    const first = query.resolveOntologyEntity(personResolution, {
      signal: caller.signal,
    });
    caller.abort();
    await expect(first).rejects.toMatchObject({ errorCode: "QUERY_CANCELLED" });
    await expect(query.checkReadiness()).rejects.toMatchObject({
      errorCode: "QUERY_INDEX_SCHEMA_UNSUPPORTED",
    });
    abandoned.resolve(july);
    await query.checkReadiness();
    const resolution = await query.resolveOntologyEntity(personResolution);
    expect(resolution.resolvedOntologyReleases[0].versionTag).toBe("20260912");
    expect(reads).toBe(3);
  } finally {
    abandoned.resolve(july);
    await query.close();
  }
});

test("retains a working snapshot across regeneration and a new reader process boundary", async () => {
  const root = await mkdtemp(join(tmpdir(), "uo-working-snapshot-"));
  let first;
  let second;
  try {
    const sourceDirectory = join(root, "authoring");
    await mkdir(sourceDirectory);
    const sourceFile = join(sourceDirectory, "working.owl");
    const source = await readFile(
      new URL(
        "../../../tests/fixtures/ontology-query/minimal-ontology-release",
        import.meta.url,
      ),
      "utf8",
    );
    await writeFile(sourceFile, source);
    const outputDirectory = join(root, "query");
    const options = {
      sourceDirectory,
      repositoryRoot: root,
      sourceFile,
      outputDirectory,
      ontologyArtifactFamilyId: "universal/working",
      workerCount: 1,
    };
    const oldCatalog = await generateOntologyQueryIndexes(options);
    const createReader = () =>
      createNodeOntologyQueryModule({
        ontologyQueryArtifactRepository:
          createFileSystemOntologyQueryArtifactRepository({
            queryRoot: outputDirectory,
          }),
      });
    first = createReader();
    await expect(first.checkReadiness()).resolves.toBeUndefined();
    const entityIdentifier = {
      identifierKind: "preferred_label",
      identifierValue: "Person",
    };
    const oldResult = await first.getOntologyEntityContext({
      entityIdentifier,
      rootSnapshotId: oldCatalog.releases[0].snapshotId,
      depth: 0,
    });
    await first.close();
    await writeFile(
      sourceFile,
      source
        .replaceAll(">Person<", ">Updated Person<")
        .replace(
          "A natural or legal person recognised by law.",
          "Updated working definition.",
        ),
    );
    const newCatalog = await generateOntologyQueryIndexes(options);
    expect(newCatalog.releases[0].snapshotId).not.toBe(
      oldCatalog.releases[0].snapshotId,
    );
    second = createReader();
    const pinned = await second.getOntologyEntityContext({
      entityIdentifier,
      snapshotRef: oldResult.snapshotRef,
      depth: 0,
    });
    expect(
      pinned.context.nodes[0].definitions.some(
        (definition) =>
          definition.term.value ===
          "A natural or legal person recognised by law.",
      ),
    ).toBe(true);
    const updated = await second.getOntologyEntityContext({
      entityIdentifier: {
        identifierKind: "preferred_label",
        identifierValue: "Updated Person",
      },
      rootSnapshotId: newCatalog.releases[0].snapshotId,
      depth: 0,
    });
    expect(
      updated.context.nodes[0].definitions.some(
        (definition) => definition.term.value === "Updated working definition.",
      ),
    ).toBe(true);
  } finally {
    await first?.close();
    await second?.close();
    await rm(root, { recursive: true, force: true });
  }
}, 20000);

test("validates every explicit release request before reading indexes or datasets", async () => {
  const { july, ontologyQueryArtifactRepository } =
    await createSwitchableCatalogs();
  const catalog = JSON.parse(july);
  catalog.releases[0].ownershipPolicySha256 = "a".repeat(64);
  let resourceReads = 0;
  const query = createNodeOntologyQueryModule({
    ontologyQueryArtifactRepository: {
      ...ontologyQueryArtifactRepository,
      async readOntologyQueryCatalog() {
        return serializeOntologyQueryArtifact(catalog);
      },
      async readOntologyReleaseQueryIndex(options) {
        resourceReads += 1;
        return ontologyQueryArtifactRepository.readOntologyReleaseQueryIndex(
          options,
        );
      },
      async readOntologyDataset(options) {
        resourceReads += 1;
        return ontologyQueryArtifactRepository.readOntologyDataset(options);
      },
    },
  });
  try {
    const invalidSelections = [
      ...[
        ["universal/core", "unknown/no"],
        ["unknown/no", "universal/core"],
      ].map((ontologyArtifactFamilyIds) => [
        { ...coreSelection, ontologyArtifactFamilyIds },
        "UNKNOWN_ONTOLOGY_ARTIFACT_FAMILY",
      ]),
      [
        {
          selectionKind: "specified_releases",
          ontologyReleases: ["20260714", "20260715"].map((versionTag) => ({
            ontologyArtifactFamilyId: "universal/core",
            versionTag,
          })),
        },
        "UNKNOWN_ONTOLOGY_RELEASE",
      ],
      [
        {
          ...coreSelection,
          selectionKind: "active_publications",
        },
        "UNKNOWN_ONTOLOGY_RELEASE",
      ],
    ];
    for (const [ontologyReleaseSelection, errorCode] of invalidSelections) {
      await expect(
        query.searchOntologyEntities({
          queryText: "Person",
          ontologyReleaseSelection,
          graphSelection: "source_graph",
        }),
      ).rejects.toMatchObject({ errorCode });
      await expect(
        query.resolveOntologyEntity({
          ...personResolution,
          ontologyReleaseSelection,
        }),
      ).rejects.toMatchObject({ errorCode });
    }
    expect(resourceReads).toBe(0);
    const result = await query.searchOntologyEntities({
      queryText: "Person",
      ontologyReleaseSelection: {
        ...coreSelection,
        ontologyArtifactFamilyIds: ["universal/core", "universal/core"],
      },
      graphSelection: "source_graph",
    });
    expect(result.resolvedOntologyReleases).toHaveLength(1);
    expect(resourceReads).toBe(2);
  } finally {
    await query.close();
  }
});

test("pins a filesystem snapshot and rejects mixing it with fresh graph selection", async () => {
  const root = await mkdtemp(join(tmpdir(), "uo-context-module-"));
  let query;
  try {
    const artifacts = await createOntologyQueryArtifacts({
      ontologySources: [
        {
          sourcePath: fileURLToPath(
            new URL("../../../src/universal/core/20260912", import.meta.url),
          ),
          outputPath: "universal/core/20260912",
        },
      ],
      workerCount: 1,
    });
    for (const [path, bytes] of artifacts.artifactContentsByRelativePath) {
      const output = join(root, path);
      await mkdir(dirname(output), { recursive: true });
      await writeFile(output, bytes);
    }
    query = createNodeOntologyQueryModule({
      ontologyQueryArtifactRepository:
        createFileSystemOntologyQueryArtifactRepository({ queryRoot: root }),
    });
    const entityIdentifier = {
      identifierKind: "entity_iri",
      identifierValue:
        "https://haddenindustries.com/ontology/universal/core/AddressRelationship",
    };
    const first = await query.getOntologyEntityContext({
      entityIdentifier,
      graphSelection: "source_graph",
      depth: 1,
    });
    expect(first.snapshotRef.rootSnapshotId).toBe(
      artifacts.catalog.releases[0].snapshotId,
    );
    expect(
      first.context.connections.filter(
        ({ role }) => role === "restriction_filler",
      ),
    ).toHaveLength(3);
    const second = await query.getOntologyEntityContext({
      entityIdentifier,
      snapshotRef: first.snapshotRef,
      depth: 0,
    });
    expect(second.snapshotRef).toEqual(first.snapshotRef);
    expect(second.context.connections).toEqual([]);
    const found = await query.searchOntologyEntities({
      queryText: "AddressRelationship",
      definitionSourceStatus: "no_recorded_source",
      graphSelection: "source_graph",
    });
    expect(
      found.matches.some(
        ({ ontologyEntity, matchingDefinitions }) =>
          ontologyEntity.entityIri === entityIdentifier.identifierValue &&
          matchingDefinitions.some(
            ({ sourceStatus }) => sourceStatus === "no_recorded_source",
          ),
      ),
    ).toBe(true);
    const page = await query.searchOntologyEntities({
      definitionSourceStatus: "no_recorded_source",
      preferredLanguageTags: ["en", "en-GB"],
      ontologyReleaseSelection: {
        selectionKind: "latest_stable_releases",
        ontologyArtifactFamilyIds: ["universal/core", "universal/core"],
      },
      graphSelection: "source_graph",
      maximumResultCount: 1,
    });
    expect(page.returnedEntityCount).toBe(1);
    expect(page.matches[0].lexicalMatch).toBeUndefined();
    expect(page.nextCursor).not.toBeNull();
    const next = await query.searchOntologyEntities({
      cursor: page.nextCursor,
      definitionSourceStatus: "no_recorded_source",
      preferredLanguageTags: ["en", "en-GB"],
      ontologyReleaseSelection: reverseObjectMembers({
        selectionKind: "latest_stable_releases",
        ontologyArtifactFamilyIds: ["universal/core", "universal/core"],
      }),
      graphSelection: "source_graph",
      maximumResultCount: 1,
    });
    expect(next.snapshotRef).toEqual(page.snapshotRef);
    expect(next.matches[0].ontologyEntity.entityIri).not.toBe(
      page.matches[0].ontologyEntity.entityIri,
    );
    await expect(
      query.searchOntologyEntities({
        cursor: page.nextCursor,
        preferredLanguageTags: ["en-GB", "en"],
      }),
    ).rejects.toThrow(/criteria changed/u);
    for (const selection of [
      {
        selectionKind: "latest_stable_releases",
        ontologyArtifactFamilyIds: ["universal/core"],
      },
    ])
      await expect(
        query.searchOntologyEntities({
          cursor: page.nextCursor,
          ontologyReleaseSelection: selection,
          maximumResultCount: 1,
        }),
      ).rejects.toThrow(/criteria changed/u);
    await expect(
      query.searchOntologyEntities({
        cursor: page.nextCursor,
        queryText: "changed",
      }),
    ).rejects.toThrow();
    await expect(
      query.getOntologyEntityContext({
        entityIdentifier,
        snapshotRef: first.snapshotRef,
        graphSelection: "source_graph",
      }),
    ).rejects.toThrow();
  } finally {
    await query?.close();
    await rm(root, { recursive: true, force: true });
  }
}, 20000);
