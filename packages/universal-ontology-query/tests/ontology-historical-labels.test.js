import { readFile } from "node:fs/promises";
import oxigraph from "oxigraph";
import { createNodeOntologyQueryModule } from "../src/node.js";
import { loadOntologyDocument } from "../src/loadOntologyDocument.js";
import { documentProjectionPolicy } from "../src/ontologyDocumentProjectionPolicy.js";
import {
  createInMemoryOntologyQueryArtifactRepositoryFixture,
  createInMemoryOntologyReleaseArtifact,
} from "../../../tests/fixtures/ontology-query/createInMemoryOntologyQueryFixture.js";

const title = "http://purl.org/dc/terms/title";
const base = "https://haddenindustries.com/ontology/universal/";

test.each([
  ...[
    "20190201",
    "20190202",
    "20190204",
    "20190205",
    "20190208",
    "20190509",
    "20190531",
    "20190719",
    "20190730",
    "20200423",
  ].map((version) => [
    "extended",
    version,
    "BeiDouNavigationSatelliteSystem",
    "BeiDou Navigation Satellite System",
    null,
  ]),
  ["core", "20190201", "AccountNumber", "Account Number", "AccountNumber"],
])(
  "preserves original %s/%s historical labels in artifact context",
  async (series, version, localName, label, fallback) => {
    const source = await readFile(
      new URL(`../../../src/universal/${series}/${version}`, import.meta.url),
      "utf8",
    );
    const entityIri = `${base}${series}/${localName}`;
    const original = new oxigraph.Store();
    original.load(source, { format: "application/rdf+xml" });
    try {
      const authored = original.match(
        oxigraph.namedNode(entityIri),
        oxigraph.namedNode(title),
        null,
      );
      expect(authored).toHaveLength(1);
      expect(authored[0].object.value).toBe(label);
      expect(authored[0].object.language).toBe("en");
      expect(
        original
          .match(
            oxigraph.namedNode(entityIri),
            oxigraph.namedNode("http://www.w3.org/2000/01/rdf-schema#label"),
            null,
          )
          .map(({ object }) => object.value),
      ).toEqual(fallback ? [fallback] : []);
      const release = await createInMemoryOntologyReleaseArtifact({
        ontologyArtifactFamilyId: `universal/${series}`,
        versionTag: version,
        transformSource: () => source,
      });
      const { ontologyQueryArtifactRepository } =
        createInMemoryOntologyQueryArtifactRepositoryFixture([release]);
      const query = createNodeOntologyQueryModule({
        ontologyQueryArtifactRepository,
      });
      try {
        const resolution = await query.resolveOntologyEntity({
          entityIdentifier: {
            identifierKind: "preferred_label",
            identifierValue: label,
          },
          ontologyReleaseSelection: {
            selectionKind: "latest_stable_releases",
            ontologyArtifactFamilyIds: [`universal/${series}`],
          },
          entityDetailLevel: "full",
        });
        expect(resolution.resolutionStatus).toBe("found");
        expect(resolution.ontologyEntities[0].entityIri).toBe(entityIri);
        expect(
          resolution.ontologyEntities[0].sourceArtifactDescriptions[0]
            .preferredLabelAssertions,
        ).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              assertionPropertyIri: title,
              literalValue: expect.objectContaining({
                lexicalForm: label,
                languageTag: "en",
              }),
            }),
          ]),
        );
        const input = {
          rootSnapshotId: release.catalogRelease.snapshotId,
          entityIdentifier: {
            identifierKind: "entity_iri",
            identifierValue: entityIri,
          },
          graphSelection: "source_graph",
          depth: 0,
        };
        const context = await query.getOntologyEntityContext(input);
        const node = context.context.nodes.find(
          (node) => node.entityIri === entityIri,
        );
        expect(node.labels).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              predicateIri: title,
              sourceGraph: release.catalogRelease.snapshotId,
              object: expect.objectContaining({
                value: label,
                language: "en",
                datatype: authored[0].object.datatype.value,
              }),
            }),
          ]),
        );
        const titleAssertion = node.labels.find(
          (entry) => entry.predicateIri === title,
        );
        expect(titleAssertion.assertionRef).toMatch(/^[a-f0-9]{64}$/u);
        expect(
          node.definitions.every((entry) => entry.predicateIri !== title),
        ).toBe(true);
        const direct = await loadOntologyDocument({
          bytes: Buffer.from(source),
          documentIRI: `file:///unrelated/${series}/${version}`,
          format: "rdfxml",
          // Match direct stdio's default mode for legacy files with ambiguous OWL roles.
          parsingMode: "compatible",
        });
        try {
          const directNode = direct
            .getContext({ entityIdentifier: input.entityIdentifier, depth: 0 })
            .context.nodes.find((entry) => entry.entityIri === entityIri);
          expect(directNode.labels).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                predicateIri: title,
                sourceGraph: direct.snapshotId,
                object: titleAssertion.object,
              }),
            ]),
          );
        } finally {
          direct.close();
        }
      } finally {
        await query.close();
      }
    } finally {
      original.free();
    }
  },
  30000,
);

