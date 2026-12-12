#!/usr/bin/env node

import process from "node:process";
import { runUniversalOntologyMcpStdioServer } from "../src/runUniversalOntologyMcpStdioServer.js";

try {
  // The installed executable uses the generic runner's standalone defaults.
  // Repository-only source discovery belongs to the separate npm launcher.
  await runUniversalOntologyMcpStdioServer();
} catch (error) {
  // The maintained runner owns the redacted startup event. Keep arbitrary
  // exceptions off both the protocol stream and executable diagnostics.
  process.exitCode = 1;
  void error;
}
