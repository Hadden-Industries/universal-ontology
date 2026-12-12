import { stat } from "node:fs/promises";

import { createOntologyQueryArtifacts } from "./createOntologyQueryArtifacts.js";
import { renderOntologyAssetsWithWorkers } from "./ontologyAssetWorkerPool.js";
import { generateOntologyAliases } from "./ontologyAliases.js";
import { createFullOntologyAssets } from "./fullOntologyAssets.js";
import { ontologyPublicationBaseIri } from "./ontologyPublication.js";

export async function createOntologyBuildAssets({
  ontologySources,
  workerCount,
  fullOntologyContext,
}) {
  const aliases = await generateOntologyAliases({ ontologySources });
  const assets = new Map(aliases);
  const {
    artifactContentsByRelativePath,
    displayAssetContentsByRelativePath,
    assertSourcesUnchanged,
  } = await createOntologyQueryArtifacts({
    ontologySources,
    workerCount,
    includeDisplayAssets: true,
  });
  for (const [outputPath, content] of displayAssetContentsByRelativePath) {
    if (assets.has(outputPath))
      throw new Error(`Ontology build asset path collision: "${outputPath}".`);
    assets.set(outputPath, content);
  }
  const currentInputs = await Promise.all(
    ontologySources
      .filter(
        (source) =>
          !displayAssetContentsByRelativePath.has(
            `${source.outputPath}.jsonld`,
          ),
      )
      .map(async (source) => ({
        outputPath: source.outputPath,
        sourcePath: source.sourcePath,
        size: (await stat(source.sourcePath)).size,
        fallbackBaseIRI: ontologyPublicationBaseIri(source.outputPath),
      })),
  );

  for (const [outputPath, content] of aliases) {
    currentInputs.push({
      outputPath,
      content,
      size: content.byteLength,
      fallbackBaseIRI: ontologyPublicationBaseIri(outputPath),
    });
  }

  currentInputs.sort(({ outputPath: left }, { outputPath: right }) =>
    left < right ? -1 : left > right ? 1 : 0,
  );

  const renderedInputs = await renderOntologyAssetsWithWorkers({
    inputs: currentInputs,
    workerCount,
  });

  for (const { outputPath, jsonLdContent, csvContent } of renderedInputs) {
    assets.set(`${outputPath}.jsonld`, jsonLdContent);
    assets.set(`${outputPath}.csv`, csvContent);
  }

  for (const [relativePath, content] of artifactContentsByRelativePath) {
    const outputPath = `query/v1/${relativePath}`;

    if (assets.has(outputPath)) {
      // A collision means two independent build producers claim one deployed
      // URL. Failing closed prevents a query document from silently replacing
      // another ontology asset (or vice versa).
      throw new Error(`Ontology build asset path collision: "${outputPath}".`);
    }

    assets.set(outputPath, content);
  }

  await assertSourcesUnchanged();
  if (fullOntologyContext) {
    const full = await createFullOntologyAssets(fullOntologyContext);
    for (const [path, bytes] of full.assets) {
      if (assets.has(path))
        throw new Error(`Full ontology output collision: ${path}`);
      assets.set(path, bytes);
    }
    fullOntologyContext.onReceipt?.(full.receipt);
  }
  return assets;
}