test("a historical filename lookalike cannot authorize UO interpretation", () => {
  for (const metadata of [
    {
      ontologyIRI: oxigraph.namedNode("https://example.com/universal/core/"),
      versionIRI: oxigraph.namedNode(`${base}core/20190201`),
    },
    {
      ontologyIRI: oxigraph.namedNode(`${base}core/`),
      versionIRI: oxigraph.namedNode(`${base}extended/20190201`),
    },
  ]) {
    const policy = documentProjectionPolicy(metadata);
    expect(policy.labelPredicates).not.toContain(title);
    expect(policy.definitionPredicates).not.toContain(
      "http://purl.org/dc/terms/description",
    );
    expect(policy.legacySources).toEqual([]);
  }
});

test("an arbitrary document at a historical filename retains standard annotation roles", async () => {
  const document = await loadOntologyDocument({
    bytes: Buffer.from(`@prefix owl: <http://www.w3.org/2002/07/owl#>.
      @prefix dct: <http://purl.org/dc/terms/>.
      @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#>.
      <https://example.com/ontology> a owl:Ontology;
        owl:versionIRI <https://example.com/ontology/20190201>.
      dct:title a owl:AnnotationProperty. dct:description a owl:AnnotationProperty.
      <urn:entity> a owl:Class; dct:title "Not a historical label"@en;
        dct:description "Not a historical definition"@en; rdfs:label "Standard label"@en.`),
    documentIRI: "file:///src/universal/core/20190201",
    format: "turtle",
    parsingMode: "preserve",
  });
  try {
    const node = document.getContext({
      entityIdentifier: {
        identifierKind: "entity_iri",
        identifierValue: "urn:entity",
      },
      depth: 0,
    }).context.nodes[0];
    expect(node.labels.map((entry) => entry.object.value)).toEqual([
      "Standard label",
    ]);
    expect(node.definitions).toEqual([]);
  } finally {
    document.close();
  }
});

test.each(["20260415", "20260610"])(
  "direct and artifact context retain the same declared ISO/IEC roles for %s",
  async (versionTag) => {
    const series = "iso-iec/11179/-3/ed-4";
    const source = await readFile(
      new URL(`../../../src/${series}/${versionTag}`, import.meta.url),
    );
    const entityIdentifier = {
      identifierKind: "entity_iri",
      identifierValue: `${versionTag === "20260415" ? "http://standards.iso.org/" : "https://haddenindustries.com/ontology/"}${series}/RegistrationState_previous_state`,
    };
    const release = await createInMemoryOntologyReleaseArtifact({
      ontologyArtifactFamilyId: series,
      versionTag,
      transformSource: () => source.toString("utf8"),
    });
    const query = createNodeOntologyQueryModule(
      createInMemoryOntologyQueryArtifactRepositoryFixture([release]),
    );
    const direct = await loadOntologyDocument({
      bytes: source,
      documentIRI: "file:///arbitrary/location",
      format: "rdfxml",
      parsingMode: "compatible",
    });
    try {
      const artifact = await query.getOntologyEntityContext({
        entityIdentifier,
        rootSnapshotId: release.catalogRelease.snapshotId,
        graphSelection: "source_graph",
        depth: 0,
      });
      const raw = direct.getContext({ entityIdentifier, depth: 0 });
      const labels = ({ context }) =>
        context.nodes[0].labels
          .map(({ predicateIri, object }) => [predicateIri, object.value])
          .sort();
      expect(labels(artifact)).toEqual([
        [title, "Previous State"],
        ["http://www.w3.org/2000/01/rdf-schema#label", "previous_state"],
      ]);
      expect(labels(raw)).toEqual(labels(artifact));
      const definitions = ({ context }) =>
        context.nodes[0].definitions
          .map(({ predicateIri, term }) => [predicateIri, term.value])
          .sort();
      expect(definitions(artifact)).not.toHaveLength(0);
      expect(definitions(raw)).toEqual(definitions(artifact));
    } finally {
      direct.close();
      await query.close();
    }
  },
);

