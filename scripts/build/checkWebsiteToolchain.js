import { execFileSync } from "node:child_process";
import process from "node:process";

import { nodeTarget } from "../nodeTarget.js";
import { repositoryNpmTarget } from "../repositoryNpmTarget.js";

const expectedNode = `v${nodeTarget()}`;
if (process.version !== expectedNode) {
  throw new Error(
    `The ontology build requires Node ${expectedNode}; received ${process.version}.`,
  );
}

const [npm, ...configuration] = process.argv.slice(2);
const expectedNpm = repositoryNpmTarget();
const actualNpm = execFileSync(
  process.execPath,
  [npm, "--version", ...configuration],
  {
    encoding: "utf8",
    windowsHide: true,
  },
).trim();
if (actualNpm !== expectedNpm) {
  throw new Error(
    `The ontology build requires npm ${expectedNpm}; received ${actualNpm}.`,
  );
}
