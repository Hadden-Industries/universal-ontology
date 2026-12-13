import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
  lstat,
  symlink,
  rename,
  realpath,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { generateOntologyQueryIndexes } from "../../scripts/generateOntologyQueryIndexes.js";
import {
  beginOntologyQueryPublication,
  releaseOntologyQueryPublication,
} from "../../scripts/ontologyQueryPublicationOwnership.js";
import { jest } from "@jest/globals";

// Some cases execute two complete native Vite builds in child processes.
jest.setTimeout(30000);

async function fileLinkAvailable() {
  const probe = await mkdtemp(join(tmpdir(), "uo-owner-file-link-"));
  try {
    await writeFile(join(probe, "target"), "native file-link capability");
    try {
      await symlink(join(probe, "target"), join(probe, "link"), "file");
      return true;
    } catch (error) {
      if (
        process.platform !== "win32" ||
        !["EPERM", "EACCES"].includes(error.code)
      )
        throw error;
      console.warn(
        `Native file links unavailable (${error.code}); recorded v1 directory-alias fallback will be asserted.`,
      );
      return false;
    }
  } finally {
    await rm(probe, { recursive: true, force: true });
  }
}
const supportsFileLink = await fileLinkAvailable();

let root;
const controls = () => join(root, ".sdlc/runtime/ontology-query-publications");
const queryRoot = () => join(root, "preview/query/v1");
async function put(path, bytes) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, bytes);
}
async function website(outputDirectory = join(root, "preview")) {
  return {
    repositoryDirectory: root,
    outputDirectory,
  };
}
const compile = (config, failure) =>
  promisify(execFile)(
    process.execPath,
    [
      fileURLToPath(
        new URL("./run-query-publication-build.js", import.meta.url),
      ),
      root,
      config.outputDirectory,
      ...(failure ? [failure] : []),
    ],
    { windowsHide: true },
  );
const local = () =>
  generateOntologyQueryIndexes({
    repositoryRoot: root,
    sourceDirectory: join(root, "src"),
    outputDirectory: queryRoot(),
    workerCount: 1,
    ownershipInventory: { sha256: "a".repeat(64), modules: [] },
  });

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "uo-query-publication-"));
  await put(
    join(root, "src/ontology.html"),
    '<!doctype html><html lang="en"><head><title>Ontology</title></head><body><script type="module" src="./ontology.js"></script></body></html>',
  );
  await put(
    join(root, "src/ontology.js"),
    'document.body.dataset.ready="yes";',
  );
  await put(
    join(root, "templates/head-icons.html"),
    '<link rel="icon" href="/icon.svg">',
  );
  await put(
    join(root, "src/universal/core/20260101"),
    '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:owl="http://www.w3.org/2002/07/owl#"><owl:Ontology rdf:about="https://example.com/core"><owl:versionIRI rdf:resource="https://example.com/core/20260101"/></owl:Ontology><owl:Class rdf:about="https://example.com/core/Person"/></rdf:RDF>',
  );
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

test("local-first custom route refuses website publication before catalog or prior receipt mutation", async () => {
  await compile(await website(join(root, "prior-site")));
  const config = await website();
  const receipt = join(
    root,
    ".sdlc/runtime/policy-reports/full-ontology-build.json",
  );
  const receiptBytes = await readFile(receipt);
  const receiptIdentity = await lstat(receipt, { bigint: true });
  await local();
  const catalog = await readFile(join(queryRoot(), "catalog.json"));
  await expect(compile(config)).rejects.toThrow(
    /conflict.*local|owned local/iu,
  );
  expect(await readFile(join(queryRoot(), "catalog.json"))).toEqual(catalog);
  expect(await readFile(receipt)).toEqual(receiptBytes);
  expect((await lstat(receipt, { bigint: true })).mtimeNs).toBe(
    receiptIdentity.mtimeNs,
  );
});

