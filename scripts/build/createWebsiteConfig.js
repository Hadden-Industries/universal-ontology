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

/** Bind every website writer to the selected source and output directories.
 * Custom destinations belong in these arguments. Late Vite root/outDir or
 * Rolldown dir/file overrides are refused because independently captured copy,
 * full-ontology and preservation writers must share one publication boundary.
 */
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
    // The copy plugin matches globs case-sensitively even on Windows. Use the
    // filesystem's spelling for these selected files while keeping the source
    // inventory's authored paths for provenance and the other native readers.
    staticAssets: await Promise.all(
      staticAssets.map(async (asset) => ({
        ...asset,
        sourcePath: await realpath(asset.sourcePath),
      })),
    ),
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
          // Mirror Vite's root canonicalization unless symlink preservation is
          // selected. Native relative comparison also respects Windows casing.
          const factoryRoot = config.resolve.preserveSymlinks
            ? resolve(sourceDirectory)
            : await realpath(sourceDirectory);
          const effectiveRoot = config.resolve.preserveSymlinks
            ? resolve(config.root)
            : await realpath(config.root);
          for (const build of [
            config.build,
            ...Object.values(config.environments ?? {}).map(
              (environment) => environment.build,
            ),
          ]) {
            if (!build) continue;
            const directory = resolve(
              config.root,
              build.outDir ?? config.build.outDir,
            );
            await assertOutputDirectory(directory);
            if (
              relative(factoryRoot, effectiveRoot) !== "" ||
              relative(resolve(outputDirectory), directory) !== ""
            )
              throw new Error(
                "Unsupported website output override: select sourceDirectory and outputDirectory through createWebsiteConfig.",
              );
            // Both names are accepted by Vite's compatibility surface. Check
            // every array member before its output preparation can clear files.
            for (const engine of ["rolldownOptions", "rollupOptions"]) {
              const output = build[engine]?.output;
              for (const destination of Array.isArray(output)
                ? output
                : [output])
                if (
                  destination &&
                  ("dir" in destination || "file" in destination)
                )
                  throw new Error(
                    "Unsupported bundler output dir/file override: select outputDirectory through createWebsiteConfig.",
                  );
            }
          }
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
