import { registerHooks } from "node:module";
import { generateOntologyQueryIndexes } from "../../scripts/generateOntologyQueryIndexes.js";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
const [repositoryDirectory, outputDirectory, failure, serializedOptions] =
  process.argv.slice(2);
const nativeVite = import.meta.resolve("vite");
const fixtureModule = "uo-query-publication-fixture:vite";
const productionModule = new URL(
  "../../scripts/build/createWebsiteConfig.js",
  import.meta.url,
).href;
globalThis.__uoPublicationFixtureTransition = async () => {
  await writeFile(
    join(repositoryDirectory, "late-readonly-check-complete"),
    "checked",
  );
  const root = join(outputDirectory, "query/v1");
  await generateOntologyQueryIndexes({
    repositoryRoot: repositoryDirectory,
    sourceDirectory: join(repositoryDirectory, "src"),
    outputDirectory: root,
    workerCount: 1,
    ownershipInventory: { sha256: "a".repeat(64), modules: [] },
  });
  await writeFile(
    join(repositoryDirectory, "late-local-catalog.json"),
    await readFile(join(root, "catalog.json")),
  );
  await writeFile(join(root, "local-sentinel.txt"), "late local bytes");
};
if (failure && failure !== "inventory-callback")
  registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "vite" && context.parentURL === productionModule)
        return { url: fixtureModule, shortCircuit: true };
      return next(specifier, context);
    },
    load(url, context, next) {
      if (url !== fixtureModule) return next(url, context);
      return {
        format: "module",
        shortCircuit: true,
        source: `
      import * as native from ${JSON.stringify(nativeVite)};
      export * from ${JSON.stringify(nativeVite)};
      export async function createBuilder(config, ...args) {
        const failure = ${JSON.stringify(failure)};
        if (failure === 'native-prepare') throw new Error('fixture native-prepare failure');
        if (['buildStart', 'closeBundle'].includes(failure)) config.plugins.push({
          name:'fixture-publication-failure',
          [failure]() { throw new Error('fixture '+failure+' failure'); }
        });
        const builder = await native.createBuilder(config, ...args);
        if (failure === 'late-local') await globalThis.__uoPublicationFixtureTransition();
        if (failure === 'native-build') builder.build = async () => { throw new Error('fixture native-build failure'); };
        return builder;
      }
    `,
      };
    },
  });
const { buildWebsite } = await import(productionModule);
let inventory;
await buildWebsite({
  repositoryDirectory,
  outputDirectory,
  ...JSON.parse(serializedOptions ?? "{}"),
  onSourceInventory(value) {
    if (failure === "inventory-callback")
      throw new Error("fixture inventory callback failure");
    inventory = value;
  },
});
process.stdout.write(`__UO_FIXTURE__${JSON.stringify({ inventory })}\n`);
