import { jest } from "@jest/globals";
import {
  mkdtemp,
  mkdir,
  writeFile,
  readdir,
  readFile,
  rm,
  cp,
} from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";

const full = await import("../../scripts/build/fullOntologyAssets.js");
const ownership =
  await import("../../scripts/ontologyQueryPublicationOwnership.js");
const fullStates = [];
const publications = [];
let sealing;
let endFailure;
const end = jest.fn(async (...args) => {
  if (endFailure) throw endFailure;
  return full.endFullOntologyBuild(...args);
});
const complete = jest.fn(async (...args) => {
  if (sealing && !sealing.held) {
    sealing.held = true;
    sealing.entered.resolve();
    await sealing.release.promise;
  }
  return full.completeFullOntologyBuild(...args);
});
const release = jest.fn(ownership.releaseOntologyQueryPublication);
jest.unstable_mockModule("../../scripts/build/fullOntologyAssets.js", () => ({
  ...full,
  endFullOntologyBuild: end,
  completeFullOntologyBuild: complete,
  beginFullOntologyBuild: async (...args) => {
    const state = await full.beginFullOntologyBuild(...args);
    fullStates.push(state);
    return state;
  },
}));
jest.unstable_mockModule(
  "../../scripts/ontologyQueryPublicationOwnership.js",
  () => ({
    ...ownership,
    releaseOntologyQueryPublication: release,
    beginOntologyQueryPublication: async (...args) => {
      const publication = await ownership.beginOntologyQueryPublication(
        ...args,
      );
      publications.push(publication);
      return publication;
    },
  }),
);
const { createWebsiteConfig } =
  await import("../../scripts/build/createWebsiteConfig.js");

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "uo-website-lifecycle-"));
  await mkdir(join(root, "src"));
  await writeFile(
    join(root, "src/ontology.html"),
    "<!doctype html><html><head><title>Fixture</title></head><body>Fixture</body></html>",
  );
  await writeFile(
    join(root, "head.html"),
    '<link rel="icon" href="/icon.svg">',
  );
  for (const [family, imports] of [
    [
      "universal/core",
      '<owl:imports rdf:resource="https://haddenindustries.com/ontology/iso/example/20260714"/>',
    ],
    ["iso/example", ""],
  ]) {
    await mkdir(join(root, "src", family), { recursive: true });
    await writeFile(
      join(root, "src", family, "20260714"),
      `<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:owl="http://www.w3.org/2002/07/owl#"><owl:Ontology rdf:about="https://haddenindustries.com/ontology/${family}/"><owl:versionIRI rdf:resource="https://haddenindustries.com/ontology/${family}/20260714"/>${imports}</owl:Ontology><owl:Class rdf:about="urn:${family}:Entry"/></rdf:RDF>`,
    );
  }
  const settings = {
    command: "build",
    mode: "test",
    repositoryDirectory: root,
    sourceDirectory: join(root, "src"),
    outputDirectory: join(root, "dist"),
    headPartialPath: join(root, "head.html"),
  };
  return { root, settings };
}
async function activeCount(root) {
  return (
    await readdir(join(root, ".sdlc/runtime/ontology-query-publications"))
  ).filter((name) => name.endsWith(".active")).length;
}
// Invoke the documented Vite hook contract with distinct native environment
// identities. Product generation, files, receipts and custody operations stay
// real; this avoids passing Jest-realm callback objects through Rolldown's NAPI.
function context() {
  const emitted = new Map();
  return {
    environment: {},
    emitted,
    emitFile: (asset) => emitted.set(asset.fileName, asset.source),
  };
}
async function hooks(config, name, ctx, ...args) {
  const ordered = config.plugins
    .filter(
      (plugin) =>
        plugin[name] &&
        (plugin.name.startsWith("universal-ontology-") ||
          plugin.name.startsWith("fixture-")),
    )
    .map((plugin, index) => ({
      plugin,
      index,
      order:
        plugin[name].order === "pre"
          ? 0
          : plugin[name].order === "post"
            ? 2
            : 1,
    }))
    .sort((a, b) => a.order - b.order || a.index - b.index);
  for (const { plugin } of ordered)
    await (plugin[name].handler ?? plugin[name]).call(ctx, ...args);
}
async function start(config, ctx) {
  try {
    await hooks(config, "buildStart", ctx);
  } catch (error) {
    await hooks(config, "buildEnd", ctx, error);
    throw error;
  }
}
async function write(config, ctx) {
  await cp(config.root, config.build.outDir, { recursive: true });
  for (const [relative, bytes] of ctx.emitted) {
    const path = join(config.build.outDir, relative);
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, bytes);
  }
  await hooks(config, "writeBundle", ctx);
}
async function cleanupOwners() {
  // These are exact handles returned to this fixture. Native owner cleanup,
  // after all test consumers stop, avoids sweeping unknown recovery paths.
  for (const state of fullStates.splice(0)) {
    if (state.lock.fd >= 0) await full.endFullOntologyBuild(state);
  }
  for (const publication of publications.splice(0)) await publication.release();
}
afterEach(async () => {
  sealing?.release.resolve();
  sealing = undefined;
  endFailure = undefined;
  await cleanupOwners();
  complete.mockClear();
  release.mockClear();
  end.mockClear();
});

test("a rejected build reusing the same config cannot release its sibling's custody or error state", async () => {
  const { root, settings } = await fixture();
  const config = await createWebsiteConfig(settings);
  const owner = context();
  try {
    await start(config, owner);
    expect(await activeCount(root)).toBe(1);
    await expect(start(config, context())).rejects.toThrow();
    expect(await activeCount(root)).toBe(1);
    expect(release).not.toHaveBeenCalled();
    await hooks(config, "buildEnd", owner);
    await write(config, owner);
    await hooks(config, "closeBundle", owner);
    expect(await activeCount(root)).toBe(0);
    expect(release).toHaveBeenCalledTimes(1);
    expect(release.mock.calls[0][1]).toBeUndefined();
  } finally {
    await cleanupOwners();
    await rm(root, { recursive: true, force: true });
  }
}, 20000);

