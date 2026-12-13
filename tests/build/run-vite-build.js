import process from "node:process";
import { registerHooks } from "node:module";

const [
  repositoryDirectory,
  sourceDirectory,
  outputDirectory,
  headPartialPath,
  failure,
  reportDirectory,
] = process.argv.slice(2);

if (failure === "fail-write") {
  const nativeVite = import.meta.resolve("vite");
  const productionModule = new URL(
    "../../scripts/build/createWebsiteConfig.js",
    import.meta.url,
  ).href;
  const wrapper = `
    export * from ${JSON.stringify(nativeVite)};
    import { createBuilder as nativeCreateBuilder } from ${JSON.stringify(nativeVite)};
    export async function createBuilder(config, ...args) {
      config.plugins.push({name:'fixture-failing-output-writer',writeBundle(){throw new Error('injected output failure');}});
      return nativeCreateBuilder(config, ...args);
    }
  `;
  const wrapperUrl = `data:text/javascript,${encodeURIComponent(wrapper)}`;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "vite" && context.parentURL === productionModule)
        return { url: wrapperUrl, shortCircuit: true };
      return nextResolve(specifier, context);
    },
  });
}

if (reportDirectory) {
  const { buildWebsiteCandidate } =
    await import("../../scripts/build/buildWebsiteCandidate.js");
  const declarations = await buildWebsiteCandidate({
    repositoryDirectory,
    sourceDirectory,
    outputDirectory,
    headPartialPath,
    reportDirectory,
  });
  process.stdout.write(`${JSON.stringify(declarations)}\n`);
} else {
  const { buildWebsite } =
    await import("../../scripts/build/createWebsiteConfig.js");
  await buildWebsite({
    repositoryDirectory,
    sourceDirectory,
    outputDirectory,
    headPartialPath,
  });
}
