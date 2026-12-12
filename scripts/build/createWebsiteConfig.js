import { readdir, realpath } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { viteStaticCopy } from "vite-plugin-static-copy";

import { inventorySourceTree } from "./sourceInventory.js";
import { assertPublicOntologyOutputDestination } from "../ontologyQueryArtifactRoots.js";
import {
  beginOntologyQueryPublication,
  releaseOntologyQueryPublication,
} from "../ontologyQueryPublicationOwnership.js";
import {
  inspectOntologyPublicationPath,
  sameOntologyPublicationPath,
} from "../ontologyPublicationPathIdentity.js";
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
 * Custom destinations belong in these arguments. Vite retains their native
 * targets and any preserved source namespace. Bundler dir/file overrides are
 * refused before the copy, full-ontology and preservation writers start.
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
      sourceDirectory,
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
  const selectedSource = await inspectOntologyPublicationPath(sourceDirectory);
  const canonicalSourceDirectory = selectedSource.physicalPath;
  const canonicalOutputDirectory = (
    await inspectOntologyPublicationPath(outputDirectory)
  ).physicalPath;
  const canonicalRepositoryDirectory = (
    await inspectOntologyPublicationPath(repositoryDirectory)
  ).physicalPath;
  const inventory = await inventorySourceTree({
    sourceDirectory: canonicalSourceDirectory,
  });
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
      pageName(canonicalSourceDirectory, htmlPath),
      resolve(sourceDirectory, relative(canonicalSourceDirectory, htmlPath)),
    ]),
  );
  const canonicalStaticAssets = await Promise.all(
    staticAssets.map(async (asset) => ({
      ...asset,
      sourcePath: await realpath(asset.sourcePath),
    })),
  );
  const staticCopyTargets = createContentAwareStaticCopyTargets({
    staticAssets: canonicalStaticAssets,
    outputDirectory: canonicalOutputDirectory,
    command,
    preserveUnchanged: !requireEmptyOutput,
  });
  let publication;
  let primaryBuildError;
  async function releasePublication(primary) {
    const owned = publication;
    publication = undefined;
    if (owned) await releaseOntologyQueryPublication(owned, primary);
  }

  return {
    root: sourceDirectory,
    base: "/ontology/",
    publicDir: false,
    build: {
      outDir: canonicalOutputDirectory,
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
        buildStart: {
          order: "pre",
          sequential: true,
          async handler() {
            if (command === "build")
              publication = await beginOntologyQueryPublication({
                producer: "website",
                outputDirectory: canonicalOutputDirectory,
                repositoryRoot: canonicalRepositoryDirectory,
                sourceDirectory: canonicalSourceDirectory,
              });
          },
        },
        async buildEnd(error) {
          if (error) {
            primaryBuildError = error;
            await releasePublication(error);
          }
        },
        async configResolved(config) {
          // Vite merges CLI overrides after this factory returns. Its final
          // outDir is relative to the resolved root and must be checked before
          // Vite prepares or clears any output directory.
          const effectiveSource = await inspectOntologyPublicationPath(
            config.root,
          );
          const factoryOutput = await inspectOntologyPublicationPath(
            canonicalOutputDirectory,
          );
          const authoredOutput =
            await inspectOntologyPublicationPath(outputDirectory);
          // Symlink preservation binds Vite's selected lexical source namespace.
          const sourceNamespaceMatches =
            !config.resolve.preserveSymlinks ||
            resolve(sourceDirectory) === resolve(config.root);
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
              !sameOntologyPublicationPath(selectedSource, effectiveSource) ||
              !sourceNamespaceMatches ||
              !sameOntologyPublicationPath(factoryOutput, authoredOutput) ||
              !sameOntologyPublicationPath(
                factoryOutput,
                await inspectOntologyPublicationPath(directory),
              )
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
            // Route accepted aliases through the selected publication target.
            build.outDir = canonicalOutputDirectory;
          }
          // The supplier expands globs from the final Vite root. Relative
          // sources retain that root's drive spelling and source-alias choice.
          staticCopyTargets.forEach((target, index) => {
            target.src = relative(
              resolve(config.root),
              canonicalStaticAssets[index].sourcePath,
            )
              .split(sep)
              .join("/");
          });
        },
      },
      globalHeadPlugin({ partialPath: headPartialPath }),
      ontologyAssetsPlugin({
        ontologySources: inventory.ontologySources,
        fullOntologyContext:
          command === "build"
            ? {
                repositoryDirectory: canonicalRepositoryDirectory,
                sourceDirectory: canonicalSourceDirectory,
                outputDirectory: canonicalOutputDirectory,
                reportDirectory,
              }
            : undefined,
      }),
      ...viteStaticCopy({ targets: staticCopyTargets }),
      outputCollisionPlugin({ reservedOutputPaths }),
      ...(!requireEmptyOutput
        ? [
            preserveUnchangedOutputPlugin({
              outputDirectory: canonicalOutputDirectory,
            }),
          ]
        : []),
      {
        name: "universal-ontology-query-publication-release",
        closeBundle: {
          // Product writes have settled before close. Release our token before
          // observer close failures can prevent later hooks; the durable role
          // still excludes the opposite producer and other owners keep locks.
          order: "pre",
          sequential: true,
          async handler() {
            await releasePublication(primaryBuildError);
          },
        },
      },
    ],
  };
}
