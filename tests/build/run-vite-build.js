import process from "node:process";

import { build } from "vite";

import { buildWebsiteCandidate } from "../../scripts/build/buildWebsiteCandidate.js";
import { createWebsiteConfig } from "../../scripts/build/createWebsiteConfig.js";

const [
  repositoryDirectory,
  sourceDirectory,
  outputDirectory,
  headPartialPath,
  failure,
  reportDirectory,
] = process.argv.slice(2);

if (reportDirectory) {
  const declarations = await buildWebsiteCandidate({
    repositoryDirectory,
    sourceDirectory,
    outputDirectory,
    headPartialPath,
    reportDirectory,
  });
  process.stdout.write(`${JSON.stringify(declarations)}\n`);
} else {
  const config = await createWebsiteConfig({
    command: "build",
    mode: "production",
    repositoryDirectory,
    sourceDirectory,
    outputDirectory,
    headPartialPath,
  });

  if (failure === "fail-write")
    config.plugins.push({
      name: "fixture-failing-output-writer",
      writeBundle() {
        throw new Error("injected output failure");
      },
    });

  await build({ ...config, configFile: false, logLevel: "silent" });
}
