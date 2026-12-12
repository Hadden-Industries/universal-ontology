import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { createOntologyBuildAssets } from "../../scripts/build/ontologyAssets.js";
import {
  OntologyQueryCatalogSchema,
  OntologyReleaseQueryIndexSchema,
} from "universal-ontology-query/schemas";

const RDF_XML = `<?xml version="1.0" encoding="utf-8"?>
<rdf:RDF
  xml:base="https://haddenindustries.com/ontology/universal/core/"
  xmlns:dcterms="http://purl.org/dc/terms/"
  xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"
  xmlns:owl="http://www.w3.org/2002/07/owl#"
  xmlns:skos="http://www.w3.org/2004/02/skos/core#">
  <owl:Ontology rdf:about="">
    <owl:imports rdf:resource="https://haddenindustries.com/ontology/universal/reference-data/20260101" />
  </owl:Ontology>
  <owl:Class rdf:about="Thing">
    <dcterms:identifier>urn:uuid:6cc43e8b-3eb3-43f1-80bd-b643a27f1c32</dcterms:identifier>
    <skos:prefLabel xml:lang="en">Thing</skos:prefLabel>
  </owl:Class>
</rdf:RDF>
`;

const EXPECTED_CSV = [
  "Entity Type,UUID,URI,Preferred Label,Definition,Sources,References,Creator,Created At,Modified At,Superclasses,Class of Named Individual",
  "Class,6cc43e8b-3eb3-43f1-80bd-b643a27f1c32,https://haddenindustries.com/ontology/universal/core/Thing,Thing,,,,,,,,",
].join("\n");

const LEGACY_RDF_XML = `<?xml version="1.0" encoding="utf-8"?>
<rdf:RDF
  xml:base="https://haddenindustries.com/ontology/universal/core/"
  xmlns:dcterms="http://purl.org/dc/terms/"
  xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"
  xmlns:owl="http://www.w3.org/2002/07/owl#">
  <owl:Ontology rdf:about="">
    <owl:imports rdf:resource="https://haddenindustries.com/ontology/universal/reference-data/20260610" />
  </owl:Ontology>
  <owl:Class rdf:about="LegacyThing">
    <dcterms:title xml:lang="en">Legacy Thing</dcterms:title>
  </owl:Class>
</rdf:RDF>
`;

const REFERENCE_DATA = `<rdf:RDF
  xmlns:owl="http://www.w3.org/2002/07/owl#"
  xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <owl:Ontology rdf:about="https://haddenindustries.com/ontology/universal/reference-data/"/>
</rdf:RDF>`;

async function ontologySource(root, outputPath, content = RDF_XML) {
  const sourcePath = join(root, ...outputPath.split("/"));
  await mkdir(dirname(sourcePath), { recursive: true });
  await writeFile(sourcePath, content);
  return { sourcePath, outputPath };
}

