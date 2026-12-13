import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { posix } from "node:path";

import { resolveOutputPath } from "./sourceInventory.js";
import { createOntologyBuildAssets } from "./ontologyAssets.js";
import { createOntologyXmiDownloadBindings } from "./ontologyXmiDownloads.js";
import { assertWebsiteSourceOutputSeparation } from "../ontologyQueryArtifactRoots.js";
import {
  beginOntologyQueryPublication,
  releaseOntologyQueryPublication,
} from "../ontologyQueryPublicationOwnership.js";
import {
  beginFullOntologyBuild,
  completeFullOntologyBuild,
  endFullOntologyBuild,
  checkFullOntologyOutputPaths,
} from "./fullOntologyAssets.js";

function outputBytes(entry) {
  if (entry.type === "chunk") {
    return Buffer.from(entry.code, "utf8");
  }

  return typeof entry.source === "string"
    ? Buffer.from(entry.source, "utf8")
    : Buffer.from(entry.source);
}

export async function pruneUnchangedBundle({ bundle, outputDirectory }) {
  for (const [bundleKey, entry] of Object.entries(bundle)) {
    const destination = resolveOutputPath(outputDirectory, entry.fileName);

    try {
      const existing = await readFile(destination);

      if (existing.equals(outputBytes(entry))) {
        delete bundle[bundleKey];
      }
    } catch (error) {
      if (error?.code !== "ENOENT") {
        throw error;
      }
    }
  }
}

export function createContentAwareStaticCopyTargets({
  staticAssets,
  outputDirectory,
  command,
  preserveUnchanged = true,
}) {
  return staticAssets.map(({ sourcePath, outputPath }) => {
    const destination = resolveOutputPath(outputDirectory, outputPath);

    return {
      src: sourcePath.replaceAll("\\", "/"),
      dest: posix.dirname(outputPath),
      rename: {
        stripBase: true,
        name: posix.basename(outputPath),
      },
      transform: {
        encoding: "buffer",
        async handler(content) {
          if (command !== "build" || !preserveUnchanged) {
            return content;
          }

          try {
            const existing = await readFile(destination);
            return existing.equals(content) ? null : content;
          } catch (error) {
            if (error?.code === "ENOENT") {
              return content;
            }

            throw error;
          }
        },
      },
    };
  });
}

export function injectGlobalHead({ html, partial, filename }) {
  const openingHeads = [...html.matchAll(/<head(?:\s[^>]*)?>/giu)];
  const closingHeads = [...html.matchAll(/<\/head\s*>/giu)];

  if (
    openingHeads.length !== 1 ||
    closingHeads.length !== 1 ||
    openingHeads[0].index > closingHeads[0].index
  ) {
    throw new Error(`${filename} must contain exactly one <head> region.`);
  }

  const declaresIcon = (html.match(/<link\b[^>]*>/giu) ?? []).some((tag) => {
    const rel = tag.match(/\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/iu);
    const value = rel?.[1] ?? rel?.[2] ?? rel?.[3] ?? "";
    return value.toLowerCase().split(/\s+/u).includes("icon");
  });

  if (declaresIcon) {
    throw new Error(`${filename} already declares an icon link.`);
  }

  const closingHead = closingHeads[0].index;
  const closingHeadLine = html.lastIndexOf("\n", closingHead - 1) + 1;
  const closingHeadPrefix = html.slice(closingHeadLine, closingHead);
  const hasIndentedClosingHead = /^[\t ]*$/u.test(closingHeadPrefix);
  const insertionPoint = hasIndentedClosingHead ? closingHeadLine : closingHead;
  const indentation = hasIndentedClosingHead ? closingHeadPrefix : "";
  const leadingNewline = hasIndentedClosingHead ? "" : "\n";
  const indentedPartial = partial
    .split(/\r?\n/u)
    .map((line) => `${indentation}${line}`)
    .join("\n");

  return (
    `${html.slice(0, insertionPoint)}${leadingNewline}${indentedPartial}\n` +
    html.slice(insertionPoint)
  );
}

export function globalHeadPlugin({ partialPath }) {
  let partial;

  return {
    name: "universal-ontology-global-head",
    transformIndexHtml: {
      order: "post",
      async handler(html, context) {
        partial ??= (await readFile(partialPath, "utf8")).trimEnd();
        return injectGlobalHead({
          html,
          partial,
          filename: context.filename ?? "HTML entry",
        });
      },
    },
  };
}

/** Retain the build's causal root alongside an independently failed cleanup. */
function custodyRecoveryError(primary, recovery) {
  return new AggregateError(
    [primary, recovery],
    `${primary.message}; website custody cleanup failed: ${recovery.message}`,
    { cause: primary },
  );
}

