// Hold the real document worker at a deterministic method-entry barrier.
// The parent test intercepts only these fixture events, leaving production
// request/reply handling and the captured ontology workspace intact.
const { parentPort, workerData } = require("node:worker_threads");
const gate = new Int32Array(workerData.gate);
const subscribe = parentPort.on.bind(parentPort);
parentPort.on = (event, listener) =>
  subscribe(
    event,
    event === "message"
      ? (message) => {
          if (message.method !== "open" && Atomics.load(gate, 0) === 1) {
            parentPort.postMessage({
              fixtureEvent: "started",
              id: message.id,
              method: message.method,
            });
            Atomics.wait(gate, 0, 1);
          }
          listener(message);
        }
      : listener,
  );
require(workerData.documentWorkerPath);
