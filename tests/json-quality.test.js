/** UO ownership and generated-output obligations over the installed engine.
 * Grammar, resource controls and built-in boundaries belong to JSON Quality.
 */
import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  mkdtempSync,
  symlinkSync,
  rmSync,
} from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  resolveJsonQualityPolicy,
  resolveJsonSourceContract,
} from "@hadden-industries/json-quality";
import { openRepositoryJsonSession } from "../scripts/runRepositoryJsonQuality.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const producer = "policy/authorities/iana-media-types.provenance.json";
const retained = "docs/import-closure/registry-artifact-verification.json";
async function checked(directory, options = {}) {
  const session = await openRepositoryJsonSession({
    root: directory,
    ...options,
  });
  const events = []; // Finite fixture metadata only; the repository adapter streams.
  try {
    for await (const event of session.check()) events.push(event);
    return events;
  } finally {
    await session.close();
  }
}

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "uo-json-consumer-"));
  const put = (path, bytes) => {
    mkdirSync(dirname(join(directory, path)), { recursive: true });
    writeFileSync(join(directory, path), bytes);
  };
  execFileSync("git", ["init", "--quiet", directory], { windowsHide: true });
  for (const path of [
    ".json-quality.json",
    "scripts/runRepositoryJsonQuality.js",
  ])
    put(path, readFileSync(join(root, path)));
  mkdirSync(join(directory, "node_modules/@hadden-industries"), {
    recursive: true,
  });
  symlinkSync(
    join(root, "node_modules/@hadden-industries/json-quality"),
    join(directory, "node_modules/@hadden-industries/json-quality"),
    "junction",
  );
  put(".gitignore", "node_modules/\nignored/\n");
  put(
    "package.json",
    '{\n  "name": "uo-json-fixture",\n  "type": "module"\n}\n',
  );
  put("authored.json", '{"value":1.00e+2}');
  put(producer, '{\n  "producer": true\n}\n');
  put(retained, '{\n  "retained": true\n}\n');
  return {
    directory,
    put,
    close: () =>
      rmSync(directory, { recursive: true, force: true, maxRetries: 10 }),
  };
}

function runCliScript(directory, script, operation, args = []) {
  const result = spawnSync(
    process.execPath,
    [script, operation, "--ndjson", ...args],
    {
      cwd: directory,
      windowsHide: true,
      encoding: "utf8",
      timeout: 30000,
      maxBuffer: 2 * 1024 * 1024,
    },
  );
  const events = result.stdout
    .split(/\r?\n/u)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  return { ...result, events, terminal: events.at(-1) };
}

const command = (directory, operation, args = []) =>
  runCliScript(
    directory,
    join(directory, "scripts/runRepositoryJsonQuality.js"),
    operation,
    args,
  );

const ootbCommand = (directory, operation, args = []) =>
  runCliScript(
    directory,
    join(directory, "node_modules/@hadden-industries/json-quality/src/cli.js"),
    operation,
    args,
  );

test("required generated products remain an additive obligation", async () => {
  const f = fixture();
  try {
    await expect(
      checked(f.directory, { requireGenerated: true }),
    ).rejects.toThrow(/required|output/iu);
    f.put("authored.json", '{\n  "value": 1\n}\n');
    f.put("dist/generated.jsonld", "{}\n");
    f.put("dist/query/v1/catalog.json", "{}\n");
    const events = await checked(f.directory, { requireGenerated: true });
    expect(events.at(-1).contractSatisfied).toBe(true);
    expect(
      events.some((event) => event.path === "dist/query/v1/catalog.json"),
    ).toBe(true);
  } finally {
    f.close();
  }
});

test("repository policy protects generated outputs, provenance and untracked tooling", () => {
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  expect(manifest.scripts["check:json"]).toBe("json-quality check --root .");
  expect(manifest.scripts["format:json"]).toContain("--write --all");
  expect(manifest.scripts["normalize:json"]).toContain("--write --all");
  expect(manifest.scripts["check:json:generated"]).toBe(
    "node scripts/runRepositoryJsonQuality.js check --require-generated",
  );

  const policy = resolveJsonQualityPolicy(
    JSON.parse(readFileSync(join(root, ".json-quality.json"), "utf8")),
  );
  for (const pattern of [
    ".git/**",
    "**/node_modules/**",
    ".venv/**",
    ".ruff_cache/**",
    "**/__pycache__/**",
    ".agent-tools/**",
    ".agents/skills/**",
    ".claude/skills/**",
    ".sdlc/**",
  ]) {
    expect(policy.exclude).toContain(pattern);
  }
  for (const path of [
    ".agents/mcp_config.json",
    ".claude/settings.local.json",
  ]) {
    expect(
      resolveJsonSourceContract(path, policy).excludeUntrackedSources,
    ).toBe(true);
  }
  for (const [path, formatContract] of [
    ["dist/ontology/example.jsonld", "producer-json-indent"],
    ["dist/query/v1/catalog.json", "producer-json-indent"],
    ["query-artifacts/v1/catalog.json", "producer-json-indent"],
    ["dist/release-work/jest-final-results.json", "producer-json-compact"],
    ["dist/release-work/npm-workspace.spdx.json", "producer-json-indent-body"],
  ]) {
    const contract = resolveJsonSourceContract(path, policy, { tracked: true });
    expect(contract.formatContract).toBe(formatContract);
    expect(contract.allowSourceRewrites).toBe(false);
  }
  expect(
    resolveJsonSourceContract(producer, policy, { tracked: true })
      .allowSourceRewrites,
  ).toBe(false);
  expect(
    resolveJsonSourceContract(retained, policy, { tracked: true })
      .allowSourceRewrites,
  ).toBe(false);
});

