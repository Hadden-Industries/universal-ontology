import { jest } from "@jest/globals";
import { Worker as NativeWorker } from "node:worker_threads";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";

const workers = [];
class BarrierWorker extends NativeWorker {
  constructor(url, options) {
    const gate = new Int32Array(new SharedArrayBuffer(4));
    super(
      new URL(
        "./fixtures/direct-ontology/delayed-document-worker.cjs",
        import.meta.url,
      ),
      {
        ...options,
        workerData: {
          ...options.workerData,
          gate: gate.buffer,
          documentWorkerPath: fileURLToPath(url),
        },
      },
    );
    this.gate = gate;
    this.starts = [];
    this.startedWaiters = [];
    this.dispatched = [];
    workers.push(this);
  }
  postMessage(message) {
    this.dispatched?.push(message);
    return super.postMessage(message);
  }
  on(event, listener) {
    return super.on(
      event,
      event === "message"
        ? (message) => {
            if (message.fixtureEvent === "started") {
              this.starts.push(message);
              this.startedWaiters.shift()?.(message);
            } else listener(message);
          }
        : listener,
    );
  }
  hold() {
    Atomics.store(this.gate, 0, 1);
  }
  release() {
    Atomics.store(this.gate, 0, 0);
    Atomics.notify(this.gate, 0);
  }
  nextStart() {
    return new Promise((resolve) => this.startedWaiters.push(resolve));
  }
}
jest.unstable_mockModule("node:worker_threads", () => ({
  Worker: BarrierWorker,
}));
const { createFileOntologyWorkspace } =
  await import("../src/createFileOntologyWorkspace.js");
const fixture = fileURLToPath(
  new URL(
    "./fixtures/direct-ontology/definition-occurrences.ttl",
    import.meta.url,
  ),
);

afterEach(async () => {
  jest.restoreAllMocks();
  for (const worker of workers.splice(0)) {
    worker.release();
    await worker.terminate();
  }
});