test("website-first custom route refuses local generation without changing public discovery", async () => {
  await compile(await website());
  const catalog = await readFile(join(queryRoot(), "catalog.json"));
  await expect(local()).rejects.toThrow(/conflict.*website|owned website/iu);
  expect(await readFile(join(queryRoot(), "catalog.json"))).toEqual(catalog);
});

test("same producer refreshes preserve deterministic catalogs and release active ownership", async () => {
  await local();
  const catalog = await readFile(join(queryRoot(), "catalog.json"));
  await local();
  expect(await readFile(join(queryRoot(), "catalog.json"))).toEqual(catalog);
  expect(
    (await readdir(controls())).filter((name) => name.endsWith(".active")),
  ).toEqual([]);
});

test("disjoint native claims can coexist and one release cannot release its sibling", async () => {
  const site = await beginOntologyQueryPublication({
    producer: "website",
    repositoryRoot: root,
    outputDirectory: join(root, "site"),
  });
  const data = await beginOntologyQueryPublication({
    producer: "local",
    repositoryRoot: root,
    outputDirectory: join(root, "independent"),
  });
  await site.release();
  await site.release();
  expect(
    (await readdir(controls())).filter((name) => name.endsWith(".active")),
  ).toHaveLength(1);
  await data.release();
  expect(
    (await readdir(controls())).filter((name) => name.endsWith(".active")),
  ).toEqual([]);
});

test("overlapping concurrent ownership is refused promptly and preserves the winner", async () => {
  const site = await beginOntologyQueryPublication({
    producer: "website",
    repositoryRoot: root,
    outputDirectory: join(root, "site"),
  });
  await expect(
    beginOntologyQueryPublication({
      producer: "local",
      repositoryRoot: root,
      outputDirectory: join(root, "site/query/v1"),
    }),
  ).rejects.toThrow(/conflict/iu);
  await expect(
    beginOntologyQueryPublication({
      producer: "website",
      repositoryRoot: root,
      outputDirectory: join(root, "site"),
    }),
  ).rejects.toThrow(/active writer/iu);
  expect(
    (await readdir(controls())).filter((name) => name.endsWith(".active")),
  ).toHaveLength(1);
  await site.release();
});

test("missing Windows roots keep conservative conflict ownership despite case variants", async () => {
  const lease = await beginOntologyQueryPublication({
    producer: "website",
    repositoryRoot: root,
    outputDirectory: join(root, "preview"),
  });
  try {
    await expect(
      beginOntologyQueryPublication({
        producer: "local",
        repositoryRoot: root,
        outputDirectory: join(
          root,
          process.platform === "win32"
            ? "PREVIEW/query/v1"
            : "preview/query/v1",
        ),
      }),
    ).rejects.toThrow(/conflict|cannot be verified/iu);
  } finally {
    await lease.release();
  }
});

test.each(["", "nested", "../"])(
  "product roots cannot contain or enter private ownership controls: %s",
  async (suffix) => {
    await expect(
      beginOntologyQueryPublication({
        producer: "local",
        repositoryRoot: root,
        outputDirectory: join(controls(), suffix),
      }),
    ).rejects.toThrow(/private ownership metadata/iu);
    await expect(lstat(controls())).rejects.toMatchObject({ code: "ENOENT" });
  },
);

