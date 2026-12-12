import { build } from "vite";
import { createWebsiteConfig } from "../../scripts/build/createWebsiteConfig.js";
import { generateOntologyQueryIndexes } from "../../scripts/generateOntologyQueryIndexes.js";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
const [repositoryDirectory, outputDirectory, failure] = process.argv.slice(2);
const config = await createWebsiteConfig({
  command: "build",
  mode: "production",
  repositoryDirectory,
  outputDirectory,
});
if (failure === "late-local") {
  const isolation = config.plugins.find(
    (plugin) => plugin.name === "universal-ontology-query-output-isolation",
  );
  const original = isolation.configResolved;
  let signal;
  const checked = new Promise((resolve) => {
    signal = resolve;
  });
  isolation.configResolved = async function (resolved) {
    try {
      await original.call(this, resolved);
      signal(true);
    } catch (error) {
      signal(false);
      throw error;
    }
  };
  config.plugins.push({
    name: "fixture-late-local-publisher",
    async configResolved() {
      if (!(await checked)) return;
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
    },
  });
} else if (failure)
  config.plugins.push({
    name: "fixture-publication-failure",
    [failure]() {
      throw new Error(`fixture ${failure} failure`);
    },
  });
await build({
  ...config,
  configFile: false,
  logLevel: "silent",
  build: { ...config.build, emptyOutDir: true },
});
