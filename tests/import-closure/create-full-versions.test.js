import {
  mkdtemp,
  mkdir,
  readFile,
  writeFile,
  rm,
  access,
  symlink,
  cp,
  open,
  lstat,
  readdir,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { jest } from "@jest/globals";
import { createFullVersions } from "../../scripts/createFullVersions.js";
import { reverseObjectMembers } from "../fixtures/json/reverseObjectMembers.js";
import {
  verifyFullOntologyBuild,
  beginFullOntologyBuild,
  endFullOntologyBuild,
  createLocalMapper,
  discoverFullOntologyCandidates,
} from "../../scripts/build/fullOntologyAssets.js";
import { recoverOntologyMetadata } from "../../scripts/uml/recoverOntologyMetadata.js";
import { qualifyOntologyUmlXmi } from "../../scripts/uml/qualification/qualifyOntologyUmlXmi.js";

// Repeated filesystem and ontology builds need headroom under parallel worker load.
jest.setTimeout(30_000);

const base = "https://haddenindustries.com/ontology/";
const rootPath = "universal/core/20260714";
const depPath = "iso/example/20260713";
function xml(path, imports = []) {
  return `<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:owl="http://www.w3.org/2002/07/owl#"><owl:Ontology rdf:about="${base}${dirname(path)}/"><owl:versionIRI rdf:resource="${base}${path}"/>${imports.map((p) => `<owl:imports rdf:resource="${base}${p}"/>`).join("")}</owl:Ontology><owl:Class rdf:about="${base}${path}#Class"/></rdf:RDF>`;
}
async function fixture(action) {
  const repositoryDirectory = await mkdtemp(join(tmpdir(), "uo-full-batch-"));
  const outputDirectory = join(repositoryDirectory, "dist");
  const options = { repositoryDirectory, outputDirectory };
  const put = async (path, bytes) => {
    const file = join(repositoryDirectory, "src", path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bytes);
  };
  try {
    await put(rootPath, xml(rootPath, [depPath]));
    await put(depPath, xml(depPath));
    await action({ options, put, outputDirectory, repositoryDirectory });
  } finally {
    await rm(repositoryDirectory, { recursive: true, force: true });
  }
}

test.each([rootPath, depPath])(
  "native qualification rejects stale current outputs after %s changes at the same dated path",
  async (changedPath) =>
    fixture(async ({ options, put, repositoryDirectory, outputDirectory }) => {
      await createFullVersions(options);
      await put(
        changedPath,
        xml(changedPath, changedPath === rootPath ? [depPath] : []).replace(
          "#Class",
          "#ChangedClass",
        ),
      );
      const dependencies = join(repositoryDirectory, "not-acquired");
      await expect(
        qualifyOntologyUmlXmi(
          {
            dependencies,
            "corpus-root": repositoryDirectory,
            output: join(repositoryDirectory, "native-proof"),
            "existing-output-root": outputDirectory,
          },
          { repositoryDirectory },
        ),
      ).rejects.toThrow(/changed|rebuild/u);
      await expect(access(dependencies)).rejects.toMatchObject({
        code: "ENOENT",
      });
    }),
);

test("native qualification requires current output bindings before any acquisition", async () => {
  await expect(
    qualifyOntologyUmlXmi({
      dependencies: "unused",
      "corpus-root": "unused",
      output: "unused",
    }),
  ).rejects.toThrow("verified current build outputs are mandatory");
});

test("the qualification worker rejects oversized paired XMI without losing the failed artifact", async () =>
  fixture(async ({ options, outputDirectory }) => {
    await createFullVersions(options);
    const source = join(outputDirectory, `${rootPath}-full`);
    const xmi = `${source}.xmi`;
    const before = await readFile(xmi);
    expect(before.length).toBeGreaterThan((await readFile(source)).length);
    await expect(
      promisify(execFile)(process.execPath, [
        fileURLToPath(
          new URL(
            "../../scripts/uml/qualification/qualifyOntologyUmlXmi.js",
            import.meta.url,
          ),
        ),
        "--worker",
        "--enforce-size-budget",
        "--source",
        source,
        "--source-name",
        `${rootPath}-full`,
        "--existing-xmi",
        xmi,
      ]),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("XMI size budget exceeded"),
    });
    expect(await readFile(xmi)).toEqual(before);
  }));

