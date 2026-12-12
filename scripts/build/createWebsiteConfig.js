import { readdir, realpath } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { viteStaticCopy } from "vite-plugin-static-copy";

import { inventorySourceTree } from "./sourceInventory.js";
import { assertPublicOntologyOutputDestination } from "../ontologyQueryArtifactRoots.js";
import {
  createContentAwareStaticCopyTargets,
  globalHeadPlugin,
  ontologyAssetsPlugin,
  outputCollisionPlugin,
  preserveUnchangedOutputPlugin,
} from "./vitePlugins.js";

function pageName(sourceDirectory, htmlPath) {
  const relativePath = relative(sourceDirectory, htmlPath).split(sep).join("/");
  return relativePath.slice(0, -".html".length);
}

export async function createWebsiteConfig({
  command,
  mode,
  repositoryDirectory,
  sourceDirectory = resolve(repositoryDirectory, "src"),
  outputDirectory = resolve(repositoryDirectory, "dist"),
  headPartialPath = resolve(repositoryDirectory, "templates/head-icons.html"),
  reportDirectory,
  requireEmptyOutput = false,
  onSourceInventory,
}) {
  async function assertOutputDirectory(directory) {
    await assertPublicOntologyOutputDestination({
      outputDirectory: directory,
      repositoryRoot: repositoryDirectory,
    });
    if (
      requireEmptyOutput &&
      ((await realpath(directory)) !== resolve(directory) ||
        (await readdir(directory)).length)
    )
      throw new Error(
        "The release build requires an empty, unlinked output directory.",
      );
  }
  await assertOutputDirectory(outputDirectory);
  const inventory = await inventorySourceTree({ sourceDirectory });
  const staticAssets = [
    ...inventory.staticAssets,
    ...[
      "field-property-history.v1.json",
      "field-property-history.v1.schema.json",
    ].map((name) => ({
      sourcePath: fileURLToPath(
        import.meta.resolve(`universal-ontology-projection-policy/${name}`),
      ),
      outputPath: `projection/${name}`,
    })),
  ];
  const reservedOutputPaths = new Set();
  for (const { outputPath } of staticAssets) {
    if (reservedOutputPaths.has(outputPath)) {
      throw new Error(`Static asset output collision: ${outputPath}`);
    }
    reservedOutputPaths.add(outputPath);
  }
  onSourceInventory?.({
    staticAssets,
    ontologySources: inventory.ontologySources,
  });
  const input = Object.fromEntries(
    inventory.htmlEntries.map((htmlPath) => [
      pageName(sourceDirectory, htmlPath),
      htmlPath,
    ]),
  );
  const staticCopyTargets = createContentAwareStaticCopyTargets({
    staticAssets,
    outputDirectory,
    command,
    preserveUnchanged: !requireEmptyOutput,
  });

  return {
    root: sourceDirectory,
    base: "/ontology/",
    publicDir: false,
    build: {
      outDir: outputDirectory,
      emptyOutDir: false,
      target: "es2022",
      minify: mode === "production" ? "terser" : false,
      cssMinify: mode === "production",
      sourcemap: false,
      rolldownOptions: {
        input,
        output: {
          entryFileNames: "[name].js",
          chunkFileNames: "[name].js",
          assetFileNames: "[name].[ext]",
        },
      },
      terserOptions: {
        format: { comments: false },
      },
    },
    plugins: [
      {
        name: "universal-ontology-query-output-isolation",
        enforce: "pre",
        async configResolved(config) {
          // Vite merges CLI overrides after this factory returns. Its final
          // outDir is relative to the resolved root and must be checked before
          // Vite prepares or clears any output directory.
          await assertOutputDirectory(
            resolve(config.root, config.build.outDir),
          );
        },
      },
      globalHeadPlugin({ partialPath: headPartialPath }),
      ontologyAssetsPlugin({
        ontologySources: inventory.ontologySources,
        fullOntologyContext:
          command === "build"
            ? {
                repositoryDirectory,
                sourceDirectory,
                outputDirectory,
                reportDirectory,
              }
            : undefined,
      }),
      ...viteStaticCopy({ targets: staticCopyTargets }),
      outputCollisionPlugin({ reservedOutputPaths }),
      ...(!requireEmptyOutput
        ? [preserveUnchangedOutputPlugin({ outputDirectory })]
        : []),
    ],
  };
}
