import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

import { jest } from "@jest/globals";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { serveStdio } from "@modelcontextprotocol/server/stdio";

import { createUniversalOntologyMcpServer } from "../src/createUniversalOntologyMcpServer.js";
import { UNIVERSAL_ONTOLOGY_MCP_SERVER_INFO } from "../src/universalOntologyMcpMetadata.js";
import { runUniversalOntologyMcpStdioServer } from "../src/runUniversalOntologyMcpStdioServer.js";

function createWritableRecorder() {
  const writes = [];
  return {
    writes,
    write(value) {
      writes.push(value);
      return true;
    },
  };
}

function createProcessSeams() {
  const standardInput = new EventEmitter();
  standardInput.readableEnded = false;
  return {
    standardInput,
    standardOutput: createWritableRecorder(),
    standardError: createWritableRecorder(),
    signalEmitter: new EventEmitter(),
    exitCodes: [],
  };
}

function createRuntimeDependencies() {
  const persistentOntologyQueryArtifactCache = {
    readVerifiedArtifact: jest.fn(),
  };
  const httpOntologyQueryArtifactReader = { read: jest.fn() };
  const ontologyQueryArtifactRepository = {
    readOntologyQueryCatalog: jest.fn(),
    readOntologyReleaseQueryIndex: jest.fn(),
  };
  const ontologyQuery = {
    searchOntologyEntities: jest.fn(),
    resolveOntologyEntity: jest.fn(),
  };
  const mcpServer = { serverKind: "test-mcp-server" };

  return {
    persistentOntologyQueryArtifactCache,
    httpOntologyQueryArtifactReader,
    ontologyQueryArtifactRepository,
    ontologyQuery,
    mcpServer,
    createPersistentOntologyQueryArtifactCacheImplementation: jest.fn(
      async () => persistentOntologyQueryArtifactCache,
    ),
    createHttpOntologyQueryArtifactReaderImplementation: jest.fn(
      () => httpOntologyQueryArtifactReader,
    ),
    createPersistentHttpOntologyQueryArtifactRepositoryImplementation: jest.fn(
      () => ontologyQueryArtifactRepository,
    ),
    createOntologyQueryModuleImplementation: jest.fn(() => ontologyQuery),
    createUniversalOntologyMcpServerImplementation: jest.fn(() => mcpServer),
  };
}

function createServeStdioHarness() {
  const stdioServerHandle = { close: jest.fn(async () => {}) };
  let capturedFactory;
  let capturedOptions;
  const serveStdioImplementation = jest.fn((factory, options) => {
    capturedFactory = factory;
    capturedOptions = options;
    return stdioServerHandle;
  });

  return {
    serveStdioImplementation,
    stdioServerHandle,
    get factory() {
      return capturedFactory;
    },
    get options() {
      return capturedOptions;
    },
  };
}

function createServeArguments(cacheDirectory = "/tmp/ontology-mcp-cache") {
  return ["--cache-directory", cacheDirectory];
}

async function startTestRunner(overrides = {}) {
  const processSeams = createProcessSeams();
  const runtimeDependencies = createRuntimeDependencies();
  const stdioHarness = createServeStdioHarness();
  const result = await runUniversalOntologyMcpStdioServer({
    commandLineArguments: createServeArguments(),
    environment: {},
    platform: "linux",
    readHomeDirectory: () => "/home/ontology-user",
    setProcessExitCode: (exitCode) => processSeams.exitCodes.push(exitCode),
    ...processSeams,
    ...runtimeDependencies,
    ...stdioHarness,
    ...overrides,
  });

  return { processSeams, result, runtimeDependencies, stdioHarness };
}

