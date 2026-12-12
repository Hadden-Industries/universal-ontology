import { createWaiterAwareSharedOperation } from "./createWaiterAwareSharedOperation.js";
import { calculateSha256 } from "./ontologyQueryArtifactCanonicalBytes.js";
import { parseOntologyQueryCatalogBytes } from "./ontologyQueryArtifactParsing.js";
import {
  isOntologyQueryError,
  OntologyQueryError,
} from "./ontologyQueryErrors.js";

/** Own the validated discovery generation and coalesce concurrent catalog reads. */
export function createOntologyQueryCatalogSession(repository) {
  const discovery = Symbol("discovery catalog");
  let current;
  const readTogether = createWaiterAwareSharedOperation({
    createWaiterCancellationError: ({ signal }) =>
      new OntologyQueryError("QUERY_CANCELLED", { cause: signal.reason }),
  });

  return {
    get current() {
      return current;
    },
    async load(signal, catalogSha256) {
      if (signal?.aborted)
        throw new OntologyQueryError("QUERY_CANCELLED", {
          cause: signal.reason,
        });
      if (current && (!catalogSha256 || catalogSha256 === current.sha256))
        return current;

      return readTogether({
        operationKey: catalogSha256 ?? discovery,
        signal,
        async executeOperation({ signal: readSignal }) {
          try {
            const bytes = await repository.readOntologyQueryCatalog({
              signal: readSignal,
              ...(catalogSha256 ? { catalogSha256 } : {}),
            });
            readSignal.throwIfAborted();
            const sha256 = await calculateSha256(bytes);
            readSignal.throwIfAborted();
            if (catalogSha256 && sha256 !== catalogSha256)
              throw new OntologyQueryError("QUERY_INDEX_DIGEST_MISMATCH");
            const loaded = {
              document: parseOntologyQueryCatalogBytes(bytes),
              sha256,
            };
            // Pinned reads never establish or change unpinned discovery.
            if (!catalogSha256) current = loaded;
            return loaded;
          } catch (error) {
            if (
              readSignal.aborted ||
              error?.name === "AbortError" ||
              error?.code === "ABORT_ERR"
            )
              throw new OntologyQueryError("QUERY_CANCELLED", { cause: error });
            if (isOntologyQueryError(error)) throw error;
            throw new OntologyQueryError("QUERY_INDEX_CATALOG_UNAVAILABLE", {
              cause: error,
            });
          }
        },
      });
    },
  };
}