test.each(["resolve", "search"])(
  "cancelling executing %s drains its late reply without evicting its view or queued sibling",
  async (method) => {
    const root = await mkdtemp(join(tmpdir(), "ontology-drain-"));
    const file = join(root, "view.ttl");
    let workspace;
    try {
      await copyFile(fixture, file);
      workspace = await createFileOntologyWorkspace({ file });
      const before = workspace.list();
      const worker = workers.at(-1);
      await rm(file);
      worker.hold();
      const started = worker.nextStart();
      const controller = new AbortController();
      const active = workspace.request(
        method,
        method === "resolve" ? { name: "record" } : { queryText: "record" },
        controller.signal,
      );
      await started;
      const sibling = workspace.request(
        method === "resolve" ? "search" : "resolve",
        method === "resolve" ? { queryText: "record" } : { name: "record" },
      );
      controller.abort();
      await expect(active).rejects.toMatchObject({
        errorCode: "QUERY_CANCELLED",
      });
      expect(worker.starts).toHaveLength(1);
      expect(worker.dispatched).toHaveLength(2); // open, executing request only
      expect(workspace.list()).toEqual(before);
      await expect(
        workspace.closeView(before.ontologies[0]),
      ).rejects.toMatchObject({ errorCode: "QUERY_QUEUE_FULL" });
      worker.release();
      expect((await sibling).matches[0].entityHandle.ontologyId).toBe(
        before.ontologies[0].ontologyId,
      );
      expect(
        (await workspace.request("resolve", { name: "record" })).matches,
      ).toHaveLength(1);
      expect(workspace.list()).toEqual(before);
    } finally {
      workers.at(-1)?.release();
      await workspace?.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("a queued cancellation removes only that call and the draining active request still consumes capacity", async () => {
  const workspace = await createFileOntologyWorkspace({ file: fixture });
  const worker = workers.at(-1);
  try {
    worker.hold();
    const started = worker.nextStart();
    const activeController = new AbortController();
    const active = workspace.request(
      "resolve",
      { name: "record" },
      activeController.signal,
    );
    await started;
    const queuedController = new AbortController();
    const queued = workspace.request(
      "search",
      { queryText: "record" },
      queuedController.signal,
    );
    queuedController.abort();
    await expect(queued).rejects.toMatchObject({
      errorCode: "QUERY_CANCELLED",
    });
    activeController.abort();
    await expect(active).rejects.toMatchObject({
      errorCode: "QUERY_CANCELLED",
    });
    const siblings = Array.from({ length: 7 }, () =>
      workspace.request("resolve", { name: "record" }),
    );
    await expect(
      workspace.request("resolve", { name: "record" }),
    ).rejects.toMatchObject({ errorCode: "QUERY_QUEUE_FULL" });
    expect(worker.starts).toHaveLength(1);
    expect(worker.dispatched).toHaveLength(2);
    worker.release();
    for (const result of await Promise.all(siblings))
      expect(result.matches).toHaveLength(1);
    expect(worker.starts).toHaveLength(1);
  } finally {
    worker.release();
    await workspace.close();
  }
});

test("an admitted queued deadline expires alone without dispatch or stopping the active read", async () => {
  const workspace = await createFileOntologyWorkspace({ file: fixture });
  const worker = workers.at(-1);
  const timers = jest.spyOn(globalThis, "setTimeout");
  try {
    worker.hold();
    const started = worker.nextStart();
    const active = workspace.request("resolve", { name: "record" });
    await started;
    const queued = workspace.request("resolve", { name: "record" });
    const queuedResult = expect(queued).rejects.toMatchObject({
      errorCode: "QUERY_DEADLINE_EXCEEDED",
    });
    // Deliver this request's admitted deadline deterministically, independently
    // of the event loop's scheduling of another expired timer.
    expect(timers.mock.calls.map(([, delay]) => delay)).toEqual([15000, 15000]);
    timers.mock.calls[1][0]();
    await queuedResult;
    expect(worker.dispatched).toHaveLength(2);
    expect(workspace.list().ontologies).toHaveLength(1);
    worker.release();
    expect((await active).matches).toHaveLength(1);
    expect(
      (await workspace.request("resolve", { name: "record" })).matches,
    ).toHaveLength(1);
    expect(worker.dispatched).toHaveLength(3);
  } finally {
    worker.release();
    await workspace.close();
  }
});

test("queued reads retain the arguments admitted before a caller mutates its input", async () => {
  const workspace = await createFileOntologyWorkspace({ file: fixture });
  const worker = workers.at(-1);
  try {
    worker.hold();
    const started = worker.nextStart();
    const active = workspace.request("resolve", { name: "record" });
    await started;
    const input = { name: "record" };
    const queued = workspace.request("resolve", input);
    input.name = "unrelated";
    worker.release();
    expect((await active).matches).toHaveLength(1);
    expect((await queued).matches).toHaveLength(1);
  } finally {
    worker.release();
    await workspace.close();
  }
});

test("an overdue queued request expires before dispatch even when worker replies precede timers", async () => {
  const workspace = await createFileOntologyWorkspace({ file: fixture });
  const worker = workers.at(-1);
  const clock = jest.spyOn(performance, "now").mockReturnValue(0);
  try {
    worker.hold();
    const started = worker.nextStart();
    const active = workspace.request("resolve", { name: "record" });
    await started;
    const queued = workspace.request("resolve", { name: "record" });
    const expired = expect(queued).rejects.toMatchObject({
      errorCode: "QUERY_DEADLINE_EXCEEDED",
    });
    // The executing reply arrives before its deadline. By the time the
    // dispatcher inspects the queue, the next request has expired.
    clock.mockReturnValueOnce(14999).mockReturnValue(15001);
    worker.release();
    expect((await active).matches).toHaveLength(1);
    await expired;
    expect(worker.dispatched).toHaveLength(2);
    expect(workspace.list().ontologies).toHaveLength(1);
    expect(
      (await workspace.request("resolve", { name: "record" })).matches,
    ).toHaveLength(1);
  } finally {
    worker.release();
    await workspace.close();
  }
});

test.each([false, true])(
  "an overdue executing reply retires its view before queued dispatch (cancelled=%s)",
  async (cancelled) => {
    const workspace = await createFileOntologyWorkspace({ file: fixture });
    const worker = workers.at(-1);
    const clock = jest.spyOn(performance, "now").mockReturnValue(0);
    try {
      worker.hold();
      const started = worker.nextStart();
      const controller = new AbortController();
      const active = workspace.request(
        "resolve",
        { name: "record" },
        controller.signal,
      );
      await started;
      const activeResult = expect(active).rejects.toMatchObject({
        errorCode: cancelled ? "QUERY_CANCELLED" : "QUERY_DEADLINE_EXCEEDED",
      });
      if (cancelled) {
        controller.abort();
        await activeResult;
      }

      clock.mockReturnValue(1000);
      const sibling = workspace.request("resolve", { name: "record" });
      const siblingResult = expect(sibling).rejects.toMatchObject({
        errorCode: "UNKNOWN_ONTOLOGY_RELEASE",
      });
      clock.mockReturnValue(15001);
      worker.release();

      await Promise.all([activeResult, siblingResult]);
      expect(worker.dispatched).toHaveLength(2);
      expect(workspace.list().ontologies).toEqual([]);
    } finally {
      worker.release();
      await workspace.close();
    }
  },
);

test("argument getters cannot bypass cancellation or the eight-call admission limit", async () => {
  const workspace = await createFileOntologyWorkspace({ file: fixture });
  const worker = workers.at(-1);
  try {
    const controller = new AbortController();
    const cancelled = workspace.request(
      "resolve",
      {
        get name() {
          controller.abort();
          return "record";
        },
      },
      controller.signal,
    );
    await expect(cancelled).rejects.toMatchObject({
      errorCode: "QUERY_CANCELLED",
    });
    worker.hold();
    const siblings = [];
    const outer = workspace.request("resolve", {
      get name() {
        for (let index = 0; index < 8; index++)
          siblings.push(workspace.request("resolve", { name: "record" }));
        return "record";
      },
    });
    await expect(outer).rejects.toMatchObject({
      errorCode: "QUERY_QUEUE_FULL",
    });
    expect(worker.dispatched).toHaveLength(2);
    worker.release();
    expect(
      (await Promise.all(siblings)).every(
        (result) => result.matches.length === 1,
      ),
    ).toBe(true);
  } finally {
    worker.release();
    await workspace.close();
  }
});

test("earlier abort listeners cannot suppress queued cancellation", async () => {
  const workspace = await createFileOntologyWorkspace({ file: fixture });
  const worker = workers.at(-1);
  try {
    worker.hold();
    const started = worker.nextStart();
    const active = workspace.request("resolve", { name: "record" });
    await started;
    const controller = new AbortController();
    controller.signal.addEventListener("abort", (event) =>
      event.stopImmediatePropagation(),
    );
    const queued = workspace.request(
      "resolve",
      { name: "record" },
      controller.signal,
    );
    const cancelled = expect(queued).rejects.toMatchObject({
      errorCode: "QUERY_CANCELLED",
    });
    controller.abort();
    worker.release();
    await cancelled;
    expect((await active).matches).toHaveLength(1);
    expect(worker.dispatched).toHaveLength(2);
    expect(workspace.list().ontologies).toHaveLength(1);
  } finally {
    worker.release();
    await workspace.close();
  }
});

test("a candidate worker crash during open is an internal failure rather than an expired view", async () => {
  const workspace = await createFileOntologyWorkspace({
    root: join(fixture, ".."),
  });
  const opening = workspace.openDocument({ path: fixture });
  const failure = expect(opening).rejects.toMatchObject({
    errorCode: "INTERNAL_QUERY_FAILURE",
  });
  try {
    // Let the owning open allocate its candidate before terminating that worker.
    await Promise.resolve();
    await Promise.resolve();
    const worker = workers.at(-1);
    expect(worker).toBeDefined();
    await worker.terminate();
    await failure;
    expect(workspace.list().ontologies).toEqual([]);
  } finally {
    await workspace.close();
  }
});

test("operator close terminates a draining worker and cancels its queued sibling before reporting completion", async () => {
  const workspace = await createFileOntologyWorkspace({ file: fixture });
  const worker = workers.at(-1);
  try {
    worker.hold();
    const started = worker.nextStart();
    const controller = new AbortController();
    const active = workspace.request(
      "resolve",
      { name: "record" },
      controller.signal,
    );
    await started;
    const sibling = workspace.request("resolve", { name: "record" });
    const siblingResult = expect(sibling).rejects.toMatchObject({
      errorCode: "QUERY_CANCELLED",
    });
    controller.abort();
    await expect(active).rejects.toMatchObject({
      errorCode: "QUERY_CANCELLED",
    });
    // Keep the worker held: only actual owner termination can finish disposal.
    await workspace.close();
    await siblingResult;
    expect(worker.threadId).toBe(-1);
    expect(workspace.list().ontologies).toEqual([]);
    await workspace.close();
  } finally {
    worker.release();
    await workspace.close();
  }
});

test("a cancelled executing read keeps its original hard deadline and explicitly loses its exact view", async () => {
  const workspace = await createFileOntologyWorkspace({ file: fixture });
  const worker = workers.at(-1);
  const timers = jest.spyOn(globalThis, "setTimeout");
  const clearedTimers = jest.spyOn(globalThis, "clearTimeout");
  try {
    const original = workspace.list().ontologies[0];
    worker.hold();
    const started = worker.nextStart();
    const controller = new AbortController();
    const active = workspace.request(
      "resolve",
      { name: "record" },
      controller.signal,
    );
    await started;
    const admittedDeadline = timers.mock.calls[0];
    controller.abort();
    await expect(active).rejects.toMatchObject({
      errorCode: "QUERY_CANCELLED",
    });
    expect(timers.mock.calls).toHaveLength(1);
    expect(admittedDeadline[1]).toBe(15000);
    expect(clearedTimers).not.toHaveBeenCalledWith(
      timers.mock.results[0].value,
    );
    const sibling = workspace.request("resolve", {
      ontologyId: original.ontologyId,
      name: "record",
    });
    const siblingResult = expect(sibling).rejects.toMatchObject({
      errorCode: "UNKNOWN_ONTOLOGY_RELEASE",
    });
    admittedDeadline[0]();
    await siblingResult;
    expect(workspace.list().ontologies).toEqual([]);
    await expect(
      workspace.request("resolve", { name: "record" }),
    ).rejects.toMatchObject({ errorCode: "UNKNOWN_ONTOLOGY_RELEASE" });
    await expect(
      workspace.request("resolve", {
        ontologyId: original.ontologyId,
        name: "record",
      }),
    ).rejects.toMatchObject({ errorCode: "UNKNOWN_ONTOLOGY_RELEASE" });
    await expect(
      workspace.openDocument({ path: fixture }),
    ).rejects.toMatchObject({ errorCode: "QUERY_QUEUE_FULL" });
  } finally {
    worker.release();
    await workspace.close();
  }
});

test("crashing the default preserves an explicit sibling and requires an explicit reopen for default recovery", async () => {
  const root = await mkdtemp(join(tmpdir(), "ontology-lost-default-"));
  const firstPath = join(root, "first.ttl");
  const secondPath = join(root, "second.ttl");
  let workspace;
  try {
    await copyFile(fixture, firstPath);
    await writeFile(
      secondPath,
      '@prefix owl:<http://www.w3.org/2002/07/owl#>. @prefix skos:<http://www.w3.org/2004/02/skos/core#>. <urn:second> a owl:Ontology. <urn:record> a owl:Class; skos:prefLabel "record"@en.',
    );
    workspace = await createFileOntologyWorkspace({ root });
    const first = await workspace.openDocument({ path: firstPath });
    const second = await workspace.openDocument({ path: secondPath });
    await workers.at(-1).terminate();
    expect(workspace.list().ontologies.map((view) => view.ontologyId)).toEqual([
      first.ontologyId,
    ]);
    await expect(
      workspace.request("resolve", { name: "record" }),
    ).rejects.toMatchObject({ errorCode: "UNKNOWN_ONTOLOGY_RELEASE" });
    expect(
      (
        await workspace.request("resolve", {
          ontologyId: first.ontologyId,
          name: "record",
        })
      ).matches,
    ).toHaveLength(1);
    await expect(
      workspace.request("resolve", {
        ontologyId: second.ontologyId,
        name: "record",
      }),
    ).rejects.toMatchObject({ errorCode: "UNKNOWN_ONTOLOGY_RELEASE" });
    const reopened = await workspace.openDocument({ path: secondPath });
    expect(reopened.ontologyId).not.toBe(second.ontologyId);
    expect(
      (await workspace.request("resolve", { name: "record" })).matches[0]
        .entityHandle.ontologyId,
    ).toBe(reopened.ontologyId);
  } finally {
    await workspace?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("cancelling an executing multi-view cursor page leaves replay offsets and the default unchanged", async () => {
  const root = await mkdtemp(join(tmpdir(), "ontology-cursor-cancel-"));
  const firstPath = join(root, "first.ttl");
  const secondPath = join(root, "second.ttl");
  let workspace;
  try {
    await copyFile(fixture, firstPath);
    await writeFile(
      secondPath,
      '@prefix owl:<http://www.w3.org/2002/07/owl#>. @prefix skos:<http://www.w3.org/2004/02/skos/core#>. <urn:second> a owl:Ontology. <urn:second:record> a owl:Class; skos:prefLabel "record"@en.',
    );
    workspace = await createFileOntologyWorkspace({ root });
    const first = await workspace.openDocument({ path: firstPath });
    const worker = workers.at(-1);
    const second = await workspace.openDocument({ path: secondPath });
    const before = workspace.list();
    const page = await workspace.request("search", {
      ontologyIds: [first.ontologyId, second.ontologyId],
      queryText: "record",
      maximumResultCount: 1,
    });
    expect(page.total).toBe(2);
    expect(page.nextCursor).toEqual(expect.any(String));
    const request = { cursor: page.nextCursor, maximumResultCount: 1 };
    const expected = await workspace.request("search", request);
    await Promise.all([rm(firstPath), rm(secondPath)]);
    worker.hold();
    const started = worker.nextStart();
    const controller = new AbortController();
    const cancelled = workspace.request("search", request, controller.signal);
    await started;
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({
      errorCode: "QUERY_CANCELLED",
    });
    expect(workspace.list()).toEqual(before);
    worker.release();
    const replay = await workspace.request("search", request);
    expect(replay).toEqual(expected);
    expect(
      (await workspace.request("resolve", { name: "record" })).matches[0]
        .entityHandle.ontologyId,
    ).toBe(second.ontologyId);
  } finally {
    for (const worker of workers) worker.release();
    await workspace?.close();
    await rm(root, { recursive: true, force: true });
  }
});
