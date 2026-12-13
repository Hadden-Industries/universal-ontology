import { readdir, realpath } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { createBuilder } from "vite";
import { viteStaticCopy } from "vite-plugin-static-copy";

import { createOntologyBuildAssets } from "./ontologyAssets.js";
import {
  admitFullOntologyWrites,
  beginFullOntologyBuild,
  checkFullOntologyOutputPaths,
  completeFullOntologyBuild,
  inspectFullOntologyBuildDestinations,
  releaseFullOntologyPublication,
} from "./fullOntologyAssets.js";
import { inventorySourceTree } from "./sourceInventory.js";
import { assertPublicOntologyOutputDestination } from "../ontologyQueryArtifactRoots.js";
import {
  inspectOntologyPublicationPath,
  sameOntologyPublicationPath,
} from "../ontologyPublicationPathIdentity.js";
import { beginOntologyQueryPublication } from "../ontologyQueryPublicationOwnership.js";
import {
  createContentAwareStaticCopyTargets,
  globalHeadPlugin,
  ontologyAssetsPlugin,
  outputCollisionPlugin,
  preserveUnchangedOutputPlugin,
} from "./vitePlugins.js";

export const WEBSITE_BUILD_COMMAND = "npm run build:verify";

function pageName(sourceDirectory, htmlPath) {
  const relativePath = relative(sourceDirectory, htmlPath).split(sep).join("/");
  return relativePath.slice(0, -".html".length);
}