test("verified build abort releases only its own custody and retains the original error", async () => {
  const { root, settings } = await fixture();
  const config = await createWebsiteConfig(settings);
  const owner = context();
  const primary = new Error("original module failure");
  try {
    await start(config, owner);
    await hooks(config, "buildEnd", owner, primary);
    expect(await activeCount(root)).toBe(0);
    expect(fullStates[0].lock.fd).toBe(-1);
    expect(release.mock.calls[0][1]).toBe(primary);
    await hooks(config, "closeBundle", owner);
    expect(release).toHaveBeenCalledTimes(1);
    expect(complete).not.toHaveBeenCalled();
  } finally {
    await cleanupOwners();
    await rm(root, { recursive: true, force: true });
  }
}, 20000);

test("uncertain full-lock cleanup retains custody and the primary failure through later close", async () => {
  const { root, settings } = await fixture();
  const config = await createWebsiteConfig(settings);
  const owner = context();
  const primary = new Error("original build failure");
  try {
    await start(config, owner);
    endFailure = new Error("full lock cleanup denied");
    await expect(
      hooks(config, "buildEnd", owner, primary),
    ).rejects.toMatchObject({ cause: primary });
    expect(await activeCount(root)).toBe(1);
    expect(fullStates[0].lock.fd).toBeGreaterThanOrEqual(0);
    await hooks(config, "closeBundle", owner);
    expect(release).not.toHaveBeenCalled();
  } finally {
    endFailure = undefined;
    await cleanupOwners();
    await rm(root, { recursive: true, force: true });
  }
}, 20000);

test("a different report directory cannot enter while the prior writer is still sealing products", async () => {
  const { root, settings } = await fixture();
  sealing = { entered: deferred(), release: deferred(), held: false };
  const firstConfig = await createWebsiteConfig({
    ...settings,
    reportDirectory: join(root, "reports-a"),
  });
  const contender = await createWebsiteConfig({
    ...settings,
    reportDirectory: join(root, "reports-b"),
  });
  const owner = context();
  await start(firstConfig, owner);
  await hooks(firstConfig, "buildEnd", owner);
  await write(firstConfig, owner);
  const successful = hooks(firstConfig, "closeBundle", owner);
  successful.catch(() => {});
  try {
    await Promise.race([
      sealing.entered.promise,
      successful.then(() => {
        throw new Error("Finalization completed before barrier");
      }),
    ]);
    const activeWhileSealing = await activeCount(root);
    const [outcome] = await Promise.allSettled([start(contender, context())]);
    expect(outcome.status).toBe("rejected");
    expect(activeWhileSealing).toBe(1);
    expect(fullStates).toHaveLength(1);
    sealing.release.resolve();
    await successful;
    expect(await activeCount(root)).toBe(0);
  } finally {
    sealing.release.resolve();
    await successful.catch(() => {});
    await cleanupOwners();
    await rm(root, { recursive: true, force: true });
  }
}, 20000);

test("a late close failure retains custody when the verified product finalizer never runs", async () => {
  const { root, settings } = await fixture();
  const config = await createWebsiteConfig(settings);
  const owner = context();
  config.plugins.push({
    name: "fixture-failing-close-observer",
    closeBundle: {
      order: "pre",
      sequential: true,
      handler() {
        throw new Error("original late observer failure");
      },
    },
  });
  try {
    await start(config, owner);
    await hooks(config, "buildEnd", owner);
    await write(config, owner);
    await expect(hooks(config, "closeBundle", owner)).rejects.toThrow(
      "original late observer failure",
    );
    expect(complete).not.toHaveBeenCalled();
    expect(await activeCount(root)).toBe(1);
    expect(fullStates[0].lock.fd).toBeGreaterThanOrEqual(0);
  } finally {
    await cleanupOwners();
    await rm(root, { recursive: true, force: true });
  }
}, 20000);

test("the real Vite child retains this invocation's receipt in HTML and releases only after sealing", async () => {
  const { root, settings } = await fixture();
  const runner = join(root, "run-build.mjs");
  await writeFile(
    runner,
    `import {build} from ${JSON.stringify(import.meta.resolve("vite"))};\n` +
      `import {createWebsiteConfig} from ${JSON.stringify(new URL("../../scripts/build/createWebsiteConfig.js", import.meta.url).href)};\n` +
      `const config = await createWebsiteConfig(${JSON.stringify(settings)});\n` +
      'await build({...config,configFile:false,logLevel:"silent"});\n',
  );
  try {
    await promisify(execFile)(process.execPath, [runner], {
      cwd: root,
      timeout: 20000,
      windowsHide: true,
    });
    const html = await readFile(join(root, "dist/ontology.html"), "utf8");
    const bindings = JSON.parse(
      html.match(
        /<script id="ontology-xmi-exports" type="application\/json">\s*([^<]+)<\/script>/u,
      )[1],
    );
    expect(bindings.exports).toEqual([
      expect.objectContaining({
        source: "/ontology/universal/core/20260714",
        href: "/ontology/universal/core/20260714-full.xmi",
      }),
    ]);
    expect(await activeCount(root)).toBe(0);
    const receipt = JSON.parse(
      await readFile(
        join(root, ".sdlc/runtime/policy-reports/full-ontology-build.json"),
        "utf8",
      ),
    );
    expect(receipt.outputs).toHaveLength(4);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 25000);