test("the published ISO edition 3 v1 document retains original definition evidence", async () => {
  const series = "iso-iec/11179/-3/ed-3";
  const source = await readFile(
    new URL(`../../../src/${series}/v1`, import.meta.url),
  );
  const entityIdentifier = {
    identifierKind: "entity_iri",
    identifierValue: `http://standards.iso.org/${series}/booleanDatatype`,
  };
  const release = await createInMemoryOntologyReleaseArtifact({
    ontologyArtifactFamilyId: series,
    versionTag: "v1",
    transformSource: () => source.toString("utf8"),
  });
  const query = createNodeOntologyQueryModule(
    createInMemoryOntologyQueryArtifactRepositoryFixture([release]),
  );
  const direct = await loadOntologyDocument({
    bytes: source,
    documentIRI: "file:///arbitrary/location",
    format: "rdfxml",
    parsingMode: "compatible",
  });
  try {
    const artifact = await query.getOntologyEntityContext({
      entityIdentifier,
      rootSnapshotId: release.catalogRelease.snapshotId,
      graphSelection: "source_graph",
      depth: 0,
    });
    const raw = direct.getContext({ entityIdentifier, depth: 0 });
    const definitions = ({ context }) =>
      context.nodes[0].definitions
        .map(({ predicateIri, term }) => [predicateIri, term.value])
        .sort();
    expect(definitions(artifact)).not.toHaveLength(0);
    expect(definitions(raw)).toEqual(definitions(artifact));
    const distinctOntologyIri = documentProjectionPolicy({
      ontologyIRI: oxigraph.namedNode(`http://standards.iso.org/${series}/`),
      versionIRI: oxigraph.namedNode(`http://standards.iso.org/${series}/v1`),
    });
    expect(distinctOntologyIri.interpretation).toBe(
      "unverified_release_metadata",
    );
    for (const other of [
      `http://standards.iso.org/${series}/v2`,
      `${base}core/v1`,
    ]) {
      const policy = documentProjectionPolicy({
        ontologyIRI: oxigraph.namedNode(other.slice(0, other.lastIndexOf("/"))),
        versionIRI: oxigraph.namedNode(other),
      });
      expect(policy.interpretation).toBe("unverified_release_metadata");
    }
  } finally {
    direct.close();
    await query.close();
  }
});

test("historical context and lexical queries retain the same original SKOS definition", async () => {
  const versionTag = "20260610";
  const definition = "A lexical witness for a historical snapshot.";
  const release = await createInMemoryOntologyReleaseArtifact({
    ontologyArtifactFamilyId: "universal/core",
    versionTag,
    transformSource: (source) =>
      source.replace(/(<skos:definition\b[^>]*>)[^<]*/u, `$1${definition}`),
  });
  const query = createNodeOntologyQueryModule(
    createInMemoryOntologyQueryArtifactRepositoryFixture([release]),
  );
  const entityIdentifier = {
    identifierKind: "entity_iri",
    identifierValue: "https://example.com/ontology/test/Person",
  };
  const ontologyReleaseSelection = {
    selectionKind: "specified_releases",
    ontologyReleases: [
      { ontologyArtifactFamilyId: "universal/core", versionTag },
    ],
  };
  try {
    const context = await query.getOntologyEntityContext({
      entityIdentifier,
      ontologyReleaseSelection,
      graphSelection: "source_graph",
      depth: 0,
    });
    expect(
      context.context.nodes[0].definitions.map(({ term }) => term.value),
    ).toContain(definition);
    const resolved = await query.resolveOntologyEntity({
      entityIdentifier,
      ontologyReleaseSelection,
      entityDetailLevel: "full",
    });
    expect(
      resolved.ontologyEntities[0].sourceArtifactDescriptions[0].lexicalDefinitionAssertions.map(
        ({ literalValue }) => literalValue.lexicalForm,
      ),
    ).toContain(definition);
    const page = await query.searchOntologyEntities({
      queryText: "lexical witness",
      ontologyReleaseSelection,
      graphSelection: "source_graph",
    });
    expect(
      page.matches.find(
        ({ lexicalMatch }) =>
          lexicalMatch?.matchedOntologyValue?.literalValue?.lexicalForm ===
          definition,
      ),
    ).toBeDefined();
  } finally {
    await query.close();
  }
});