test("omitted authority coordinates this module's checkout while leaving external callers independent", async () => {
  const scopedRoot = join(root, "scope");
  const original = fileURLToPath(new URL("../../", import.meta.url));
  for (const path of [
    "scripts/ontologyQueryPublicationOwnership.js",
    "scripts/ontologyPublicationPathIdentity.js",
    "scripts/build/sourceInventory.js",
  ])
    await put(join(scopedRoot, path), await readFile(join(original, path)));
  await put(join(scopedRoot, "package.json"), '{"type":"module"}');
  await symlink(
    join(original, "node_modules"),
    join(scopedRoot, "node_modules"),
    process.platform === "win32" ? "junction" : "dir",
  );
  const scoped = await import(
    pathToFileURL(
      join(scopedRoot, "scripts/ontologyQueryPublicationOwnership.js"),
    ).href
  );
  const inside = join(scopedRoot, "owned");
  expect(
    await scoped.assertOntologyQueryPublicationAllowed({
      producer: "local",
      outputDirectory: inside,
    }),
  ).toMatchObject({ root: await realpath(scopedRoot) });
  const first = await scoped.beginOntologyQueryPublication({
    producer: "local",
    outputDirectory: inside,
  });
  await expect(
    scoped.beginOntologyQueryPublication({
      producer: "website",
      outputDirectory: inside,
    }),
  ).rejects.toThrow(/conflict/iu);
  await first.release();
  const before = await readdir(
    join(scopedRoot, ".sdlc/runtime/ontology-query-publications"),
  );
  expect(
    await scoped.assertOntologyQueryPublicationAllowed({
      producer: "local",
      outputDirectory: join(root, "external"),
    }),
  ).toBeUndefined();
  await (
    await scoped.beginOntologyQueryPublication({
      producer: "local",
      outputDirectory: join(root, "external"),
    })
  ).release();
  expect(
    await readdir(
      join(scopedRoot, ".sdlc/runtime/ontology-query-publications"),
    ),
  ).toEqual(before);
});

test("a primary producer error remains visible when an observer changes the active token", async () => {
  const lease = await beginOntologyQueryPublication({
    producer: "local",
    repositoryRoot: root,
    outputDirectory: join(root, "owned"),
  });
  const active = (await readdir(controls())).find((name) =>
    name.endsWith(".active"),
  );
  await writeFile(join(controls(), active), '{"token":"observer","pid":1}\n');
  const primary = new Error("primary source changed");
  await expect(
    releaseOntologyQueryPublication(lease, primary),
  ).rejects.toMatchObject({ cause: primary });
  expect(await readFile(join(controls(), active), "utf8")).toContain(
    "observer",
  );
});

test("simultaneous opposite producer admissions have exactly one first writer", async () => {
  const attempts = await Promise.allSettled([
    beginOntologyQueryPublication({
      producer: "website",
      repositoryRoot: root,
      outputDirectory: join(root, "preview"),
    }),
    beginOntologyQueryPublication({
      producer: "local",
      repositoryRoot: root,
      outputDirectory: queryRoot(),
    }),
  ]);
  const winners = attempts.filter((attempt) => attempt.status === "fulfilled");
  const refused = attempts.filter((attempt) => attempt.status === "rejected");
  expect(winners).toHaveLength(1);
  expect(refused).toHaveLength(1);
  expect(refused[0].reason.message).toMatch(/busy|conflict/iu);
  expect(
    (await readdir(controls())).filter((name) => name.endsWith(".active")),
  ).toHaveLength(1);
  await winners[0].value.release();
  expect(
    (await readdir(controls())).filter((name) => name.endsWith(".active")),
  ).toEqual([]);
});

test("recognized legacy local and website routes retain their producer without a ledger", async () => {
  await local();
  await rm(controls(), { recursive: true });
  const retained = await readFile(join(queryRoot(), "catalog.json"));
  await expect((async () => compile(await website()))()).rejects.toThrow(
    /local|unverified/iu,
  );
  expect(await readFile(join(queryRoot(), "catalog.json"))).toEqual(retained);
  const disjointSite = join(root, "independent-site");
  await compile(await website(disjointSite));
  await rm(controls(), { recursive: true, force: true });
  await compile(await website(disjointSite));
  expect(
    (await lstat(join(disjointSite, "query/v1/catalog.json"))).isFile(),
  ).toBe(true);
});