describe("Universal Ontology MCP stdio runner", () => {
  test.each([
    ["--help", "print_help", "Usage:"],
    [
      "--version",
      "print_version",
      `${UNIVERSAL_ONTOLOGY_MCP_SERVER_INFO.version}\n`,
    ],
  ])(
    "short-circuits %s before runtime composition",
    async (flag, operationMode, output) => {
      const processSeams = createProcessSeams();
      const runtimeDependencies = createRuntimeDependencies();
      const stdioHarness = createServeStdioHarness();

      const result = await runUniversalOntologyMcpStdioServer({
        commandLineArguments: [flag],
        environment: {
          UNIVERSAL_ONTOLOGY_MCP_ARTIFACT_CHANNEL: "invalid-ignored-value",
        },
        platform: "linux",
        readHomeDirectory: () => "/home/ontology-user",
        setProcessExitCode: (exitCode) => processSeams.exitCodes.push(exitCode),
        ...processSeams,
        ...runtimeDependencies,
        ...stdioHarness,
      });

      expect(result.operationMode).toBe(operationMode);
      expect(processSeams.standardOutput.writes.join("")).toContain(output);
      expect(processSeams.standardError.writes).toEqual([]);
      expect(stdioHarness.serveStdioImplementation).not.toHaveBeenCalled();
      expect(
        runtimeDependencies.createPersistentOntologyQueryArtifactCacheImplementation,
      ).not.toHaveBeenCalled();
      expect(processSeams.signalEmitter.eventNames()).toEqual([]);
    },
  );

  test("lazily composes one shared query runtime inside the official stdio factory", async () => {
    const { result, runtimeDependencies, stdioHarness } =
      await startTestRunner();

    expect(result.operationMode).toBe("serve_stdio");
    expect(stdioHarness.serveStdioImplementation).toHaveBeenCalledTimes(1);
    expect(stdioHarness.options).toMatchObject({
      legacy: "serve",
      onerror: expect.any(Function),
    });
    expect(
      runtimeDependencies.createPersistentOntologyQueryArtifactCacheImplementation,
    ).not.toHaveBeenCalled();

    await expect(stdioHarness.factory({ era: "modern" })).resolves.toBe(
      runtimeDependencies.mcpServer,
    );
    expect(
      runtimeDependencies.createPersistentOntologyQueryArtifactCacheImplementation,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        ontologyQueryArtifactCacheDirectoryPath: "/tmp/ontology-mcp-cache",
        maximumPersistentQueryArtifactCacheByteSize: 536_870_912,
        ontologyQueryArtifactBaseUrlSha256:
          expect.stringMatching(/^[0-9a-f]{64}$/u),
        writeOperationalEvent: expect.any(Function),
      }),
    );
    expect(
      runtimeDependencies.createHttpOntologyQueryArtifactReaderImplementation,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        ontologyQueryArtifactBaseUrl:
          "https://haddenindustries.com/ontology/query/v1/",
        allowInsecureLoopbackOntologyQueryArtifactOrigin: false,
      }),
    );
    expect(
      runtimeDependencies.createPersistentHttpOntologyQueryArtifactRepositoryImplementation,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        ontologyQueryArtifactChannelName: "stable",
        writeOperationalEvent: expect.any(Function),
      }),
    );
    expect(
      runtimeDependencies.createOntologyQueryModuleImplementation,
    ).toHaveBeenCalledWith({
      ontologyQueryArtifactRepository:
        runtimeDependencies.ontologyQueryArtifactRepository,
    });
    expect(
      runtimeDependencies.createUniversalOntologyMcpServerImplementation,
    ).toHaveBeenCalledWith({
      ontologyQuery: runtimeDependencies.ontologyQuery,
      reportUnhandledToolError: expect.any(Function),
      serverLifecycleSignal: result.serverLifecycleSignal,
    });

    await stdioHarness.factory({ era: "legacy" });
    expect(
      runtimeDependencies.createPersistentOntologyQueryArtifactCacheImplementation,
    ).toHaveBeenCalledTimes(1);
    expect(
      runtimeDependencies.createUniversalOntologyMcpServerImplementation,
    ).toHaveBeenCalledTimes(2);
  });

  test.each(["retry", "shutdown", "deadline"])(
    "a timed-out document opening keeps its worker slot during %s",
    async (action) => {
      const file = fileURLToPath(
        new URL(
          "../../universal-ontology-query/tests/fixtures/direct-ontology/definition-occurrences.ttl",
          import.meta.url,
        ),
      );
      const { result, stdioHarness, runtimeDependencies, processSeams } =
        await startTestRunner({
          commandLineArguments: [`--ontology-file=${file}`],
          platform: process.platform,
          setTimeoutImplementation: (...args) => setTimeout(...args),
        });
      const gate = Promise.withResolvers();
      const original = Worker.prototype.terminate;
      const stop = jest
        .spyOn(Worker.prototype, "terminate")
        .mockImplementationOnce(function delayTermination() {
          return gate.promise.then(() => original.call(this));
        });
      const posts = jest.spyOn(Worker.prototype, "postMessage");
      const timers = jest.spyOn(globalThis, "setTimeout");
      try {
        const first = stdioHarness.factory();
        const refused = expect(first).rejects.toMatchObject({
          errorCode: "QUERY_DEADLINE_EXCEEDED",
        });
        // Expire the admitted open before the real worker can answer, and hold
        // its actual termination separately from delivery of the diagnostic.
        const deadline = timers.mock.calls.find(([, delay]) => delay === 15000);
        expect(deadline).toBeDefined();
        deadline[0]();
        await refused;
        expect(stop).toHaveBeenCalledTimes(1);
        await expect(stdioHarness.factory()).rejects.toMatchObject({
          errorCode: "QUERY_DEADLINE_EXCEEDED",
        });
        expect(
          posts.mock.calls.filter(([message]) => message.method === "open"),
        ).toHaveLength(1);
        if (action !== "retry") {
          processSeams.standardInput.emit("end");
          const closing = result.close();
          await expect(
            Promise.race([
              closing,
              new Promise((resolve) => setImmediate(() => resolve("pending"))),
            ]),
          ).resolves.toBe("pending");
          const deadlineIndex = timers.mock.calls.findIndex(
            ([, delay]) => delay === 10000,
          );
          const timer = timers.mock.results[deadlineIndex].value;
          // The urgent worker was unreferenced. Shutdown must have its own
          // bounded event-loop reference even when stdin was the last handle.
          expect(timer.hasRef()).toBe(true);
          expect(processSeams.standardError.writes.join("")).not.toContain(
            "MCP_STDIO_SHUTDOWN_COMPLETE",
          );
          if (action === "deadline") {
            clearTimeout(timer);
            timers.mock.calls[deadlineIndex][0]();
            await expect(closing).resolves.toEqual({
              shutdownOutcome: "deadline_exceeded",
            });
            expect(processSeams.exitCodes).toEqual([1]);
          } else {
            gate.resolve();
            await expect(closing).resolves.toEqual({
              shutdownOutcome: "graceful",
            });
            expect(processSeams.exitCodes).toEqual([]);
          }
          return;
        }
        gate.resolve();
        await stop.mock.results[0].value;
        await expect(stdioHarness.factory()).resolves.toBe(
          runtimeDependencies.mcpServer,
        );
        expect(
          posts.mock.calls.filter(([message]) => message.method === "open"),
        ).toHaveLength(2);
      } finally {
        gate.resolve();
        await stop.mock.results[0]?.value;
        await result.close();
        jest.restoreAllMocks();
      }
    },
  );

  test("shares one failed opening, then reuses one successful retry", async () => {
    const { result, runtimeDependencies, stdioHarness } =
      await startTestRunner();
    const initialize =
      runtimeDependencies.createPersistentOntologyQueryArtifactCacheImplementation;
    const failure = new Error("temporary startup failure");
    initialize.mockRejectedValueOnce(failure);
    try {
      const attempts = await Promise.allSettled([
        stdioHarness.factory(),
        stdioHarness.factory(),
      ]);
      expect(attempts).toEqual(
        Array(2).fill({ status: "rejected", reason: failure }),
      );
      expect(initialize).toHaveBeenCalledTimes(1);
      expect(
        runtimeDependencies.createUniversalOntologyMcpServerImplementation,
      ).not.toHaveBeenCalled();
      await expect(stdioHarness.factory()).resolves.toBe(
        runtimeDependencies.mcpServer,
      );
      await expect(stdioHarness.factory()).resolves.toBe(
        runtimeDependencies.mcpServer,
      );
      expect(initialize).toHaveBeenCalledTimes(2);
      expect(
        runtimeDependencies.createOntologyQueryModuleImplementation,
      ).toHaveBeenCalledTimes(1);
    } finally {
      await result.close();
    }
  });

  test("the SDK accepts a second initialize on the same connection after startup fails", async () => {
    const [client, transport] = InMemoryTransport.createLinkedPair();
    const { result, runtimeDependencies, processSeams } = await startTestRunner(
      {
        serveStdioImplementation: (factory, options) =>
          serveStdio(factory, { ...options, transport }),
        createUniversalOntologyMcpServerImplementation:
          createUniversalOntologyMcpServer,
      },
    );
    runtimeDependencies.createPersistentOntologyQueryArtifactCacheImplementation.mockRejectedValueOnce(
      new Error("private startup failure"),
    );
    async function initialize(id) {
      const reply = Promise.withResolvers();
      client.onmessage = (message) => {
        if (message.id === id) reply.resolve(message);
      };
      await client.send({
        jsonrpc: "2.0",
        id,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "retry", version: "1" },
        },
      });
      return reply.promise;
    }
    try {
      await client.start();
      expect((await initialize(1)).error.code).toBe(-32603);
      expect((await initialize(2)).result?.serverInfo).toMatchObject(
        UNIVERSAL_ONTOLOGY_MCP_SERVER_INFO,
      );
      expect(processSeams.standardError.writes.join("")).not.toContain(
        "private startup failure",
      );
    } finally {
      await result.close();
      await client.close();
    }
  });

  test.each(["before", "during"])(
    "startup rejected %s shutdown is not a close failure",
    async (timing) => {
      const { result, runtimeDependencies, stdioHarness, processSeams } =
        await startTestRunner();
      const entered = Promise.withResolvers();
      const startup = Promise.withResolvers();
      runtimeDependencies.createOntologyQueryModuleImplementation.mockImplementationOnce(
        () => {
          entered.resolve();
          return startup.promise;
        },
      );
      const opening = expect(stdioHarness.factory()).rejects.toThrow(
        "opening failed",
      );
      await entered.promise;
      if (timing === "during") processSeams.standardInput.emit("end");
      startup.reject(new Error("opening failed"));
      await opening;
      await expect(result.close()).resolves.toEqual({
        shutdownOutcome: "graceful",
      });
      expect(stdioHarness.stdioServerHandle.close).toHaveBeenCalledTimes(1);
      expect(processSeams.exitCodes).toEqual([]);
      expect(processSeams.standardError.writes.join("")).toContain(
        "MCP_STDIO_SHUTDOWN_COMPLETE",
      );
      await expect(stdioHarness.factory()).rejects.toMatchObject({
        name: "AbortError",
      });
      expect(
        runtimeDependencies.createOntologyQueryModuleImplementation,
      ).toHaveBeenCalledTimes(1);
    },
  );

  test("a workspace acquired during shutdown is closed once and its close error counted", async () => {
    const { result, runtimeDependencies, stdioHarness, processSeams } =
      await startTestRunner();
    const entered = Promise.withResolvers();
    const startup = Promise.withResolvers();
    const close = jest.fn().mockRejectedValue(new Error("close failed"));
    runtimeDependencies.createOntologyQueryModuleImplementation.mockImplementationOnce(
      () => {
        entered.resolve();
        return startup.promise;
      },
    );
    const opening = expect(stdioHarness.factory()).rejects.toMatchObject({
      name: "AbortError",
    });
    await entered.promise;
    const closing = result.close();
    startup.resolve({ close });
    await opening;
    await expect(closing).resolves.toEqual({ shutdownOutcome: "failed" });
    expect(close).toHaveBeenCalledTimes(1);
    expect(processSeams.exitCodes).toEqual([1]);
    expect(processSeams.standardError.writes.join("")).toContain(
      "MCP_STDIO_SHUTDOWN_FAILED",
    );
    expect(
      runtimeDependencies.createUniversalOntologyMcpServerImplementation,
    ).not.toHaveBeenCalled();
  });

  test("a synchronous transport failure still closes the acquired workspace", async () => {
    const { result, runtimeDependencies, stdioHarness, processSeams } =
      await startTestRunner();
    const close = jest.fn();
    runtimeDependencies.ontologyQuery.close = close;
    await stdioHarness.factory();
    stdioHarness.stdioServerHandle.close.mockImplementationOnce(() => {
      throw new Error("transport close failed");
    });
    await expect(result.close()).resolves.toEqual({
      shutdownOutcome: "failed",
    });
    expect(close).toHaveBeenCalledTimes(1);
    expect(processSeams.exitCodes).toEqual([1]);
  });

  test("aborts lifecycle work and closes exactly once for EOF or repeated signals", async () => {
    const observedLifecycleStates = [];
    const lifecycleObservation = { signal: undefined };
    const startedRunner = await startTestRunner({
      serveStdioImplementation() {
        return {
          async close() {
            observedLifecycleStates.push(lifecycleObservation.signal.aborted);
          },
        };
      },
    });
    const runnerResult = startedRunner.result;
    lifecycleObservation.signal = runnerResult.serverLifecycleSignal;
    const { processSeams, result } = startedRunner;

    processSeams.standardInput.emit("end");
    processSeams.signalEmitter.emit("SIGINT");
    processSeams.signalEmitter.emit("SIGTERM");
    const firstClose = result.close();
    const secondClose = result.close();

    expect(firstClose).toBe(secondClose);
    await firstClose;
    expect(observedLifecycleStates).toEqual([true]);
    expect(processSeams.signalEmitter.eventNames()).toEqual([]);
    expect(processSeams.standardInput.listenerCount("end")).toBe(0);
  });

  test.each([
    ["win32", ["SIGINT"]],
    ["linux", ["SIGINT", "SIGTERM"]],
    ["darwin", ["SIGINT", "SIGTERM"]],
  ])(
    "registers only portable $platform termination signals",
    async (platform, expectedSignals) => {
      const { processSeams, result } = await startTestRunner({ platform });

      expect(processSeams.signalEmitter.eventNames().sort()).toEqual(
        expectedSignals.sort(),
      );
      await result.close();
    },
  );

  test("bounds graceful close, unreferences its deadline, and sets exit code 1", async () => {
    const timerHandle = { unref: jest.fn() };
    const { processSeams, result } = await startTestRunner({
      serveStdioImplementation: () => ({
        close: () => new Promise(() => {}),
      }),
      setTimeoutImplementation(callback, milliseconds) {
        expect(milliseconds).toBe(10_000);
        queueMicrotask(callback);
        return timerHandle;
      },
      clearTimeoutImplementation: jest.fn(),
    });

    await expect(result.close()).resolves.toMatchObject({
      shutdownOutcome: "deadline_exceeded",
    });
    expect(timerHandle.unref).toHaveBeenCalledTimes(1);
    expect(processSeams.exitCodes).toEqual([1]);
    expect(processSeams.standardError.writes.join("")).toContain(
      "SHUTDOWN_DEADLINE_EXCEEDED",
    );
  });

  test("reports a redacted startup failure and sets exit code 1", async () => {
    const privateMessage = "C:\\private\\stdio failed";
    const processSeams = createProcessSeams();

    await expect(
      runUniversalOntologyMcpStdioServer({
        commandLineArguments: createServeArguments(),
        environment: {},
        platform: "linux",
        readHomeDirectory: () => "/home/ontology-user",
        setProcessExitCode: (exitCode) => processSeams.exitCodes.push(exitCode),
        ...processSeams,
        serveStdioImplementation() {
          throw new Error(privateMessage);
        },
      }),
    ).rejects.toThrow(privateMessage);
    expect(processSeams.exitCodes).toEqual([1]);
    expect(processSeams.standardError.writes.join("")).toContain(
      "MCP_STDIO_STARTUP_FAILED",
    );
    expect(processSeams.standardError.writes.join("")).not.toContain(
      privateMessage,
    );
  });

  test("reports invalid configuration without composing MCP", async () => {
    const processSeams = createProcessSeams();
    const stdioHarness = createServeStdioHarness();

    const result = await runUniversalOntologyMcpStdioServer({
      commandLineArguments: ["--artifact-channel", "private-invalid"],
      environment: {},
      platform: "linux",
      readHomeDirectory: () => "/home/ontology-user",
      setProcessExitCode: (exitCode) => processSeams.exitCodes.push(exitCode),
      ...processSeams,
      ...stdioHarness,
    });

    expect(result.operationMode).toBe("configuration_error");
    expect(processSeams.exitCodes).toEqual([2]);
    expect(stdioHarness.serveStdioImplementation).not.toHaveBeenCalled();
    expect(processSeams.standardError.writes.join("")).toContain(
      "INVALID_MCP_STDIO_CONFIGURATION",
    );
    expect(processSeams.standardError.writes.join("")).not.toContain(
      "private-invalid",
    );
  });
});