test("selected formatting and normalization modify authored sources and refuse protected bytes", () => {
  const f = fixture();
  try {
    f.put("authored.json", '{"value":"e\u0301"}');
    const protectedBytes = [producer, retained].map((path) =>
      readFileSync(join(f.directory, path)),
    );
    const result = ootbCommand(f.directory, "format", [
      "--write",
      "--",
      "authored.json",
    ]);
    expect(result.status).toBe(0);
    expect(result.terminal.type).toBe("write-terminal");
    expect(
      ootbCommand(f.directory, "normalize", ["--write", "--", "authored.json"])
        .status,
    ).toBe(0);
    expect(readFileSync(join(f.directory, "authored.json"), "utf8")).toBe(
      '{\n  "value": "é"\n}\n',
    );
    for (const [index, path] of [producer, retained].entries())
      expect(readFileSync(join(f.directory, path))).toEqual(
        protectedBytes[index],
      );
    expect(
      ootbCommand(f.directory, "normalize", ["--write", "--", producer]).status,
    ).toBe(2);
    expect(readFileSync(join(f.directory, producer))).toEqual(
      protectedBytes[0],
    );
  } finally {
    f.close();
  }
});

test("the adapter binds the repository root", () => {
  const f = fixture();
  try {
    expect(command(f.directory, "check", ["--root", root]).status).toBe(2);
  } finally {
    f.close();
  }
});

test("ignored local query catalogs keep native generated JSON checks and producer ownership", async () => {
  const f = fixture();
  try {
    f.put("authored.json", '{\n  "value": 1\n}\n');
    f.put(".gitignore", "node_modules/\nquery-artifacts/\n");
    const path = "query-artifacts/v1/catalog.json";
    f.put(path, '{\n  "localCatalog": true\n}\n');
    const events = await checked(f.directory);
    expect(events.some((event) => event.path === path)).toBe(true);
    expect(events.at(-1).contractSatisfied).toBe(true);
    const before = readFileSync(join(f.directory, path));
    expect(
      ootbCommand(f.directory, "normalize", ["--write", "--", path]).status,
    ).toBe(2);
    expect(readFileSync(join(f.directory, path))).toEqual(before);
    f.put(path, '{"broken":');
    const invalid = await checked(f.directory);
    expect(invalid.at(-1).contractSatisfied).toBe(false);
    expect(invalid.some((event) => event.path === path)).toBe(true);
  } finally {
    f.close();
  }
});

test("website and ignored local artifacts share the native aggregate admission bound", async () => {
  const f = fixture();
  try {
    const policy = JSON.parse(
      readFileSync(join(f.directory, ".json-quality.json"), "utf8"),
    );
    policy.capacityLimits.maxTotalSourceBytes = 3 * 1024 * 1024;
    f.put(".json-quality.json", `${JSON.stringify(policy, null, 2)}\n`);
    f.put(".gitignore", "node_modules/\n/query-artifacts/\n");
    f.put("authored.json", '{\n  "value": 1\n}\n');
    const artifact = `${JSON.stringify(
      { entries: Array.from({ length: 128 }, () => "x".repeat(16384)) },
      null,
      2,
    )}\n`;
    expect(Buffer.byteLength(artifact)).toBeGreaterThan(2 * 1024 * 1024);
    expect(Buffer.byteLength(artifact)).toBeLessThan(3 * 1024 * 1024);
    f.put("dist/query/v1/catalog.json", artifact);
    expect((await checked(f.directory)).at(-1).contractSatisfied).toBe(true);
    f.put("query-artifacts/v1/catalog.json", artifact);
    await expect(checked(f.directory)).rejects.toThrow(
      /capacity|source.*bytes|admission/iu,
    );
  } finally {
    f.close();
  }
});