test("local admission after native config validation precedes publication writes and receipt changes", async () => {
  await compile(await website(join(root, "prior-site")));
  const config = await website();
  const receipt = join(
    root,
    ".sdlc/runtime/policy-reports/full-ontology-build.json",
  );
  const before = await readFile(receipt);
  const identity = await lstat(receipt, { bigint: true });
  await expect(compile(config, "late-local")).rejects.toThrow(
    /conflict.*local|owned local/iu,
  );
  expect(
    await readFile(join(root, "late-readonly-check-complete"), "utf8"),
  ).toBe("checked");
  expect(await readFile(join(queryRoot(), "local-sentinel.txt"), "utf8")).toBe(
    "late local bytes",
  );
  expect(await readFile(join(queryRoot(), "catalog.json"))).toEqual(
    await readFile(join(root, "late-local-catalog.json")),
  );
  expect(await readFile(receipt)).toEqual(before);
  expect((await lstat(receipt, { bigint: true })).mtimeNs).toBe(
    identity.mtimeNs,
  );
});

test.each(["buildStart", "closeBundle"])(
  "native %s failure releases only its publication lease",
  async (hook) => {
    await expect(compile(await website(), hook)).rejects.toThrow(
      new RegExp(`fixture ${hook} failure`, "u"),
    );
    if (hook === "buildStart") {
      expect(
        (await readdir(controls())).filter((name) => name.endsWith(".active")),
      ).toEqual([]);
      await compile(await website());
      expect(
        (await readdir(controls())).filter((name) => name.endsWith(".active")),
      ).toEqual([]);
    } else {
      // The maintained one-shot owner awaits native close, retains the real
      // failure and disposes its own verified custody without sealing a receipt.
      expect(
        (await readdir(controls())).filter((name) => name.endsWith(".active")),
      ).toEqual([]);
      const reports = join(root, ".sdlc/runtime/policy-reports");
      const locks = (await readdir(reports)).filter(
        (name) => name.startsWith("full-build-") && name.endsWith(".lock"),
      );
      expect(locks).toEqual([]);
      const receipt = join(reports, "full-ontology-build.json");
      await expect(readFile(receipt)).rejects.toMatchObject({ code: "ENOENT" });
      await compile(await website());
    }
  },
);

test("pre-lifecycle native failure preserves the previous receipt and releases verified custody", async () => {
  await compile(await website());
  const receipt = join(
    root,
    ".sdlc/runtime/policy-reports/full-ontology-build.json",
  );
  const before = await readFile(receipt);
  const identity = await lstat(receipt, { bigint: true });
  const catalog = await readFile(join(queryRoot(), "catalog.json"));
  await expect(compile(await website(), "native-build")).rejects.toThrow(
    /fixture native-build failure/u,
  );
  expect(await readFile(receipt)).toEqual(before);
  expect((await lstat(receipt, { bigint: true })).mtimeNs).toBe(
    identity.mtimeNs,
  );
  expect(await readFile(join(queryRoot(), "catalog.json"))).toEqual(catalog);
  expect(
    (await readdir(controls())).filter((name) => !name.endsWith(".json")),
  ).toEqual([]);
});

test("website source selection cannot publish private custody records", async () => {
  await expect(
    beginOntologyQueryPublication({
      producer: "website",
      repositoryRoot: root,
      outputDirectory: join(root, "site"),
      sourceDirectory: root,
    }),
  ).rejects.toThrow(/source tree overlaps private ownership metadata/iu);
  await expect(lstat(controls())).rejects.toMatchObject({ code: "ENOENT" });
});

test.each(["query", "v1"])(
  "recorded website %s aliases retain route ownership",
  async (segment) => {
    await compile(await website());
    const site = join(root, "preview");
    const shared = join(root, "shared");
    const alias =
      segment === "query" ? join(site, "query") : join(site, "query/v1");
    await rename(alias, shared);
    await symlink(
      shared,
      alias,
      process.platform === "win32" ? "junction" : "dir",
    );
    const outputDirectory = segment === "query" ? join(shared, "v1") : shared;
    const catalog = await readFile(join(outputDirectory, "catalog.json"));
    await expect(
      generateOntologyQueryIndexes({
        repositoryRoot: root,
        sourceDirectory: join(root, "src"),
        outputDirectory,
        workerCount: 1,
        ownershipInventory: { sha256: "a".repeat(64), modules: [] },
      }),
    ).rejects.toThrow(/website|conflict|owned/iu);
    expect(
      await readFile(
        join(alias, segment === "query" ? "v1/catalog.json" : "catalog.json"),
      ),
    ).toEqual(catalog);
  },
);