test("renders JSON-LD and CSV for every current source and generated alias", async () => {
  const root = await mkdtemp(join(tmpdir(), "uo-jsonld-assets-"));

  try {
    const source = await ontologySource(root, "universal/core/20260701");
    const dependency = await ontologySource(
      root,
      "universal/reference-data/20260101",
      REFERENCE_DATA,
    );
    const assets = await createOntologyBuildAssets({
      ontologySources: [source, dependency],
      workerCount: 2,
    });

    const nonQueryAssetPaths = [...assets.keys()]
      .filter((assetPath) => assetPath.startsWith("universal/core/"))
      .sort();

    expect(nonQueryAssetPaths).toEqual([
      "universal/core/20260701.csv",
      "universal/core/20260701.jsonld",
      "universal/core/latest",
      "universal/core/latest-unstable",
      "universal/core/latest-unstable.csv",
      "universal/core/latest-unstable.jsonld",
      "universal/core/latest.csv",
      "universal/core/latest.jsonld",
    ]);

    expect(assets.has("query/v1/catalog.json")).toBe(true);
    const catalogContent = assets.get("query/v1/catalog.json");
    const catalog = OntologyQueryCatalogSchema.parse(
      JSON.parse(catalogContent.toString("utf8")),
    );
    const catalogSha256 = createHash("sha256")
      .update(catalogContent)
      .digest("hex");
    expect(assets.get(`query/v1/catalogs/${catalogSha256}.json`)).toEqual(
      catalogContent,
    );
    expect(
      [...assets.keys()].some((assetPath) =>
        assetPath.startsWith("query/v1/channels/"),
      ),
    ).toBe(false);
    expect(catalog.releases).toHaveLength(2);
    const releaseCatalogEntry = catalog.releases.find(
      ({ ontologyArtifactFamilyId }) =>
        ontologyArtifactFamilyId === "universal/core",
    );
    expect(releaseCatalogEntry).toMatchObject({
      ontologyArtifactFamilyId: "universal/core",
      versionTag: "20260701",
      latestStableRelease: true,
      sourceArtifactRelativePath: "universal/core/20260701",
    });

    const releaseAssetPath = `query/v1/${releaseCatalogEntry.queryIndexRelativePath}`;
    const releaseContent = assets.get(releaseAssetPath);
    expect(releaseContent).toBeDefined();
    expect(
      OntologyReleaseQueryIndexSchema.parse(
        JSON.parse(releaseContent.toString("utf8")),
      ).resolvedOntologyRelease,
    ).toMatchObject({
      ontologyArtifactFamilyId: "universal/core",
      versionTag: "20260701",
    });
    expect(createHash("sha256").update(releaseContent).digest("hex")).toBe(
      releaseCatalogEntry.queryIndexSha256,
    );
    expect(assets.get("universal/core/latest")).toEqual(
      Buffer.from(RDF_XML, "utf8"),
    );
    const unstableDocument = JSON.parse(
      assets.get("universal/core/latest-unstable.jsonld").toString("utf8"),
    );
    expect(unstableDocument).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          "http://www.w3.org/2002/07/owl#imports": [
            {
              "@id":
                "https://haddenindustries.com/ontology/universal/reference-data/latest-unstable",
            },
          ],
        }),
      ]),
    );

    for (const outputPath of [
      "universal/core/20260701.jsonld",
      "universal/core/latest.jsonld",
      "universal/core/latest-unstable.jsonld",
    ]) {
      const content = assets.get(outputPath);
      expect(Buffer.isBuffer(content)).toBe(true);
      expect(() => JSON.parse(content.toString("utf8"))).not.toThrow();
    }

    for (const outputPath of [
      "universal/core/20260701.csv",
      "universal/core/latest.csv",
      "universal/core/latest-unstable.csv",
    ]) {
      expect(assets.get(outputPath)).toEqual(Buffer.from(EXPECTED_CSV, "utf8"));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("uses the source version when generating a historical CSV asset", async () => {
  const root = await mkdtemp(join(tmpdir(), "uo-legacy-csv-assets-"));

  try {
    const source = await ontologySource(
      root,
      "universal/core/20260610",
      LEGACY_RDF_XML,
    );
    const dependency = await ontologySource(
      root,
      "universal/reference-data/20260610",
      REFERENCE_DATA,
    );
    const assets = await createOntologyBuildAssets({
      ontologySources: [source, dependency],
      workerCount: 1,
    });
    const csv = assets.get("universal/core/20260610.csv").toString("utf8");

    expect(csv).toContain(
      "https://haddenindustries.com/ontology/universal/core/LegacyThing,Legacy Thing,",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects an invalid ontology asset worker count", async () => {
  await expect(
    createOntologyBuildAssets({ ontologySources: [], workerCount: 0 }),
  ).rejects.toThrow(/workerCount must be a positive integer/u);
});

test("derives a build-time base IRI for a baseless full ontology", async () => {
  const root = await mkdtemp(join(tmpdir(), "uo-baseless-full-"));
  const baselessRdfXml = `<?xml version="1.0" encoding="utf-8"?>
<rdf:RDF
  xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"
  xmlns:owl="http://www.w3.org/2002/07/owl#">
  <owl:Class rdf:about="Term" />
</rdf:RDF>
`;

  try {
    const source = await ontologySource(
      root,
      "iso-iec/11179/-3/ed-4/20260714-full",
      baselessRdfXml,
    );
    const assets = await createOntologyBuildAssets({
      ontologySources: [source],
    });
    const document = JSON.parse(
      assets.get("iso-iec/11179/-3/ed-4/20260714-full.jsonld").toString("utf8"),
    );
    const queryCatalog = OntologyQueryCatalogSchema.parse(
      JSON.parse(assets.get("query/v1/catalog.json").toString("utf8")),
    );

    expect(document).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          "@id":
            "https://haddenindustries.com/ontology/iso-iec/11179/-3/ed-4/Term",
        }),
      ]),
    );
    expect(queryCatalog.releases).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