test("batch discovers the inclusive cutoff and includes a pre-cutoff dependency, with all four verified formats", async () =>
  fixture(async ({ options, outputDirectory }) => {
    const receipt = await createFullVersions(options);
    expect(receipt.outputs.map((o) => o.path)).toEqual([
      `${rootPath}-full`,
      `${rootPath}-full.jsonld`,
      `${rootPath}-full.csv`,
      `${rootPath}-full.xmi`,
    ]);
    expect(
      await readFile(join(outputDirectory, `${rootPath}-full`), "utf8"),
    ).toContain(`${depPath}#Class`);
    await expect(verifyFullOntologyBuild(options)).resolves.toMatchObject({
      schemaVersion: 2,
    });
    const recovered = await recoverOntologyMetadata(
      await readFile(join(outputDirectory, `${rootPath}-full.xmi`)),
    );
    expect(recovered.manifest.pairedOwlSha256).toBe(
      createHash("sha256")
        .update(await readFile(join(outputDirectory, `${rootPath}-full`)))
        .digest("hex"),
    );
    expect(receipt.umlMetadata.representations[0].semanticModelSha256).toBe(
      recovered.semanticModelSha256,
    );
    await expect(
      access(join(outputDirectory, `${depPath}-full`)),
    ).rejects.toMatchObject({ code: "ENOENT" });
  }));

test("schema-1 evidence supplies cleanup ownership but never current build admission", async () =>
  fixture(async ({ options, put, outputDirectory, repositoryDirectory }) => {
    const prior = await createFullVersions(options);
    prior.schemaVersion = 1;
    prior.outputs = prior.outputs.filter((o) => !o.path.endsWith(".xmi"));
    delete prior.umlMetadata;
    delete prior.validation.umlMetadataRecovery;
    await rm(join(outputDirectory, `${rootPath}-full.xmi`));
    await writeFile(
      join(
        repositoryDirectory,
        ".sdlc/runtime/policy-reports/full-ontology-build.json",
      ),
      JSON.stringify(prior),
    );
    await expect(verifyFullOntologyBuild(options)).rejects.toThrow(
      "Unsupported",
    );
    await put(rootPath, xml(rootPath));
    const current = await createFullVersions(options);
    expect(current.schemaVersion).toBe(2);
    expect(current.outputs).toEqual([]);
    await expect(
      access(join(outputDirectory, `${rootPath}-full`)),
    ).rejects.toMatchObject({ code: "ENOENT" });
  }));

test("XMI output tampering and mismatched paired hashes reject publication", async () =>
  fixture(async ({ options, outputDirectory, repositoryDirectory }) => {
    const receipt = await createFullVersions(options);
    receipt.umlMetadata.representations[0].pairedOwlSha256 = "0".repeat(64);
    await writeFile(
      join(
        repositoryDirectory,
        ".sdlc/runtime/policy-reports/full-ontology-build.json",
      ),
      JSON.stringify(receipt),
    );
    await expect(verifyFullOntologyBuild(options)).rejects.toThrow(
      "representation bindings",
    );
    await createFullVersions(options);
    await writeFile(join(outputDirectory, `${rootPath}-full.xmi`), "changed");
    await expect(verifyFullOntologyBuild(options)).rejects.toThrow(
      "output changed",
    );
  }));

test("removing the last import invalidates the receipt and removes all owned stale counterparts", async () =>
  fixture(async ({ options, put, outputDirectory }) => {
    await createFullVersions(options);
    await put(rootPath, xml(rootPath));
    await expect(verifyFullOntologyBuild(options)).rejects.toThrow(
      "inventory changed",
    );
    const receipt = await createFullVersions(options);
    expect(receipt.outputs).toEqual([]);
    for (const suffix of ["-full", "-full.jsonld", "-full.csv", "-full.xmi"])
      await expect(
        access(join(outputDirectory, `${rootPath}${suffix}`)),
      ).rejects.toMatchObject({ code: "ENOENT" });
    await expect(verifyFullOntologyBuild(options)).resolves.toBeDefined();
    await put(rootPath, xml(rootPath, [depPath]));
    await expect(verifyFullOntologyBuild(options)).rejects.toThrow(
      "inventory changed",
    );
    expect((await createFullVersions(options)).outputs).toHaveLength(4);
  }));

