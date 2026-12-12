import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { generateOntologyAliases } from "../../scripts/build/ontologyAliases.js";
import { addOntologyReferences } from "../../scripts/build/buildWebsiteCandidate.js";
import { parseRdfXmlToQuads } from "../../scripts/rdfXmlToJsonLd.js";
import { createOntologyQueryArtifacts } from "../../scripts/build/createOntologyQueryArtifacts.js";

async function ontologySource(root, outputPath, content) {
  const sourcePath = join(root, ...outputPath.split("/"));
  await mkdir(dirname(sourcePath), { recursive: true });
  await writeFile(sourcePath, content);
  return { sourcePath, outputPath };
}

const EMPTY_ONTOLOGY =
  '<owl:Ontology xmlns:owl="http://www.w3.org/2002/07/owl#"/>';

test("selects the binary-greatest exact eight-digit version for each stable alias", async () => {
  const root = await mkdtemp(join(tmpdir(), "uo-aliases-"));

  try {
    const sources = [
      await ontologySource(root, "iso-iec/11179/-3/ed-3/20230510", "older"),
      await ontologySource(
        root,
        "iso-iec/11179/-3/ed-3/20230808",
        "correct latest",
      ),
      await ontologySource(
        root,
        "iso-iec/11179/-3/ed-3/20240101-full",
        "newer full variant",
      ),
      await ontologySource(root, "iso-iec/11179/-3/ed-3/v1", "named version"),
      await ontologySource(root, "iso/example/20250101", "first iso"),
      await ontologySource(root, "iso/example/20251231", "last iso"),
    ];

    const aliases = await generateOntologyAliases({
      ontologySources: sources,
    });

    expect([...aliases.keys()]).toEqual([
      "iso-iec/11179/-3/ed-3/latest",
      "iso/example/latest",
    ]);
    expect(aliases.get("iso-iec/11179/-3/ed-3/latest").toString("utf8")).toBe(
      "correct latest",
    );
    expect(aliases.get("iso/example/latest").toString("utf8")).toBe("last iso");
    expect(aliases.has("iso-iec/11179/-3/ed-3/latest-unstable")).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rewrites every internal import in Universal unstable aliases without changing other bytes", async () => {
  const root = await mkdtemp(join(tmpdir(), "uo-unstable-alias-"));
  const stable = [
    '\uFEFF<?xml version="1.0" encoding="utf-8"?>',
    '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:r="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:owl="http://www.w3.org/2002/07/owl#" xmlns:o="http://www.w3.org/2002/07/owl#">',
    '<!-- Café 🧪 <owl:imports rdf:resource="https://haddenindustries.com/ontology/universal/comment/20260714"/> -->',
    '  <owl:Ontology xml:base="https://haddenindustries.com/ontology/" rdf:about="https://haddenindustries.com/ontology/universal/core/">',
    '    <owl:versionIRI rdf:resource="https://haddenindustries.com/ontology/universal/core/20260714"/>',
    '    <owl:imports rdf:resource="https://haddenindustries.com/ontology/universal/reference-data/20260714"/>',
    "    <o:imports r:resource = 'https://haddenindustries.com/ontology/universal/extended/2026062&#54;'/>",
    '    <o:imports r:resource="iso-iec/11179/-3/ed-4/20260714"/>',
    '    <o:imports><rdf:Description r:about="https://haddenindustries.com/ontology/universal/reference-data/20260714"/></o:imports>',
    '    <owl:imports rdf:resource="https://www.w3.org/2002/07/owl"/>',
    '    <owl:imports rdf:resource="https://haddenindustriesXcom/ontology/universal/core/20260714"/>',
    "  </owl:Ontology>",
    "</rdf:RDF>",
    "",
  ].join("\r\n");
  const expectedUnstable = [
    '\uFEFF<?xml version="1.0" encoding="utf-8"?>',
    '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:r="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:owl="http://www.w3.org/2002/07/owl#" xmlns:o="http://www.w3.org/2002/07/owl#">',
    '<!-- Café 🧪 <owl:imports rdf:resource="https://haddenindustries.com/ontology/universal/comment/20260714"/> -->',
    '  <owl:Ontology xml:base="https://haddenindustries.com/ontology/" rdf:about="https://haddenindustries.com/ontology/universal/core/">',
    '    <owl:versionIRI rdf:resource="https://haddenindustries.com/ontology/universal/core/20260714"/>',
    '    <owl:imports rdf:resource="https://haddenindustries.com/ontology/universal/reference-data/latest-unstable"/>',
    "    <o:imports r:resource = 'https://haddenindustries.com/ontology/universal/extended/latest-unstable'/>",
    '    <o:imports r:resource="https://haddenindustries.com/ontology/iso-iec/11179/-3/ed-4/latest"/>',
    '    <o:imports><rdf:Description r:about="https://haddenindustries.com/ontology/universal/reference-data/latest-unstable"/></o:imports>',
    '    <owl:imports rdf:resource="https://www.w3.org/2002/07/owl"/>',
    '    <owl:imports rdf:resource="https://haddenindustriesXcom/ontology/universal/core/20260714"/>',
    "  </owl:Ontology>",
    "</rdf:RDF>",
    "",
  ].join("\r\n");

  try {
    const source = await ontologySource(
      root,
      "universal/core/20260714",
      stable,
    );
    const aliases = await generateOntologyAliases({
      ontologySources: [
        source,
        ...(await Promise.all(
          [
            "universal/reference-data/20260714",
            "universal/extended/20260626",
            "iso-iec/11179/-3/ed-4/20260714",
          ].map((path) => ontologySource(root, path, EMPTY_ONTOLOGY)),
        )),
      ],
    });

    expect(aliases.get("universal/core/latest")).toEqual(
      Buffer.from(stable, "utf8"),
    );
    expect(aliases.get("universal/core/latest-unstable")).toEqual(
      Buffer.from(expectedUnstable, "utf8"),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("preserves external-only imports and refuses absent internal routes", async () => {
  const root = await mkdtemp(join(tmpdir(), "uo-alias-imports-"));
  const render = (iri) =>
    `<owl:Ontology xmlns:owl="http://www.w3.org/2002/07/owl#" xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><owl:imports rdf:resource="${iri}"/></owl:Ontology>`;
  try {
    const external = render("https://example.org/vocabulary");
    const source = await ontologySource(
      root,
      "universal/core/20260714",
      external,
    );
    const aliases = await generateOntologyAliases({
      ontologySources: [source],
    });
    expect(aliases.get("universal/core/latest-unstable")).toEqual(
      Buffer.from(external),
    );

    await writeFile(
      source.sourcePath,
      render(
        "https://haddenindustries.com/ontology/universal/missing/20260714",
      ),
    );
    await expect(
      generateOntologyAliases({ ontologySources: [source] }),
    ).rejects.toThrow(/missing\/20260714/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("keeps local entities and reified imports with Unicode, quotes and stable-only routes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "uo-alias-reified-"));
  const root = "https://haddenindustries.com/ontology/";
  const family = "universal/Eve's-café";
  const resourceValue = `${root}universal/Eve&apos;s-&family;/20260101`;
  const stable = `<?xml version="1.0"?>
<!DOCTYPE rdf:RDF [<!ENTITY family "café"><!ENTITY label "keep me">]>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:owl="http://www.w3.org/2002/07/owl#" xmlns:rdfs="http://www.w3.org/2000/01/rdf-schema#">
  <owl:Ontology rdf:about="${root}universal/core/">
    <owl:imports rdf:ID="firstImport" rdf:resource='${resourceValue}'/>
    <owl:imports rdf:resource="${root}iso/example/20260101"/>
    <rdfs:label>&label;</rdfs:label>
  </owl:Ontology>
</rdf:RDF>`;
  const expected = stable
    .replace(
      resourceValue,
      `${root}universal/Eve&apos;s-caf%C3%A9/latest-unstable`,
    )
    .replace(`${root}iso/example/20260101`, `${root}iso/example/latest`);
  try {
    const ontologySources = await Promise.all([
      ontologySource(directory, "universal/core/20260101", stable),
      ontologySource(directory, `${family}/20260101`, EMPTY_ONTOLOGY),
      ontologySource(directory, "iso/example/20260101", EMPTY_ONTOLOGY),
    ]);
    const aliases = await generateOntologyAliases({ ontologySources });
    expect(aliases.get("universal/core/latest-unstable").toString("utf8")).toBe(
      expected,
    );
    expect(aliases.get("universal/core/latest").toString("utf8")).toBe(stable);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("preserves a no-import Universal source in both ordinary aliases", async () => {
  const root = await mkdtemp(join(tmpdir(), "uo-empty-unstable-alias-"));

  try {
    const source = await ontologySource(
      root,
      "universal/core/20260714",
      '<owl:Ontology xmlns:owl="http://www.w3.org/2002/07/owl#"><!-- <owl:imports rdf:resource="https://haddenindustries.com/ontology/universal/core/20260714"/> --></owl:Ontology>',
    );

    const aliases = await generateOntologyAliases({
      ontologySources: [source],
    });
    expect(aliases.get("universal/core/latest-unstable")).toEqual(
      aliases.get("universal/core/latest"),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("resolves active numeric entity declarations and website routes without touching XML literals", async () => {
  const root = await mkdtemp(join(tmpdir(), "uo-alias-xml-semantics-"));
  const realTarget = "&published;universal/&dep;/20260101";
  const literal =
    '<owl:imports xml:base="invalid base" rdf:ID="do not touch"/>';
  const source = `<!DOCTYPE rdf:RDF [
    <?example <!ENTITY dep "other">?>
    <!ENTITY % sample '<!ENTITY dep "other">'>
    <!ENTITY dep "dep">
    <!-- <!ENTITY dep "other"> -->
    <!ENTITY unused "O&#39;Brien">
    <!ENTITY label "Fish &amp; Chips">
    <!ENTITY quoted "Fish &quot; Chips">
    <!ENTITY whitespace "A&#xD;&amp;B">
    <!ENTITY tab "O'Brien&#x9;Lab">
    <!ENTITY published "https://HADDENINDUSTRIES.COM:443/ontology&#47;">
    ]>
    <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:owl="http://www.w3.org/2002/07/owl#" xmlns:rdfs="http://www.w3.org/2000/01/rdf-schema#">
    <owl:Ontology rdf:about="" rdfs:label="&tab;" rdfs:comment="A&#x9;B">
      <owl:imports rdf:resource="${realTarget}"/>
      <owl:imports rdf:resource="https://vocab.2026/test?view=preview"/>
      <rdfs:label>&label;</rdfs:label>
      <rdfs:label>&tab;</rdfs:label>
      <rdfs:label rdf:parseType="Literal">${literal}<span title="&quoted;">&label;</span></rdfs:label>
      <rdfs:label rdf:parseType="Literal"><span title="A&#x9;&#xA;&#xD;">&whitespace;</span></rdfs:label>
    </owl:Ontology>
    </rdf:RDF>`;
  try {
    const ontologySources = await Promise.all([
      ontologySource(root, "universal/Some Family/20260101", source),
      ontologySource(root, "universal/dep/20260101", EMPTY_ONTOLOGY),
      ontologySource(root, "universal/other/20260101", EMPTY_ONTOLOGY),
    ]);
    const aliases = await generateOntologyAliases({ ontologySources });
    expect(
      aliases.get("universal/Some Family/latest-unstable").toString("utf8"),
    ).toBe(
      source.replace(
        realTarget,
        "https://haddenindustries.com/ontology/universal/dep/latest-unstable",
      ),
    );
    const graph = await parseRdfXmlToQuads({
      rdfXml: aliases.get("universal/Some Family/latest-unstable"),
      sourceName: "alias with literal markup",
      fallbackBaseIri:
        "https://haddenindustries.com/ontology/universal/Some%20Family/",
    });
    const labels = graph
      .filter(({ predicate }) => predicate.value.endsWith("#label"))
      .map(({ object }) => object.value);
    expect(labels).toContain("Fish & Chips");
    expect(labels).toContain("O'Brien Lab");
    expect(labels).toContain("O'Brien\tLab");
    expect(
      graph.find(({ predicate }) => predicate.value.endsWith("#comment")).object
        .value,
    ).toBe("A\tB");
    expect(labels.find((value) => value.includes("<span"))).toContain(
      '<span title="Fish &quot; Chips">Fish &amp; Chips</span>',
    );
    expect(labels).toContain(
      '<span title="A&#x9;&#xA;&#xD;">A&#xD;&amp;B</span>',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("refuses a generated entity reference when deciding an import target", async () => {
  const root = await mkdtemp(join(tmpdir(), "uo-alias-entity-refusal-"));
  const base = "https://haddenindustries.com/ontology/universal/";
  try {
    const source = `<!DOCTYPE rdf:RDF [<!ENTITY dep "a&#38;amp;b">]>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:owl="http://www.w3.org/2002/07/owl#">
  <owl:Ontology rdf:about=""><owl:imports rdf:resource="${base}&dep;/20260101"/></owl:Ontology>
</rdf:RDF>`;
    const ontologySources = await Promise.all([
      ontologySource(root, "universal/core/20260101", source),
      ontologySource(root, "universal/a&b/20260101", EMPTY_ONTOLOGY),
      ontologySource(root, "universal/a&amp;b/20260101", EMPTY_ONTOLOGY),
      ontologySource(root, "universal/a&/20260101", EMPTY_ONTOLOGY),
    ]);
    await expect(generateOntologyAliases({ ontologySources })).rejects.toThrow(
      /local XML entity requiring additional expansion/u,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.each([
  [
    "markup-producing entity",
    '<!ENTITY extra "<owl:imports rdf:resource=&#34;https://example.test/20260101&#34;/>">',
    "&extra;",
  ],
  [
    "namespace entity needing a second expansion",
    '<!ENTITY hash "#"><!ENTITY owl "http://www.w3.org/2002/07/owl&hash;">',
    '<o:imports xmlns:o="&owl;" rdf:resource="https://example.test/20260101"/>',
  ],
])(
  "refuses a referenced %s before deciding that a document has no imports",
  async (_name, declaration, property) => {
    const root = await mkdtemp(join(tmpdir(), "uo-alias-expansion-"));
    try {
      const source = `<!DOCTYPE rdf:RDF [${declaration}]>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:owl="http://www.w3.org/2002/07/owl#">
  <owl:Ontology rdf:about="">${property}</owl:Ontology>
</rdf:RDF>`;
      const ontologySources = [
        await ontologySource(root, "universal/core/20260101", source),
      ];
      await expect(
        generateOntologyAliases({ ontologySources }),
      ).rejects.toThrow(/local XML entity requiring additional expansion/u);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("resolves an independent base and preserves absolute foreign imports beside a base entity", async () => {
  const root = await mkdtemp(join(tmpdir(), "uo-alias-independent-base-"));
  const published = "https://haddenindustries.com/ontology/universal/dep/";
  const relative = 'rdf:resource="20260101"';
  const source = `<!DOCTYPE rdf:RDF [<!ENTITY base "https://example.test/a&amp;b/">]>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:owl="http://www.w3.org/2002/07/owl#">
  <owl:Ontology rdf:about="" xml:base="&base;">
    <owl:imports rdf:resource="https://example.test/foreign"/>
    <owl:imports xml:base="${published}" ${relative}/>
  </owl:Ontology>
</rdf:RDF>`;
  try {
    const ontologySources = await Promise.all([
      ontologySource(root, "universal/core/20260101", source),
      ontologySource(root, "universal/dep/20260101", EMPTY_ONTOLOGY),
    ]);
    const aliases = await generateOntologyAliases({ ontologySources });
    expect(aliases.get("universal/core/latest-unstable").toString("utf8")).toBe(
      source.replace(relative, `rdf:resource="${published}latest-unstable"`),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("query coverage matches encoded publication routes and retains authored import values", async () => {
  const root = await mkdtemp(join(tmpdir(), "uo-alias-query-routes-"));
  const publication = "https://haddenindustries.com/ontology/";
  const destinations = ["universal/A&B/20260101", "universal/A+B/20260101"];
  const decoratedImport = `${publication}${destinations[1]}?view=preview`;
  const dependency = `<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:owl="http://www.w3.org/2002/07/owl#">
    <owl:Ontology rdf:about=""/>
  </rdf:RDF>`;
  const source = `<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:owl="http://www.w3.org/2002/07/owl#">
    <owl:Ontology rdf:about="">
      ${destinations.map((route) => `<owl:imports rdf:resource="${publication}${route.replaceAll("&", "&amp;")}"/>`).join("")}
      <owl:imports rdf:resource="${decoratedImport}"/>
    </owl:Ontology>
  </rdf:RDF>`;
  try {
    const ontologySources = await Promise.all([
      ontologySource(root, "universal/core/20260101", source),
      ...destinations.map((route) => ontologySource(root, route, dependency)),
    ]);
    const { catalog } = await createOntologyQueryArtifacts({
      ontologySources,
      workerCount: 1,
    });
    const releases = new Map(
      catalog.releases.map((release) => [
        release.sourceArtifactRelativePath,
        release,
      ]),
    );
    const coreRelease = releases.get("universal/core/20260101");
    expect(coreRelease.importCoverage.unresolved).toEqual([
      { importIri: decoratedImport, reason: "not_catalogued" },
    ]);
    expect(coreRelease.importCoverage.resolved).toEqual(
      destinations.map((route) => ({
        importIri: publication + route,
        snapshotId: releases.get(route).snapshotId,
      })),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.each(["?view=preview&amp;lang=en", "#edition"])(
  "refuses to rewrite an internal import qualified by %s",
  async (suffix) => {
    const root = await mkdtemp(join(tmpdir(), "uo-alias-qualified-"));
    const target =
      "https://haddenindustries.com/ontology/universal/dep/20260101";
    try {
      const source = `<!DOCTYPE rdf:RDF [<!ENTITY suffix "${suffix}">]>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:owl="http://www.w3.org/2002/07/owl#">
  <owl:Ontology rdf:about=""><owl:imports rdf:resource="${target}&suffix;"/></owl:Ontology>
</rdf:RDF>`;
      const ontologySources = await Promise.all([
        ontologySource(root, "universal/core/20260101", source),
        ontologySource(root, "universal/dep/20260101", EMPTY_ONTOLOGY),
      ]);
      await expect(
        generateOntologyAliases({ ontologySources }),
      ).rejects.toThrow(/decorated internal import requires an exact target/u);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("keeps qualified and undecodable import IRIs behind exact catalog bindings", async () => {
  const root = await mkdtemp(join(tmpdir(), "uo-query-exact-routes-"));
  const publicRoot = "https://haddenindustries.com/ontology/universal/";
  const bare = `${publicRoot}dep/20260101`;
  const decorated = `${bare}?view=preview`;
  const undecodable = `${publicRoot}%E9/20260101`;
  const unbound = `${publicRoot}%EF/20260101`;
  const xml = (
    imports = [],
  ) => `<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:owl="http://www.w3.org/2002/07/owl#">
    <owl:Ontology rdf:about="">
      ${imports.map((iri) => `<owl:imports rdf:resource="${iri}"/>`).join("")}
    </owl:Ontology>
  </rdf:RDF>`;
  try {
    const source = join(root, "src");
    const [main, preview, special] = await Promise.all([
      ontologySource(
        source,
        "universal/core/20260101",
        xml([bare, decorated, undecodable, unbound]),
      ),
      ontologySource(source, "universal/dep/20260101", xml()),
      ontologySource(source, "universal/special/20260101", xml()),
    ]);
    const { catalog } = await createOntologyQueryArtifacts({
      ontologySources: [main],
      workerCount: 1,
      repositoryRoot: root,
      sourceCatalog: {
        sha256: "a".repeat(64),
        bindings: new Map([
          [decorated, preview.sourcePath],
          [undecodable, special.sourcePath],
        ]),
      },
    });
    const byUrl = new Map(
      catalog.releases.map((release) => [release.sourceArtifactUrl, release]),
    );
    const coverage = catalog.releases.find(
      (release) => release.sourceArtifactRelativePath === main.outputPath,
    ).importCoverage;
    expect(coverage.resolved).toEqual(
      [undecodable, decorated].map((importIri) => ({
        importIri,
        snapshotId: byUrl.get(importIri).snapshotId,
      })),
    );
    expect(coverage.unresolved).toEqual(
      [unbound, bare].map((importIri) => ({
        importIri,
        reason: "not_catalogued",
      })),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects malformed percent escapes before producing a query dataset", async () => {
  const root = await mkdtemp(join(tmpdir(), "uo-query-invalid-path-"));
  const malformed =
    "https://haddenindustries.com/ontology/universal/%ZZ/20260101";
  try {
    const source = `<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:owl="http://www.w3.org/2002/07/owl#">
  <owl:Ontology rdf:about=""><owl:imports rdf:resource="${malformed}"/></owl:Ontology>
</rdf:RDF>`;
    const ontologySources = [
      await ontologySource(root, "universal/core/20260101", source),
    ];
    await expect(
      createOntologyQueryArtifacts({ ontologySources, workerCount: 1 }),
    ).rejects.toThrow(/malformed percent escape/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.each([
  ["a-preview", "b-exact"],
  ["b-preview", "a-exact"],
])(
  "recognizes a reached bare catalog binding independent of capture order (%s, %s)",
  async (previewRoot, exactRoot) => {
    const root = await mkdtemp(join(tmpdir(), "uo-query-shared-import-route-"));
    const base = "https://haddenindustries.com/ontology/universal";
    const bare = `${base}/dep/20260101`;
    const preview = `${bare}?view=preview`;
    const encoded = `${base}/%64ep/20260101`;
    const xml = (
      iri,
    ) => `<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:owl="http://www.w3.org/2002/07/owl#">
      <owl:Ontology rdf:about="">${iri ? `<owl:imports rdf:resource="${iri}"/>` : ""}</owl:Ontology>
    </rdf:RDF>`;
    try {
      const source = join(root, "src");
      const dependency = await ontologySource(
        source,
        "universal/dep/20260101",
        xml(),
      );
      const ontologySources = await Promise.all([
        ontologySource(
          source,
          `universal/${previewRoot}/20260101`,
          xml(preview),
        ),
        ontologySource(source, `universal/${exactRoot}/20260101`, xml(bare)),
        ontologySource(source, "universal/z-encoded/20260101", xml(encoded)),
      ]);
      const { catalog } = await createOntologyQueryArtifacts({
        ontologySources,
        repositoryRoot: root,
        workerCount: 1,
        sourceCatalog: {
          sha256: "a".repeat(64),
          bindings: new Map([
            [preview, dependency.sourcePath],
            [bare, dependency.sourcePath],
          ]),
        },
      });
      const actual = catalog.releases.find(
        ({ sourceArtifactRelativePath }) =>
          sourceArtifactRelativePath === dependency.outputPath,
      );
      const encodedRequest = catalog.releases.find(
        ({ sourceArtifactRelativePath }) =>
          sourceArtifactRelativePath === "universal/z-encoded/20260101",
      );
      expect(encodedRequest.importCoverage.resolved).toEqual([
        { importIri: encoded, snapshotId: actual.snapshotId },
      ]);
      expect(encodedRequest.importCoverage.unresolved).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("a reserved path character has the same relative import base in aliases and website references", async () => {
  const root = await mkdtemp(join(tmpdir(), "uo-alias-relative-base-"));
  const name = "universal/A#B";
  const relative = "dep/20260101";
  const source = `<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:owl="http://www.w3.org/2002/07/owl#">
    <owl:Ontology rdf:about=""><owl:imports rdf:resource="${relative}"/></owl:Ontology>
  </rdf:RDF>`;
  try {
    const ontologySources = await Promise.all([
      ontologySource(root, `${name}/20260101`, source),
      ontologySource(root, `${name}/${relative}`, EMPTY_ONTOLOGY),
      ontologySource(root, `universal/${relative}`, EMPTY_ONTOLOGY),
    ]);
    const aliases = await generateOntologyAliases({ ontologySources });
    for (const [path, content] of aliases)
      await ontologySource(root, path, content);
    const members = new Map(
      [
        "ontology.html",
        ...[
          ...ontologySources.map(({ outputPath }) => outputPath),
          ...aliases.keys(),
        ].flatMap((path) => [path, `${path}.jsonld`, `${path}.csv`]),
      ].map((path) => [path, { references: new Set() }]),
    );
    await addOntologyReferences(
      members,
      ontologySources,
      { candidates: [] },
      root,
    );
    for (const source of [`${name}/20260101`, `${name}/latest`])
      expect(members.get(source).references).toContain(`${name}/${relative}`);
    expect(members.get(`${name}/latest-unstable`).references).toContain(
      `${name}/dep/latest-unstable`,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