test("nested legacy local catalogs below arbitrary website roots are preserved", async () => {
  const outputDirectory = join(root, "preview/mcp");
  await generateOntologyQueryIndexes({
    repositoryRoot: root,
    sourceDirectory: join(root, "src"),
    outputDirectory,
    workerCount: 1,
    ownershipInventory: { sha256: "a".repeat(64), modules: [] },
  });
  const catalog = await readFile(join(outputDirectory, "catalog.json"));
  await rm(controls(), { recursive: true });
  await expect((async () => compile(await website()))()).rejects.toThrow(
    /local|unverified|conflict/iu,
  );
  expect(await readFile(join(outputDirectory, "catalog.json"))).toEqual(
    catalog,
  );
});

test("unrelated catalog.json files do not acquire a legacy query-producer identity", async () => {
  await put(
    join(root, "preview/data/catalog.json"),
    '{"product":"unrelated metadata"}\n',
  );
  await compile(await website());
  expect((await lstat(join(queryRoot(), "catalog.json"))).isFile()).toBe(true);
});

test("known plain local roots outrank the legacy website heuristic for disjoint refreshes", async () => {
  const first = join(root, "artifacts/query/v1");
  const second = join(root, "artifacts/second");
  await generateOntologyQueryIndexes({
    repositoryRoot: root,
    sourceDirectory: join(root, "src"),
    outputDirectory: first,
    workerCount: 1,
  });
  const before = await readFile(join(first, "catalog.json"));
  await generateOntologyQueryIndexes({
    repositoryRoot: root,
    sourceDirectory: join(root, "src"),
    outputDirectory: second,
    workerCount: 1,
  });
  expect(await readFile(join(first, "catalog.json"))).toEqual(before);
  expect((await lstat(join(second, "catalog.json"))).isFile()).toBe(true);
});

test(
  supportsFileLink
    ? "recorded website catalog file aliases retain route ownership"
    : "file-link unavailable: recorded v1 alias fallback retains route ownership",
  async () => {
    await compile(await website());
    const siteRoot = join(root, "preview/query/v1");
    const shared = join(root, "shared");
    let outputDirectory;
    if (supportsFileLink) {
      await mkdir(shared);
      await rename(
        join(siteRoot, "catalog.json"),
        join(shared, "catalog.json"),
      );
      await symlink(
        join(shared, "catalog.json"),
        join(siteRoot, "catalog.json"),
        "file",
      );
      outputDirectory = shared;
    } else {
      await rename(siteRoot, shared);
      await symlink(shared, siteRoot, "junction");
      outputDirectory = shared;
    }
    const catalog = await readFile(join(outputDirectory, "catalog.json"));
    await expect(
      generateOntologyQueryIndexes({
        repositoryRoot: root,
        sourceDirectory: join(root, "src"),
        outputDirectory,
        workerCount: 1,
        ownershipInventory: { sha256: "a".repeat(64), modules: [] },
      }),
    ).rejects.toThrow(/website|conflict|owned/iu);
    expect(await readFile(join(siteRoot, "catalog.json"))).toEqual(catalog);
  },
);

test("malformed plausible legacy v2 data is retained rather than treated as unrelated metadata", async () => {
  const path = join(root, "preview/mcp/catalog.json");
  const bytes =
    '{"queryArtifactKind":"universal_ontology_query_catalog","queryArtifactFormatVersion":2,"releases":';
  await put(path, bytes);
  await expect((async () => compile(await website()))()).rejects.toThrow(
    /legacy query catalog|catalog.*invalid|unverified/iu,
  );
  expect(await readFile(path, "utf8")).toBe(bytes);
});
