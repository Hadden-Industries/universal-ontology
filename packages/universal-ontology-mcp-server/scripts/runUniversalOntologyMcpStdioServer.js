#!/usr/bin/env node

import process from "node:process";
import { fileURLToPath } from "node:url";

import { runUniversalOntologyMcpStdioServer } from "../src/runUniversalOntologyMcpStdioServer.js";

try {
  // This source launcher belongs to the repository npm command. The separately
  // distributed executable keeps the generic runner's standalone defaults.
  await runUniversalOntologyMcpStdioServer({
    fileSystemArtifactRootDirectoryPathDefault: fileURLToPath(
      new URL("../../../query-artifacts/v1/", import.meta.url),
    ),
  });
} catch (error) {
  // The source runner emits the fixed redacted startup event before rejecting.
  // This executable boundary owns only the final process status and must never
  // echo an arbitrary exception onto stderr or the protocol stdout stream.
  process.exitCode = 1;
  void error;
}