test("build receipt mappings are order independent while producer values and candidate arrays remain exact", async () =>
  fixture(async ({ options, repositoryDirectory, put }) => {
    const otherRoot = "iso/another/20260714";
    await put(otherRoot, xml(otherRoot, [depPath]));
    const receipt = await createFullVersions(options);
    expect(receipt.candidates).toHaveLength(2);
    const receiptPath = join(
      repositoryDirectory,
      ".sdlc/runtime/policy-reports/full-ontology-build.json",
    );
    const reordered = reverseObjectMembers(receipt);
    // json-identity-contract: bytes; owner: Build receipt permutation tests; reason: Ensure the permutation changes its serialized representation.
    const reorderedText = JSON.stringify(reordered);
    // json-identity-contract: bytes; owner: Build receipt permutation tests; reason: Keep an independent original byte-representation oracle.
    const originalText = JSON.stringify(receipt);
    expect(reorderedText).not.toBe(originalText);
    await writeFile(receiptPath, JSON.stringify(reordered));
    await expect(verifyFullOntologyBuild(options)).resolves.toBeDefined();
    for (const [mutate, expected] of [
      [(value) => value.candidates.reverse(), /inventory changed/u],
      [
        (value) => {
          value.producer.unexpected = true;
        },
        /producer changed/u,
      ],
      [
        (value) => {
          delete value.producer[Object.keys(value.producer)[0]];
        },
        /producer changed/u,
      ],
      [
        (value) => {
          value.producer[Object.keys(value.producer)[0]] = "changed";
        },
        /producer changed/u,
      ],
    ]) {
      const changed = structuredClone(reordered);
      mutate(changed);
      await writeFile(receiptPath, JSON.stringify(changed));
      await expect(verifyFullOntologyBuild(options)).rejects.toThrow(expected);
    }
  }));

test("missing local imports preserve prior bytes before write admission while invalidating their current qualification", async () =>
  fixture(async ({ options, put, repositoryDirectory }) => {
    await createFullVersions(options);
    const receiptPath = join(
      repositoryDirectory,
      ".sdlc/runtime/policy-reports/full-ontology-build.json",
    );
    const priorReceipt = await readFile(receiptPath);
    const priorIdentity = await lstat(receiptPath, { bigint: true });
    await put(rootPath, xml(rootPath, ["iso/missing/20260912"]));
    await expect(createFullVersions(options)).rejects.toThrow(
      "Missing local ontology input",
    );
    expect(await readFile(receiptPath)).toEqual(priorReceipt);
    expect((await lstat(receiptPath, { bigint: true })).mtimeNs).toBe(
      priorIdentity.mtimeNs,
    );
    await expect(verifyFullOntologyBuild(options)).rejects.toThrow();
  }));

test("website admission dependencies invalidate their isolated native producer receipt when bytes change", async () =>
  fixture(async ({ options }) => {
    const producer = await mkdtemp(join(tmpdir(), "uo-producer-inputs-"));
    const source = fileURLToPath(new URL("../../", import.meta.url));
    const controls = [
      "scripts/ontologyQueryArtifactRoots.js",
      "scripts/ontologyQueryPublicationOwnership.js",
      "scripts/ontologyPublicationPathIdentity.js",
      "vite.config.mjs",
    ];
    try {
      for (const relative of [
        "scripts",
        "docs/import-closure",
        "package.json",
        "package-lock.json",
        "vite.config.mjs",
        "src/ontologyCsv.js",
        "src/ontologyViewModel.js",
      ]) {
        const target = join(producer, relative);
        await mkdir(dirname(target), { recursive: true });
        await cp(join(source, relative), target, { recursive: true });
      }
      await symlink(
        join(source, "node_modules"),
        join(producer, "node_modules"),
        process.platform === "win32" ? "junction" : "dir",
      );
      const { createFullVersions: produce } = await import(
        pathToFileURL(join(producer, "scripts/createFullVersions.js")).href
      );
      const { verifyFullOntologyBuild: verify } = await import(
        pathToFileURL(join(producer, "scripts/build/fullOntologyAssets.js"))
          .href
      );
      const receipt = await produce(options);
      expect(receipt.producer.files["query/package.json"]).toMatch(
        /^[a-f0-9]{64}$/u,
      );
      expect(
        Object.keys(receipt.producer.files).some((path) =>
          path.startsWith("query/src/"),
        ),
      ).toBe(true);
      expect(
        Object.keys(receipt.producer.files).some((path) =>
          /^query\/(?:tests|docs)\//u.test(path),
        ),
      ).toBe(false);
      await expect(verify(options)).resolves.toBeDefined();
      for (const relative of controls) {
        const path = join(producer, relative);
        const original = await readFile(path);
        expect(receipt.producer.files[relative]).toBe(
          createHash("sha256").update(original).digest("hex"),
        );
        await writeFile(
          path,
          Buffer.concat([
            original,
            Buffer.from("\n// isolated producer-byte change\n"),
          ]),
        );
        await expect(verify(options)).rejects.toThrow("producer changed");
        await writeFile(path, original);
      }
      expect(
        Object.hasOwn(
          receipt.producer.files,
          "scripts/generateOntologyQueryIndexes.js",
        ),
      ).toBe(false);
    } finally {
      await rm(producer, { recursive: true, force: true });
    }
  }));

