/** Project the repository npm selector and locked release tool versions. */
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { RELEASE_BUILD_TOOL_NAMES } from "./distribution/universalOntologyMcpReleaseLayout.js";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
const STABLE_VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u;

/** Read only an exact stable npm selector, including during cold CI bootstrap. */
export function repositoryNpmTarget(root = repositoryRoot) {
  const { packageManager } = JSON.parse(
    readFileSync(join(root, "package.json"), "utf8"),
  );
  const version =
    typeof packageManager === "string" && packageManager.startsWith("npm@")
      ? packageManager.slice(4)
      : "";
  if (!STABLE_VERSION.test(version) || version !== version.trim())
    throw new Error(
      "package.json.packageManager must select an exact stable npm version.",
    );
  return version;
}

/** Check or narrowly regenerate the release projection; preserve every other byte. */
export function syncNpmProjections({
  root = repositoryRoot,
  write = false,
} = {}) {
  const version = repositoryNpmTarget(root);
  const target = join(
    root,
    "scripts/distribution/universalOntologyMcpReleaseInputs.json",
  );
  const source = readFileSync(target, "utf8");
  const inputs = JSON.parse(source);
  const { packages } = JSON.parse(
    readFileSync(join(root, "package-lock.json"), "utf8"),
  );
  const lockedToolVersions = Object.fromEntries(
    RELEASE_BUILD_TOOL_NAMES.map((name) => {
      const rootTool = packages[`node_modules/${name}`];
      const tool =
        name === "esbuild"
          ? (packages[
              "packages/universal-ontology-mcp-server/node_modules/esbuild"
            ] ?? rootTool)
          : rootTool;
      if (
        typeof tool?.version !== "string" ||
        !STABLE_VERSION.test(tool.version)
      )
        throw new Error(
          `Missing exact release tool version for ${name} in npm lock.`,
        );
      return [name, tool.version];
    }),
  );
  let count = 0;
  const selectedNpm = source.replace(
    /^( {2}"selectedNpmVersion": ")[^"]+(",\r?)$/gmu,
    (_line, prefix, suffix) => {
      count++;
      return `${prefix}${version}${suffix}`;
    },
  );
  if (count !== 1)
    throw new Error("Expected exactly one release npm projection.");
  let buildToolCount = 0;
  const updated = selectedNpm.replace(
    /^( {2}"buildToolVersions": \{[ \t]*\r?\n)(?: {4}"[^\r\n]*\r?\n)*(^ {2}\},?[ \t]*\r?$)/gmu,
    (_match, prefix, suffix) => {
      buildToolCount++;
      const endOfLine = prefix.endsWith("\r\n") ? "\r\n" : "\n";
      const lines = Object.entries(lockedToolVersions).map(
        ([name, toolVersion]) =>
          `    ${JSON.stringify(name)}: "${toolVersion}"`,
      );
      return `${prefix}${lines.join(`,${endOfLine}`)}${endOfLine}${suffix}`;
    },
  );
  if (buildToolCount !== 1)
    throw new Error("Expected exactly one release build tool projection.");
  // Refuse to write if the text edit changed anything beyond the owned fields.
  if (
    !isDeepStrictEqual(JSON.parse(updated), {
      ...inputs,
      selectedNpmVersion: version,
      buildToolVersions: lockedToolVersions,
    })
  )
    throw new Error("Release npm projection would change unrelated fields.");
  if (source !== updated) {
    if (!write)
      throw new Error(
        "Stale release npm or build tool projection; run node scripts/repositoryNpmTarget.js --write.",
      );
    writeFileSync(target, updated);
  }
}

/** Use canonical paths so a directory junction can name the Node entry point. */
function isDirectInvocation() {
  const entryPoint = process.argv[1];
  if (!entryPoint) return false;
  try {
    return (
      realpathSync(entryPoint) === realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    // An inline Node program can have argv[1] without a script file.
    return false;
  }
}

if (isDirectInvocation()) {
  const arguments_ = process.argv.slice(2);
  if (arguments_.length === 1 && arguments_[0] === "--print") {
    console.log(`npm@${repositoryNpmTarget()}`);
  } else {
    if (arguments_.some((arg) => arg !== "--write" && arg !== "--check"))
      throw new Error("Use --check, --write or --print.");
    syncNpmProjections({ write: arguments_.includes("--write") });
  }
}
