import { platform } from "node:process";
import { freezeJsonValueDeeply } from "./jsonValueImmutability.js";
import { randomBytes } from "node:crypto";
import { addAbortListener } from "node:events";
import { performance } from "node:perf_hooks";
import { createWaiterAwareSharedOperation } from "./createWaiterAwareSharedOperation.js";
import { createOntologyWorkspaceSearch } from "./createOntologyWorkspaceSearch.js";
import { isAbsolute, relative, resolve, parse, sep } from "node:path";
import { Worker } from "node:worker_threads";
import { OntologyQueryError } from "./ontologyQueryErrors.js";
const denied = () => new OntologyQueryError("ONTOLOGY_SOURCE_DENIED");
const inside = (base, path) => {
  const rel = relative(base, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};
/** Retain one immutable document worker behind a bounded, serial FIFO.
 * Cancellation settles its caller immediately, but an executing read keeps its
 * admission slot and original deadline until the worker replies or is lost.
 */
function startViewWorker(onStop) {
  const worker = new Worker(
    new URL("./ontologyStoreWorker.cjs", import.meta.url),
    {
      workerData: { documentView: true },
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 192 },
    },
  );
  const queue = [];
  let id = 0,
    active,
    stopped,
    published = false;
  function settleCaller(call, error, value) {
    if (call.settled) return;
    call.settled = true;
    call.abortListener?.[Symbol.dispose]();
    if (error) call.reject(error);
    else call.resolve(value);
  }
  function release(call) {
    clearTimeout(call.timer);
    call.abortListener?.[Symbol.dispose]();
  }
  function stop({ urgent = false, errorCode = "QUERY_CANCELLED" } = {}) {
    if (!urgent) worker.ref();
    if (!stopped) {
      stopped = worker.terminate();
      // Urgent failure returns a diagnostic without awaiting native disposal.
      // Normal close must keep its worker referenced through actual termination.
      if (urgent) worker.unref();
      onStop(stopped);
      for (const call of [active, ...queue]) {
        if (!call) continue;
        release(call);
        settleCaller(call, new OntologyQueryError(errorCode));
      }
      active = undefined;
      queue.length = 0;
    }
    return stopped;
  }
  function expireExecuting(call) {
    settleCaller(call, new OntologyQueryError("QUERY_DEADLINE_EXCEEDED"));
    void stop({ urgent: true, errorCode: "UNKNOWN_ONTOLOGY_RELEASE" });
  }
  function pump() {
    if (stopped || active || !queue.length) return;
    // Worker replies can run before expired timer callbacks after a parent
    // event-loop stall. Never dispatch work past its admitted monotonic expiry.
    while (queue.length && queue[0].expiresAt <= performance.now()) {
      const expired = queue.shift();
      release(expired);
      settleCaller(expired, new OntologyQueryError("QUERY_DEADLINE_EXCEEDED"));
    }
    if (!queue.length) return;
    active = queue.shift();
    try {
      worker.postMessage({
        id: active.id,
        method: active.method,
        input: active.input,
      });
    } catch {
      void stop({ urgent: true, errorCode: "INTERNAL_QUERY_FAILURE" });
    }
  }
  worker.on("error", () => {
    void stop({
      urgent: true,
      errorCode: published
        ? "UNKNOWN_ONTOLOGY_RELEASE"
        : "INTERNAL_QUERY_FAILURE",
    });
  });
  worker.on("exit", () => {
    void stop({
      urgent: true,
      errorCode: published
        ? "UNKNOWN_ONTOLOGY_RELEASE"
        : "INTERNAL_QUERY_FAILURE",
    });
  });
  worker.on("message", (msg) => {
    if (!active || msg.id !== active.id) return;
    const call = active;
    if (call.expiresAt <= performance.now()) {
      expireExecuting(call);
      return;
    }
    active = undefined;
    release(call);
    settleCaller(
      call,
      msg.error
        ? new OntologyQueryError(msg.error.code, { message: msg.error.message })
        : undefined,
      msg.value,
    );
    pump();
  });
  function assertAdmission(signal) {
    if (stopped) throw new OntologyQueryError("UNKNOWN_ONTOLOGY_RELEASE");
    if (signal?.aborted) throw new OntologyQueryError("QUERY_CANCELLED");
    if (queue.length + (active ? 1 : 0) >= 8)
      throw new OntologyQueryError("QUERY_QUEUE_FULL");
  }
  return {
    stop,
    publish() {
      published = true;
    },
    get busy() {
      return Boolean(active) || queue.length > 0;
    },
    async run(method, input, signal) {
      assertAdmission(signal);
      // Cloning invokes enumerable getters, which can abort, close the view or
      // admit nested requests. Validate again before registering this call.
      const capturedInput = structuredClone(input);
      assertAdmission(signal);
      return new Promise((resolve, reject) => {
        // Queuing must preserve postMessage's original admission-time snapshot.
        const call = {
          id: ++id,
          method,
          input: capturedInput,
          expiresAt: performance.now() + 15000,
          resolve,
          reject,
          settled: false,
        };
        call.cancel = () => {
          settleCaller(call, new OntologyQueryError("QUERY_CANCELLED"));
          if (active !== call) {
            queue.splice(queue.indexOf(call), 1);
            release(call);
          }
        };
        // Admission owns the deadline. Draining or queued work never resets it.
        call.timer = setTimeout(() => {
          if (active === call) {
            expireExecuting(call);
          } else {
            settleCaller(
              call,
              new OntologyQueryError("QUERY_DEADLINE_EXCEEDED"),
            );
            const index = queue.indexOf(call);
            if (index !== -1) queue.splice(index, 1);
            release(call);
          }
        }, 15000);
        if (signal) call.abortListener = addAbortListener(signal, call.cancel);
        queue.push(call);
        pump();
      });
    },
  };
}