async function prepareWebsite({
  command,
  mode,
  repositoryDirectory,
  sourceDirectory = resolve(repositoryDirectory, "src"),
  outputDirectory = resolve(repositoryDirectory, "dist"),
  headPartialPath = resolve(repositoryDirectory, "templates/head-icons.html"),
  reportDirectory,
  requireEmptyOutput = false,
  preserveSymlinks = false,
  onSourceInventory,
  publication,
}) {
  async function assertOutputDirectory(directory) {
    await assertPublicOntologyOutputDestination({
      outputDirectory: directory,
      repositoryRoot: repositoryDirectory,
      sourceDirectory,
      reportDirectory,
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
  const publicationContext = {
    outputDirectory: canonicalOutputDirectory,
    repositoryRoot: canonicalRepositoryDirectory,
    sourceDirectory: canonicalSourceDirectory,
  };
  const fullContext = {
    repositoryDirectory: canonicalRepositoryDirectory,
    sourceDirectory: canonicalSourceDirectory,
    outputDirectory: canonicalOutputDirectory,
    reportDirectory,
  };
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

  async function checkVitePaths({ root, build, resolve: resolution }) {
    const directory = resolve(root, build.outDir);
    const [effectiveSource, effectiveOutput, factoryOutput, authoredOutput] =
      await Promise.all([
        inspectOntologyPublicationPath(root),
        inspectOntologyPublicationPath(directory),
        inspectOntologyPublicationPath(canonicalOutputDirectory),
        inspectOntologyPublicationPath(outputDirectory),
      ]);
    if (
      !sameOntologyPublicationPath(selectedSource, effectiveSource) ||
      (resolution.preserveSymlinks &&
        resolve(sourceDirectory) !== resolve(root)) ||
      !sameOntologyPublicationPath(factoryOutput, authoredOutput) ||
      !sameOntologyPublicationPath(factoryOutput, effectiveOutput)
    )
      throw new Error(
        `Unsupported website source or output override. Use ${WEBSITE_BUILD_COMMAND} or select independent roots through buildWebsite.`,
      );
    await assertOutputDirectory(outputDirectory);
  }

  function bindStaticTargets(root) {
    // The supplier expands globs from Vite's selected lexical source root.
    staticCopyTargets.forEach((target, index) => {
      target.src = relative(
        resolve(root),
        canonicalStaticAssets[index].sourcePath,
      )
        .split(sep)
        .join("/");
    });
  }

  async function loadAssets() {
    const assets = await createOntologyBuildAssets({
      ontologySources: inventory.ontologySources,
      fullOntologyContext: publication
        ? {
            ...fullContext,
            onReceipt: (receipt) => {
              publication.receipt = receipt;
            },
          }
        : undefined,
    });
    if (publication) {
      await checkVitePaths(publication.config);
      await checkFullOntologyOutputPaths(fullContext, assets.keys());
      // Preparation has generated the assets in memory. Invalidate the old
      // receipt only as this invocation admits the native output writer.
      await admitFullOntologyWrites(publication.fullBuild);
    }
    return assets;
  }

  const config = {
    root: sourceDirectory,
    base: "/ontology/",
    publicDir: false,
    resolve: { preserveSymlinks },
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
      ...(!publication
        ? [
            {
              name: "universal-ontology-development-source",
              async configResolved(resolved) {
                if (resolved.command !== "serve")
                  throw new Error(
                    `Use ${WEBSITE_BUILD_COMMAND} for website publication.`,
                  );
                await checkVitePaths(resolved);
                bindStaticTargets(resolved.root);
              },
            },
          ]
        : []),
      globalHeadPlugin({ partialPath: headPartialPath }),
      ontologyAssetsPlugin({
        loadAssets,
        getReceipt: () => publication?.receipt,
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
    ],
  };
  return {
    config,
    publicationContext,
    fullContext,
    checkVitePaths,
    bindStaticTargets,
  };
}

/** Prepare Vite's development server and its reloadable source assets. */
export async function createWebsiteDevelopmentConfig({
  repositoryDirectory,
  sourceDirectory,
  outputDirectory,
  headPartialPath,
  preserveSymlinks,
  mode = "development",
}) {
  const { config } = await prepareWebsite({
    command: "serve",
    mode,
    repositoryDirectory,
    sourceDirectory,
    outputDirectory,
    headPartialPath,
    preserveSymlinks,
  });
  return config;
}

/** Write and seal one isolated website build using only repository settings.
 * Vite awaits its native close in builder.build's finally block. The caller
 * owns custody and decides publication from that promise's outcome.
 */
export async function buildWebsite({
  repositoryDirectory,
  sourceDirectory,
  outputDirectory,
  headPartialPath,
  reportDirectory,
  requireEmptyOutput,
  preserveSymlinks,
  onSourceInventory,
  mode = "production",
  ...unsupported
}) {
  const keys = Object.keys(unsupported);
  if (keys.length)
    throw new Error(
      `Unsupported website publication settings (${keys.join(", ")}). Use ${WEBSITE_BUILD_COMMAND} for a one-shot build.`,
    );

  const publication = {};
  const website = await prepareWebsite({
    command: "build",
    mode,
    repositoryDirectory,
    sourceDirectory,
    outputDirectory,
    headPartialPath,
    reportDirectory,
    requireEmptyOutput,
    preserveSymlinks,
    onSourceInventory,
    publication,
  });
  const builder = await createBuilder(
    { ...website.config, configFile: false, mode },
    true,
  );
  const environment = builder.environments.client;
  const config = environment?.config;
  const build = config?.build;
  const output = build?.rolldownOptions?.output;
  if (
    !build ||
    build.watch ||
    !build.write ||
    build.emptyOutDir !== false ||
    config.publicDir ||
    !output ||
    typeof output !== "object" ||
    Array.isArray(output) ||
    "dir" in output ||
    "file" in output
  )
    throw new Error(
      `Website publication requires one writable output and no watch mode. Use ${WEBSITE_BUILD_COMMAND} for a one-shot build.`,
    );

  await website.checkVitePaths(config);
  const fullContext = await inspectFullOntologyBuildDestinations(
    website.fullContext,
  );
  website.bindStaticTargets(config.root);
  publication.config = config;
  const custody = await beginOntologyQueryPublication({
    producer: "website",
    ...website.publicationContext,
    reportDirectory: fullContext.reportDirectory,
  });
  let primary;
  try {
    publication.fullBuild = await beginFullOntologyBuild(fullContext);
    const written = await builder.build(environment);
    if (!publication.receipt)
      throw new Error("Website publication did not generate a build receipt.");
    await completeFullOntologyBuild(publication.fullBuild, publication.receipt);
    return { written, base: config.base };
  } catch (error) {
    primary = error;
    throw error;
  } finally {
    await releaseFullOntologyPublication(
      custody,
      publication.fullBuild,
      primary,
    );
  }
}