test("unknown stale outputs and tampered required files are refused", async () =>
  fixture(async ({ options, put, outputDirectory }) => {
    await createFullVersions(options);
    await writeFile(
      join(outputDirectory, `${rootPath}-full.jsonld`),
      "corrupt",
    );
    await expect(verifyFullOntologyBuild(options)).rejects.toThrow(
      "output changed",
    );
    await put(rootPath, xml(rootPath));
    await expect(createFullVersions(options)).rejects.toThrow(
      "Unknown ownership",
    );
    expect(
      await readFile(join(outputDirectory, `${rootPath}-full.jsonld`), "utf8"),
    ).toBe("corrupt");
  }));

test("new families and skipped-source edits cannot hide behind an older receipt", async () =>
  fixture(async ({ options, put }) => {
    await createFullVersions(options);
    const path = "iso/new-family/20260912";
    await put(
      path,
      xml(path).replace(
        "</rdf:RDF>",
        "<!-- owl:imports is only a comment --></rdf:RDF>",
      ),
    );
    await expect(verifyFullOntologyBuild(options)).rejects.toThrow(
      "inventory changed",
    );
    expect(
      (await createFullVersions(options)).candidates.find(
        (c) => c.outputPath === path,
      ).disposition,
    ).toBe("no-imports");
    await put(path, xml(path, [depPath]));
    await expect(verifyFullOntologyBuild(options)).rejects.toThrow(
      "inventory changed",
    );
    expect((await createFullVersions(options)).outputs).toHaveLength(8);
  }));

test("invalid dates and malformed ontology inputs fail instead of becoming no-import skips", async () =>
  fixture(async ({ options, put }) => {
    await put("iso/example/20260230", xml("iso/example/20260230"));
    await expect(createFullVersions(options)).rejects.toThrow(
      "Invalid ontology release date",
    );
  }));

test("alternate namespace prefixes still select imports, while malformed XML cannot become a skip", async () =>
  fixture(async ({ options, put }) => {
    await put(
      rootPath,
      xml(rootPath, [depPath])
        .replaceAll("owl:", "o:")
        .replace("xmlns:owl=", "xmlns:o="),
    );
    expect((await createFullVersions(options)).outputs).toHaveLength(4);
    await put(rootPath, "<broken>");
    await expect(createFullVersions(options)).rejects.toThrow();
    await expect(verifyFullOntologyBuild(options)).rejects.toThrow();
  }));

test("a concurrent producer cannot invalidate the shared receipt owner's state", async () =>
  fixture(async ({ options, repositoryDirectory }) => {
    const state = await beginFullOntologyBuild(options);
    try {
      await expect(beginFullOntologyBuild(options)).rejects.toMatchObject({
        code: "EEXIST",
      });
      const outputDirectory = join(repositoryDirectory, "another-output");
      await expect(
        beginFullOntologyBuild({ ...options, outputDirectory }).then(
          endFullOntologyBuild,
        ),
      ).rejects.toMatchObject({ code: "EEXIST" });
      await expect(access(outputDirectory)).rejects.toMatchObject({
        code: "ENOENT",
      });

      const independent = await beginFullOntologyBuild({
        ...options,
        outputDirectory,
        reportDirectory: join(repositoryDirectory, "another-report"),
      });
      await endFullOntologyBuild(independent);
    } finally {
      await endFullOntologyBuild(state);
    }
    await expect(createFullVersions(options)).resolves.toBeDefined();
  }));