/** File and worker authority for one local operator. A failed open owns only
 * its candidate worker; previously accepted workers continue serving queries.
 * The startup owner can observe urgent termination separately from the
 * diagnostic so a replacement workspace waits for the worker slot to clear.
 */
export async function createFileOntologyWorkspace({
  file,
  root,
  parsingMode = "compatible",
  bindings = [],
  requireComplete = false,
  format: initialFormat,
  signal,
  reviewedStartupDocument,
  onStartupWorkerTermination,
}) {
  const selected = file && resolve(file),
    base = root && resolve(root);
  const views = new Map();
  const terminating = new Map();
  const scheduled = new Map();
  const share = createWaiterAwareSharedOperation({
    createWaiterCancellationError: () =>
      new OntologyQueryError("QUERY_CANCELLED"),
  });
  let current,
    loading = false,
    closed = false,
    candidate;
  const pager = createOntologyWorkspaceSearch(get, () => current);
  function get(id = current) {
    const v = views.get(id);
    if (!v)
      throw new OntologyQueryError("UNKNOWN_ONTOLOGY_RELEASE", {
        message: "View expired or unknown. Reopen the ontology.",
      });
    return v;
  }
  async function loadDocument(
    { path, parsingMode: mode, format },
    options = {},
  ) {
    if (closed || options.signal?.aborted)
      throw new OntologyQueryError("QUERY_CANCELLED");
    const actual = resolve(path);
    if (
      (actual !== selected && !(base && inside(base, actual))) ||
      (platform === "win32" &&
        (/^[\\\\][\\\\][?.]/u.test(actual) ||
          actual.slice(parse(actual).root.length).includes(":")))
    )
      throw denied();
    if (loading || terminating.size || views.size >= 8)
      throw new OntologyQueryError(
        loading || terminating.size
          ? "QUERY_QUEUE_FULL"
          : "DATASET_LIMIT_EXCEEDED",
      );
    loading = true;
    let openFailure;
    try {
      const started = startViewWorker((termination) => {
        terminating.set(termination, started);
        void termination.then(
          () => terminating.delete(termination),
          () => {}, // Unconfirmed disposal must not free a worker slot.
        );
        for (const [id, v] of views) {
          if (v.worker === started) {
            views.delete(id);
            // Losing the default never silently selects a different document.
            if (current === id) current = undefined;
          }
        }
      });
      candidate = started;
      const info = await candidate.run(
        "open",
        {
          path: actual,
          remainingSourceBytes:
            64 * 1024 * 1024 -
            [...views.values()].reduce(
              (sum, v) => sum + v.info.capturedBytes,
              0,
            ),
          viewId: randomBytes(32).toString("hex"),
          root: actual === selected ? undefined : base,
          parsingMode: mode ?? parsingMode,
          bindings,
          requireComplete,
          reviewedDocument: options.reviewedDocument,
          format: format ?? (actual === selected ? initialFormat : undefined),
        },
        options.signal,
      );
      if (closed || options.signal?.aborted)
        throw new OntologyQueryError("QUERY_CANCELLED");
      freezeJsonValueDeeply(info);
      const existing = [...views.values()].find(
        (v) =>
          v.info.snapshotRef.selectionSha256 ===
          info.snapshotRef.selectionSha256,
      );
      if (existing) {
        await candidate.stop();
        candidate = undefined;
        if (closed || options.signal?.aborted)
          throw new OntologyQueryError("QUERY_CANCELLED");
        if (!views.has(existing.info.ontologyId))
          throw new OntologyQueryError("UNKNOWN_ONTOLOGY_RELEASE");
        current = existing.info.ontologyId;
        views.delete(current);
        views.set(current, existing);
        return existing.info;
      }
      views.set(info.ontologyId, { info, worker: candidate, path: actual });
      candidate.publish();
      candidate = undefined;
      current = info.ontologyId;
      return info;
    } catch (error) {
      openFailure = error;
      throw error;
    } finally {
      if (candidate) {
        const urgent =
          options.signal?.aborted ||
          [
            "QUERY_CANCELLED",
            "QUERY_DEADLINE_EXCEEDED",
            "UNKNOWN_ONTOLOGY_RELEASE",
            "INTERNAL_QUERY_FAILURE",
          ].includes(openFailure?.errorCode);
        const termination = candidate.stop({ urgent });
        // A completed refusal has no stalled read to escape. Release its
        // candidate before allowing the next ordinary open to consume capacity.
        if (urgent) options.onStartupWorkerTermination?.(termination);
        else await termination;
      }
      candidate = undefined;
      loading = false;
    }
  }
  function openDocument(input, options = {}) {
    const prior = [...views.values()]
      .reverse()
      .find((v) => v.path === resolve(input.path));
    const request = {
      ...input,
      parsingMode: input.parsingMode ?? prior?.info.parsingMode ?? parsingMode,
      format: input.format ?? prior?.info.format,
    };
    // Only join a capture that has not started. Once the worker can see
    // filesystem bytes a later refresh must perform its own observation.
    // json-identity-contract: ordered-tuple; owner: Document workspace; reason: Path, mode and optional syntax select a pending capture.
    const key = JSON.stringify([
      resolve(input.path),
      request.parsingMode,
      request.format ?? null,
    ]);
    const cohort = scheduled.get(key) ?? {};
    scheduled.set(key, cohort);
    queueMicrotask(() => {
      if (scheduled.get(key) === cohort) scheduled.delete(key);
    });
    return share({
      operationKey: cohort,
      signal: options.signal,
      executeOperation: async ({ signal }) => {
        await Promise.resolve();
        if (signal.aborted) throw new OntologyQueryError("QUERY_CANCELLED");
        return loadDocument(request, { signal });
      },
    });
  }
  const workspace = {
    openDocument,
    list: () => ({
      ontologies: [...views.values()].map(
        ({
          info: {
            ontologyId,
            title,
            parsingMode,
            format,
            classCount,
            versionIri,
            ontologyIri,
            interpretation,
          },
        }) => ({
          ontologyId,
          title,
          parsingMode,
          format,
          classCount,
          versionIri,
          ontologyIri,
          interpretation,
        }),
      ),
    }),
    async closeView({ ontologyId }) {
      const v = get(ontologyId);
      if (v.worker.busy)
        throw new OntologyQueryError("QUERY_QUEUE_FULL", {
          message:
            "This ontology is serving an active request. Retry closing it after the request finishes.",
        });
      views.delete(ontologyId);
      if (current === ontologyId) current = [...views.keys()].at(-1);
      await v.worker.stop();
      return { closed: true };
    },
    async request(method, input, signal) {
      if (method === "search") return pager.search(input, signal);
      const v = get(
        input.entityHandle?.ontologyId ??
          input.resourceHandle?.ontologyId ??
          input.ontologyId,
      );
      return v.worker.run(method, input, signal);
    },
    async close() {
      closed = true;
      pager.close();
      await Promise.all(
        [...views.values()]
          .map((v) => v.worker.stop())
          .concat(
            candidate ? [candidate.stop()] : [],
            [...terminating.values()].map((worker) => worker.stop()),
          ),
      );
      views.clear();
    },
  };
  if (selected) {
    // A failed first open publishes no views. Its candidate already owns
    // termination. Return the diagnostic even if a native read is stalled.
    await loadDocument(
      { path: selected },
      {
        signal,
        reviewedDocument: reviewedStartupDocument,
        onStartupWorkerTermination,
      },
    );
  }
  return workspace;
}