/** Bind publication to one native build through terminal close and receipt sealing. */
export function ontologyAssetsPlugin({
  ontologySources,
  fullOntologyContext,
  publicationContext,
}) {
  const name = "universal-ontology-generated-assets";
  const publishes = Boolean(fullOntologyContext || publicationContext);
  const bindingMarkers = new Set();
  const activeOwners = new WeakSet();

  function bindingJson(receipt) {
    return JSON.stringify(
      createOntologyXmiDownloadBindings(receipt),
    ).replaceAll("<", "\\u003c");
  }

  function nativeWriter(releaseBuild) {
    let publication;
    let fullState;
    let receipt;
    let bindingMarker;
    let primaryError;
    let writesCompleted = false;
    let closing;

    async function close() {
      let finalizationError;
      try {
        if (fullState && writesCompleted && !primaryError) {
          try {
            await completeFullOntologyBuild(fullState, receipt);
          } catch (error) {
            primaryError = error;
            finalizationError = error;
          }
        }
        try {
          if (fullState) await endFullOntologyBuild(fullState);
          if (publication)
            await releaseOntologyQueryPublication(publication, primaryError);
        } catch (error) {
          if (
            primaryError &&
            error !== primaryError &&
            error.cause !== primaryError
          )
            throw custodyRecoveryError(primaryError, error);
          throw error;
        }
        releaseBuild?.();
        if (finalizationError) throw finalizationError;
      } finally {
        bindingMarkers.delete(bindingMarker);
      }
    }

    return {
      name,
      buildStart: {
        order: "pre",
        sequential: true,
        async handler() {
          writesCompleted = false;
          try {
            if (publicationContext) {
              await assertWebsiteSourceOutputSeparation(publicationContext);
              publication ??= await beginOntologyQueryPublication({
                producer: "website",
                ...publicationContext,
              });
            }
            if (fullOntologyContext)
              fullState ??= await beginFullOntologyBuild(fullOntologyContext);
            const assets = await createOntologyBuildAssets({
              ontologySources,
              fullOntologyContext: fullOntologyContext
                ? {
                    ...fullOntologyContext,
                    onReceipt: (value) => {
                      receipt = value;
                    },
                  }
                : undefined,
            });
            if (fullOntologyContext)
              await checkFullOntologyOutputPaths(
                fullOntologyContext,
                assets.keys(),
              );
            for (const [fileName, source] of assets)
              this.emitFile({ type: "asset", fileName, source });
            if (receipt) {
              // Vite supplies the actual bundle to HTML transforms. Carry the
              // binding in that bundle and remove it before output is written.
              bindingMarker ??= ".uo-xmi-bindings-" + randomUUID();
              bindingMarkers.add(bindingMarker);
              this.emitFile({
                type: "asset",
                fileName: bindingMarker,
                source: bindingJson(receipt),
              });
            }
          } catch (error) {
            primaryError ??= error;
            throw error;
          }
        },
      },
      buildEnd(error) {
        if (error) primaryError ??= error;
      },
      renderError(error) {
        primaryError ??= error;
      },
      generateBundle: {
        order: "post",
        handler(_options, bundle) {
          if (bindingMarker) delete bundle[bindingMarker];
        },
      },
      writeBundle: {
        order: "post",
        sequential: true,
        handler() {
          writesCompleted = true;
        },
      },
      closeBundle: {
        order: "post",
        sequential: true,
        handler(error) {
          // Rolldown can report a failed build here before Vite's one-shot
          // finally block closes the bundle. Keep the reservation until then.
          if (error) {
            primaryError ??= error;
            return;
          }
          return (closing ??= close());
        },
      },
    };
  }

  return {
    ...(publishes ? { name } : nativeWriter()),
    options: {
      order: "post",
      handler(options) {
        if (!publishes) return;
        const environment = this.environment;
        const owners = [
          environment.getTopLevelConfig(),
          ...environment.plugins.filter((plugin) => plugin.closeBundle),
        ];
        // Reject before Rolldown constructs a contender that could close
        // plugins shared with the active build.
        if (owners.some((owner) => activeOwners.has(owner)))
          throw new Error(
            "Website publication is already using this Vite builder or its build plugins. Wait for terminal close before rebuilding.",
          );
        const writer = nativeWriter(() => {
          for (const owner of owners) activeOwners.delete(owner);
        });
        // The writer's terminal hook follows the other post-ordered hooks.
        const plugins = options.plugins.filter(
          (plugin) => plugin?.name !== name,
        );
        for (const owner of owners) activeOwners.add(owner);
        return { ...options, plugins: [...plugins, writer] };
      },
    },
    transformIndexHtml: {
      order: "post",
      handler(_html, context) {
        const bundle = context.bundle ?? {};
        const marker = Object.keys(bundle).find((path) =>
          bindingMarkers.has(path),
        );
        const source = marker ? bundle[marker]?.source : undefined;
        return [
          {
            tag: "script",
            attrs: { id: "ontology-xmi-exports", type: "application/json" },
            children: typeof source === "string" ? source : bindingJson(),
            injectTo: "head",
          },
        ];
      },
    },
  };
}

export function outputCollisionPlugin({ reservedOutputPaths }) {
  return {
    name: "universal-ontology-output-collisions",
    generateBundle(_options, bundle) {
      for (const entry of Object.values(bundle)) {
        if (reservedOutputPaths.has(entry.fileName)) {
          throw new Error(
            `Vite output collides with a passthrough asset: ${entry.fileName}`,
          );
        }
      }
    },
  };
}

export function preserveUnchangedOutputPlugin({ outputDirectory }) {
  return {
    name: "universal-ontology-preserve-unchanged-output",
    generateBundle: {
      order: "post",
      async handler(_options, bundle) {
        await pruneUnchangedBundle({ bundle, outputDirectory });
      },
    },
  };
}