test("a predecessor output lock remains recovery evidence for its report directory", async () =>
  fixture(async ({ options, repositoryDirectory }) => {
    const reportDirectory = join(repositoryDirectory, "reports");
    await mkdir(reportDirectory);
    const oldLock = join(reportDirectory, `full-build-${"b".repeat(64)}.lock`);
    await writeFile(oldLock, "existing recovery evidence");
    await expect(
      beginFullOntologyBuild({ ...options, reportDirectory }).then(
        endFullOntologyBuild,
      ),
    ).rejects.toThrow("Earlier full ontology build lock");
    expect(await readFile(oldLock, "utf8")).toBe("existing recovery evidence");
    await expect(access(options.outputDirectory)).rejects.toMatchObject({
      code: "ENOENT",
    });
  }));

function predecessorLock(options) {
  const reportDirectory =
    options.reportDirectory ??
    join(options.repositoryDirectory, ".sdlc/runtime/policy-reports");
  // This is the predecessor owner's actual output-specific exclusive filename.
  const key = createHash("sha256")
    .update(resolve(options.outputDirectory))
    .digest("hex");
  return join(reportDirectory, `full-build-${key}.lock`);
}

test("predecessor-first ownership refuses the same output and receipt without removing its lock or prior receipt", async () =>
  fixture(async ({ options, repositoryDirectory }) => {
    await createFullVersions(options);
    const reports = join(repositoryDirectory, ".sdlc/runtime/policy-reports");
    const receipt = join(reports, "full-ontology-build.json");
    const previous = await readFile(receipt);
    const previousIdentity = await lstat(receipt, { bigint: true });
    const predecessorPath = predecessorLock(options);
    const predecessor = await open(predecessorPath, "wx");
    const predecessorIdentity = await lstat(predecessorPath, { bigint: true });
    try {
      await expect(
        beginFullOntologyBuild(options).then(endFullOntologyBuild),
      ).rejects.toMatchObject({ code: "EEXIST" });
      expect((await lstat(predecessorPath, { bigint: true })).ino).toBe(
        predecessorIdentity.ino,
      );
      expect(await readFile(predecessorPath)).toEqual(Buffer.alloc(0));
      expect(await readFile(receipt)).toEqual(previous);
      expect((await lstat(receipt, { bigint: true })).mtimeNs).toBe(
        previousIdentity.mtimeNs,
      );
      await expect(
        access(join(reports, "full-build-receipt.lock")),
      ).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await predecessor.close();
      await rm(predecessorPath);
    }
    const retry = await beginFullOntologyBuild(options);
    try {
      expect(await readFile(receipt)).toEqual(previous);
    } finally {
      await endFullOntologyBuild(retry);
    }
    await expect(createFullVersions(options)).resolves.toBeDefined();
  }));

test("current-first ownership blocks the predecessor's actual exclusive open and releases both owned locks for retry", async () =>
  fixture(async ({ options }) => {
    const state = await beginFullOntologyBuild(options);
    let predecessor;
    try {
      await expect(
        open(predecessorLock(options), "wx").then((handle) => {
          predecessor = handle;
        }),
      ).rejects.toMatchObject({ code: "EEXIST" });
    } finally {
      if (predecessor) {
        await predecessor.close();
        await rm(predecessorLock(options));
      }
      await endFullOntologyBuild(state);
    }
    const nextPredecessor = await open(predecessorLock(options), "wx");
    await nextPredecessor.close();
    await rm(predecessorLock(options));
    const retry = await beginFullOntologyBuild(options);
    await endFullOntologyBuild(retry);
  }));

test("owner preparation creates no output directory before explicit write admission", async () =>
  fixture(async ({ options, outputDirectory }) => {
    const { admitFullOntologyWrites } =
      await import("../../scripts/build/fullOntologyAssets.js");
    const state = await beginFullOntologyBuild(options);
    try {
      await expect(access(outputDirectory)).rejects.toMatchObject({
        code: "ENOENT",
      });
      await admitFullOntologyWrites(state);
      await expect(access(outputDirectory)).resolves.toBeUndefined();
    } finally {
      await endFullOntologyBuild(state);
    }
  }));

