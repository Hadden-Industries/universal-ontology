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

/** Bind product lifecycle callbacks to their native Rolldown invocation. */
export function ontologyAssetsPlugin({
  ontologySources,
  fullOntologyContext,
  publicationContext,
}) {
  const name = "universal-ontology-generated-assets";
  const bindingMarkers = new Set();

  function bindingJson(receipt) {
    return JSON.stringify(
      createOntologyXmiDownloadBindings(receipt),
    ).replaceAll("<", "\\u003c");
  }

  function createCycle() {
    const { promise: settled, resolve: settle } = Promise.withResolvers();
    return { writesCompleted: false, settled, settle };
  }

  async function finish(invocation) {
    if (!invocation || invocation.closed || invocation.uncertain) return;
    if (invocation.finishing) return invocation.finishing;
    invocation.finishing = (async () => {
      try {
        if (invocation.fullState) {
          await endFullOntologyBuild(invocation.fullState);
          invocation.fullState = undefined;
        }
        if (invocation.publication) {
          await releaseOntologyQueryPublication(
            invocation.publication,
            invocation.primaryError,
          );
          invocation.publication = undefined;
        }
        invocation.closed = true;
      } catch (error) {
        invocation.uncertain = true;
        if (
          invocation.primaryError &&
          error !== invocation.primaryError &&
          error.cause !== invocation.primaryError
        )
          throw custodyRecoveryError(invocation.primaryError, error);
        throw error;
      } finally {
        bindingMarkers.delete(invocation.bindingMarker);
        invocation.settle();
      }
    })();
    return invocation.finishing;
  }

  async function waitForWatchClose(previous, closeExpected) {
    if (!previous || previous.closed) return;
    const uncertainty = () =>
      new Error(
        "The preceding website watch cycle has unverified custody. Inspect its retained evidence before starting a fresh watcher.",
      );
    if (previous.uncertain || (!closeExpected && !previous.finishing))
      throw uncertainty();
    let timeout;
    try {
      await Promise.race([
        previous.settled,
        new Promise((resolve, reject) => {
          timeout = setTimeout(() => reject(uncertainty()), 30000);
        }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
    if (!previous.closed) throw uncertainty();
  }

  function nativeWriter(watchMode) {
    let cycle;
    let pendingClose;
    let precedingWriter;

    async function finalize(invocation) {
      if (!invocation || invocation.closed || invocation.uncertain) return;
      invocation.finalizing ??= (async () => {
        let finalizationError;
        if (
          invocation.fullState &&
          invocation.writesCompleted &&
          !invocation.primaryError
        ) {
          try {
            await completeFullOntologyBuild(
              invocation.fullState,
              invocation.receipt,
            );
          } catch (error) {
            invocation.primaryError = error;
            finalizationError = error;
          }
        }
        await finish(invocation);
        if (finalizationError) throw finalizationError;
      })();
      return invocation.finalizing;
    }

    return {
      name,
      buildStart: {
        order: "pre",
        sequential: true,
        async handler() {
          const previous = pendingClose ?? precedingWriter;
          if (!cycle || watchMode) cycle = createCycle();
          const invocation = cycle;
          invocation.writesCompleted = false;
          try {
            if (watchMode) {
              await waitForWatchClose(previous, pendingClose === previous);
              precedingWriter = invocation;
            }
            if (publicationContext) {
              await assertWebsiteSourceOutputSeparation(publicationContext);
              invocation.publication ??= await beginOntologyQueryPublication({
                producer: "website",
                ...publicationContext,
              });
            }
            if (fullOntologyContext)
              invocation.fullState ??=
                await beginFullOntologyBuild(fullOntologyContext);
            const assets = await createOntologyBuildAssets({
              ontologySources,
              fullOntologyContext: fullOntologyContext
                ? {
                    ...fullOntologyContext,
                    onReceipt: (value) => {
                      invocation.receipt = value;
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
            if (invocation.receipt) {
              // Vite supplies the actual bundle to HTML transforms. Carry the
              // binding in that bundle and remove it before output is written.
              invocation.bindingMarker ??= ".uo-xmi-bindings-" + randomUUID();
              bindingMarkers.add(invocation.bindingMarker);
              this.emitFile({
                type: "asset",
                fileName: invocation.bindingMarker,
                source: bindingJson(invocation.receipt),
              });
            }
          } catch (error) {
            invocation.primaryError = error;
            await finish(invocation);
            throw error;
          }
        },
      },
      async buildEnd(error) {
        if (error && cycle) {
          cycle.primaryError ??= error;
          await finish(cycle);
        }
      },
      async renderError(error) {
        if (!cycle) return;
        cycle.primaryError ??= error;
        if (watchMode) {
          if (pendingClose === cycle) pendingClose = undefined;
          await finish(cycle);
        }
      },
      generateBundle: {
        order: "post",
        handler(_options, bundle, isWrite) {
          if (cycle?.bindingMarker) delete bundle[cycle.bindingMarker];
          if (watchMode && isWrite === false) pendingClose = cycle;
        },
      },
      // Vite closes even when bundle.write fails. Only a completed write can
      // qualify the full-ontology output for receipt sealing.
      writeBundle: {
        order: "post",
        sequential: true,
        handler() {
          if (cycle) cycle.writesCompleted = true;
          if (watchMode) pendingClose = cycle;
        },
      },
      closeBundle: {
        order: "post",
        sequential: true,
        async handler(error) {
          // A watcher closes the actual successful result asynchronously.
          // Keep that result associated with its completed output cycle.
          const invocation = watchMode && !error ? pendingClose : cycle;
          if (!invocation) return;
          if (error) invocation.primaryError ??= error;
          await finalize(invocation);
          if (pendingClose === invocation) pendingClose = undefined;
        },
      },
    };
  }

  return {
    ...nativeWriter(false),
    options: {
      order: "post",
      handler(options) {
        if (!publicationContext && !fullOntologyContext) return;
        // The supplier consumes the options returned for each native build or
        // watcher. Fresh hooks keep later callbacks on their original writer.
        const writer = nativeWriter(Boolean(this.meta?.watchMode));
        return {
          ...options,
          plugins: options.plugins.map((plugin) =>
            plugin?.name === name ? writer : plugin,
          ),
        };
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
