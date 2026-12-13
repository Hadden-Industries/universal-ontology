import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  admitFullOntologyWrites,
  beginFullOntologyBuild,
  createFullOntologyAssets,
  completeFullOntologyBuild,
  endFullOntologyBuild,
  checkFullOntologyOutputPaths,
} from "./build/fullOntologyAssets.js";
import { resolveOutputPath } from "./build/sourceInventory.js";
import { assertPublicOntologyOutputDestination } from "./ontologyQueryArtifactRoots.js";
import {
  beginOntologyQueryPublication,
  releaseOntologyQueryPublication,
} from "./ontologyQueryPublicationOwnership.js";

/** Generate the same discovered dated full sets as the website build; stop without a receipt on failure. */
export async function createFullVersions({
  repositoryDirectory = fileURLToPath(new URL("../", import.meta.url)),
  sourceDirectory,
  outputDirectory,
  reportDirectory,
} = {}) {
  const context = {
    repositoryDirectory,
    sourceDirectory: resolve(
      sourceDirectory ?? resolve(repositoryDirectory, "src"),
    ),
    outputDirectory: resolve(
      outputDirectory ?? resolve(repositoryDirectory, "dist"),
    ),
    reportDirectory,
  };
  const publicOutput = {
    repositoryRoot: repositoryDirectory,
    sourceDirectory: context.sourceDirectory,
    outputDirectory: context.outputDirectory,
  };
  await assertPublicOntologyOutputDestination(publicOutput);
  const custody = await beginOntologyQueryPublication({
    producer: "website",
    ...publicOutput,
  });
  let state;
  let primary;
  try {
    state = await beginFullOntologyBuild(context);
    const { assets, receipt } = await createFullOntologyAssets(context);
    await checkFullOntologyOutputPaths(context, assets.keys());
    await admitFullOntologyWrites(state);
    for (const [path, bytes] of assets) {
      const destination = resolveOutputPath(state.ctx.outputDirectory, path);
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, bytes);
    }
    await completeFullOntologyBuild(state, receipt);
    return receipt;
  } catch (error) {
    primary = error;
    throw error;
  } finally {
    await releaseOntologyQueryPublication(
      {
        async release() {
          if (state) await endFullOntologyBuild(state);
          await custody.release();
        },
      },
      primary,
    );
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  try {
    const receipt = await createFullVersions();
    console.log(
      `Generated ${receipt.outputs.length} full ontology representation files.`,
    );
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