test("preparation retains the prior receipt until late write admission and retries successfully", async () =>
  fixture(async ({ options, repositoryDirectory }) => {
    const { admitFullOntologyWrites } =
      await import("../../scripts/build/fullOntologyAssets.js");
    await createFullVersions(options);
    const receipt = join(
      repositoryDirectory,
      ".sdlc/runtime/policy-reports/full-ontology-build.json",
    );
    const previous = await readFile(receipt);
    const identity = await lstat(receipt, { bigint: true });
    const prepared = await beginFullOntologyBuild(options);
    try {
      expect(await readFile(receipt)).toEqual(previous);
      expect((await lstat(receipt, { bigint: true })).mtimeNs).toBe(
        identity.mtimeNs,
      );
    } finally {
      await endFullOntologyBuild(prepared);
    }
    expect(await readFile(receipt)).toEqual(previous);
    const writer = await beginFullOntologyBuild(options);
    try {
      await admitFullOntologyWrites(writer);
      await expect(access(receipt)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await endFullOntologyBuild(writer);
    }
    await expect(createFullVersions(options)).resolves.toBeDefined();
    await expect(verifyFullOntologyBuild(options)).resolves.toBeDefined();
  }));

test("linked output directories are refused before any bytes outside dist are overwritten", async () =>
  fixture(async ({ options, repositoryDirectory, outputDirectory }) => {
    const outside = join(repositoryDirectory, "unowned");
    await mkdir(join(outside, "core"), { recursive: true });
    const sentinel = join(
      outside,
      `${rootPath.slice("universal/".length)}-full`,
    );
    await writeFile(sentinel, "preserve");
    await mkdir(outputDirectory, { recursive: true });
    await symlink(outside, join(outputDirectory, "universal"), "junction");
    await expect(createFullVersions(options)).rejects.toThrow(
      "Unverified linked legacy publication data",
    );
    expect(await readFile(sentinel, "utf8")).toBe("preserve");
    await expect(
      access(join(repositoryDirectory, ".sdlc")),
    ).rejects.toMatchObject({
      code: "ENOENT",
    });
  }));

test("removed releases clear only receipt-owned outputs and incomplete receipts are refused", async () =>
  fixture(async ({ options, repositoryDirectory, outputDirectory }) => {
    await createFullVersions(options);
    const receiptPath = join(
      repositoryDirectory,
      ".sdlc/runtime/policy-reports/full-ontology-build.json",
    );
    const original = await readFile(receiptPath, "utf8");
    const receipt = JSON.parse(original);
    receipt.inputs = {};
    await writeFile(receiptPath, JSON.stringify(receipt));
    await expect(verifyFullOntologyBuild(options)).rejects.toThrow(
      "source binding",
    );
    await writeFile(receiptPath, original);
    await rm(join(repositoryDirectory, "src", rootPath));
    await expect(verifyFullOntologyBuild(options)).rejects.toThrow();
    expect((await createFullVersions(options)).outputs).toEqual([]);
    await expect(
      access(join(outputDirectory, `${rootPath}-full`)),
    ).rejects.toMatchObject({ code: "ENOENT" });
  }));

test("invalid ownership receipts and existing pending evidence never delete unrelated files", async () =>
  fixture(async ({ options, repositoryDirectory, outputDirectory }) => {
    await createFullVersions(options);
    const report = join(
      repositoryDirectory,
      ".sdlc/runtime/policy-reports/full-ontology-build.json",
    );
    const original = await readFile(report, "utf8");
    const receipt = JSON.parse(original);
    const sentinel = join(outputDirectory, "sentinel.txt");
    await writeFile(sentinel, "preserve");
    receipt.outputs.push({
      path: "sentinel.txt",
      size: 8,
      sha256: createHash("sha256").update("preserve").digest("hex"),
    });
    await writeFile(report, JSON.stringify(receipt));
    await expect(createFullVersions(options)).rejects.toThrow(
      "ownership receipt",
    );
    expect(await readFile(sentinel, "utf8")).toBe("preserve");
    await writeFile(report, original);
    await writeFile(`${report}.pending`, "interruption evidence");
    await expect(createFullVersions(options)).rejects.toMatchObject({
      code: "EEXIST",
    });
    expect(await readFile(`${report}.pending`, "utf8")).toBe(
      "interruption evidence",
    );
  }));

test("linked report directories and ontology families are refused without touching their contents", async () =>
  fixture(async ({ options, repositoryDirectory }) => {
    const outside = join(repositoryDirectory, "unowned");
    await mkdir(outside);
    const sentinel = join(outside, "full-ontology-build.json");
    await writeFile(sentinel, "preserve");
    const reports = join(repositoryDirectory, "reports");
    await symlink(outside, reports, "junction");
    await expect(
      createFullVersions({ ...options, reportDirectory: reports }),
    ).rejects.toThrow("Linked full ontology path");
    expect(await readFile(sentinel, "utf8")).toBe("preserve");
    await symlink(
      outside,
      join(repositoryDirectory, "src/iso/linked-family"),
      "junction",
    );
    await expect(createFullVersions(options)).rejects.toThrow(
      "Linked ontology source path",
    );
  }));

test("default standalone refuses a linked runtime control path before any write permission is needed", async () =>
  fixture(async ({ repositoryDirectory, outputDirectory }) => {
    const outside = join(repositoryDirectory, "outside-controls");
    await mkdir(outside);
    await writeFile(join(outside, "sentinel.txt"), "retained outside controls");
    await mkdir(join(repositoryDirectory, ".sdlc"));
    await symlink(
      outside,
      join(repositoryDirectory, ".sdlc/runtime"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const producer = new URL(
      "../../scripts/createFullVersions.js",
      import.meta.url,
    ).href;
    const script = `const {createFullVersions}=await import(${JSON.stringify(producer)}); try { await createFullVersions({repositoryDirectory:${JSON.stringify(repositoryDirectory)}}); } catch(error) { console.error(JSON.stringify({message:error.message,code:error.code})); process.exitCode=2; }`;
    await expect(
      promisify(execFile)(
        process.execPath,
        [
          "--permission",
          "--allow-fs-read=*",
          "--input-type=module",
          "--eval",
          script,
        ],
        { windowsHide: true },
      ),
    ).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringMatching(
        /Linked full ontology path:.*[\\/]+\.sdlc[\\/]+runtime/iu,
      ),
    });
    expect(await readdir(outside)).toEqual(["sentinel.txt"]);
    expect(await readFile(join(outside, "sentinel.txt"), "utf8")).toBe(
      "retained outside controls",
    );
    await expect(access(outputDirectory)).rejects.toMatchObject({
      code: "ENOENT",
    });
  }));

test.each(["", "nested-report"])(
  "standalone refuses report directory inside private ownership metadata before custody (%s)",
  async (suffix) =>
    fixture(async ({ options, repositoryDirectory, outputDirectory }) => {
      const controls = join(
        repositoryDirectory,
        ".sdlc/runtime/ontology-query-publications",
      );
      await mkdir(controls, { recursive: true });
      await writeFile(
        join(controls, "sentinel.txt"),
        "retained private controls",
      );
      const reportDirectory = join(controls, suffix);
      await expect(
        createFullVersions({ ...options, reportDirectory }),
      ).rejects.toThrow(/report.*private ownership metadata/iu);
      expect(await readdir(controls)).toEqual(["sentinel.txt"]);
      expect(await readFile(join(controls, "sentinel.txt"), "utf8")).toBe(
        "retained private controls",
      );
      await expect(
        access(join(reportDirectory, "full-ontology-build.json")),
      ).rejects.toMatchObject({ code: "ENOENT" });
      await expect(access(outputDirectory)).rejects.toMatchObject({
        code: "ENOENT",
      });
    }),
);

test("mapper normalizes caller paths and rejects competing historical version identities", async () =>
  fixture(async ({ options, put, repositoryDirectory }) => {
    const { sources } = await discoverFullOntologyCandidates(options);
    const mapper = await createLocalMapper(
      { repositoryDirectory: `${repositoryDirectory}/` },
      sources,
      {},
    );
    expect(
      mapper.getDocumentIRI({ value: `${base}${depPath}` }).value,
    ).toContain("20260713");
    if (process.platform === "win32") {
      const caseVariant = await createLocalMapper(
        { repositoryDirectory: repositoryDirectory.toLowerCase() },
        sources,
        {},
      );
      expect(
        caseVariant.getDocumentIRI({ value: `${base}${depPath}` }).value,
      ).toContain("20260713");
    }
    const other = "iso/other/20260712";
    await put(
      other,
      xml(other).replace(`${base}${other}`, `${base}${depPath}`),
    );
    const duplicate = await discoverFullOntologyCandidates(options);
    await expect(
      createLocalMapper(options, duplicate.sources, {}),
    ).rejects.toThrow("Conflicting local ontology release identity");
  }));
