import {
  cpSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  rmSync,
  realpathSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { syncRunnerProjections } from "../scripts/repositoryRunner.js";
import { ubuntu } from "../scripts/repositoryRunnerPolicy.js";
import { installRepositoryNpm } from "../scripts/installRepositoryNpm.js";
import {
  repositoryNpmTarget,
  syncNpmProjections,
} from "../scripts/repositoryNpmTarget.js";
import {
  fetchNodeRelease,
  syncNodeProjections,
} from "../scripts/repositoryNodeProjections.js";

const WORKFLOW_URL = new URL(
  "../.github/workflows/development-checks.yml",
  import.meta.url,
);
const SELECTOR_COMMAND = "node scripts/evaluatePullRequestChecks.js --scopes";
const PYTHON_PROVISIONING_ACTION = "./.github/actions/setup-python";
const ONTOLOGY_RUNNER_COMMAND =
  "node scripts/runRepositoryPython.js -m unittest tests.test_validate_ontologies -v";
const PYTHON_SETUP_TOOL_COMMAND =
  'node scripts/runRepositoryPython.js -m unittest discover -s tests -p "test_set_up_*.py"';
const JAVASCRIPT_DEVELOPMENT_COMMAND =
  "npm test -- --runInBand tests/configure-git-hooks.test.js tests/set-up-development-environment.test.js tests/run-repository-python.test.js tests/development-workflow.test.js tests/pr-check-scopes.test.js";

test("checks Ubuntu drift and regenerates workflows and release targets together", () => {
  expect(() => syncRunnerProjections()).not.toThrow();
  const root = mkdtempSync(join(realpathSync(tmpdir()), "uo-runner-policy-"));
  try {
    const github = join(root, ".github");
    const releaseInputs =
      "scripts/distribution/universalOntologyMcpReleaseInputs.json";
    mkdirSync(github);
    cpSync(".github/workflows", join(github, "workflows"), { recursive: true });
    mkdirSync(join(root, dirname(releaseInputs)), { recursive: true });
    cpSync(releaseInputs, join(root, releaseInputs));
    writeFileSync(join(github, "runner-policy.json"), '{"ubuntu":"28.04"}\n');
    const workflow = join(github, "workflows", "codeql.yml");
    const source = readFileSync(workflow, "utf8");
    for (const label of ["ubuntu-slim", "ubuntu-latest-4-cores"]) {
      writeFileSync(
        workflow,
        source.replace(
          /^jobs:\r?\n/mu,
          `jobs:\n  unmanaged:\n    runs-on: ${label}\n`,
        ),
      );
      expect(() => syncRunnerProjections({ root })).toThrow(
        "Unmanaged Ubuntu selector",
      );
    }
    writeFileSync(workflow, source);
    expect(() => syncRunnerProjections({ root })).toThrow(
      "Stale Ubuntu projections",
    );
    expect(readFileSync(workflow, "utf8")).toBe(source);
    syncRunnerProjections({ root, write: true });
    expect(readFileSync(workflow, "utf8")).toBe(
      source.replaceAll(ubuntu.runner, "ubuntu-28.04"),
    );
    const { nodeRuntime } = JSON.parse(
      readFileSync(join(root, releaseInputs), "utf8"),
    );
    expect(nodeRuntime.targets.map(({ runnerLabel }) => runnerLabel)).toEqual([
      "ubuntu-28.04",
      "ubuntu-28.04-arm",
      "macos-15-intel",
      "macos-15",
      "windows-2025",
    ]);
    expect(() => syncRunnerProjections({ root })).not.toThrow();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function readWorkflow() {
  return parseYaml(readFileSync(WORKFLOW_URL, "utf8"));
}

test("shared Python setup keeps a pinned native provider and one repository version declaration", () => {
  const action = parseYaml(
    readFileSync(
      new URL("../.github/actions/setup-python/action.yml", import.meta.url),
      "utf8",
    ),
  );
  expect(action.runs.using).toBe("composite");
  expect(action.runs.steps).toHaveLength(1);
  const step = action.runs.steps[0];
  expect(step.uses).toMatch(/^actions\/setup-python@[0-9a-f]{40}$/u);
  expect(step.with).toEqual({
    "python-version-file": ".python-version",
  });
});

/** Native fixture files keep selector tests independent of the repository's current version. */
function removeNpmSelectorFixture(root, parent) {
  if (dirname(root) !== parent || !basename(root).startsWith("uo-ci-settings-"))
    throw new Error("Unexpected fixture cleanup target.");
  rmSync(root, { recursive: true, force: true });
}

function withNpmSelector(packageManager, action) {
  const parent = realpathSync(tmpdir());
  const root = mkdtempSync(join(parent, "uo-ci-settings-"));
  try {
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ packageManager }),
    );
    return action(root);
  } finally {
    removeNpmSelectorFixture(root, parent);
  }
}

test.each(["linux", "darwin", "win32"])(
  "%s installs and verifies the manifest-selected npm before continuing",
  (platform) => {
    withNpmSelector("npm@99.2.3", (root) => {
      const calls = [];
      installRepositoryNpm({
        root,
        platform,
        run: (...args) => {
          calls.push(args);
          return { status: 0, stdout: "99.2.3\n" };
        },
      });
      const executable = platform === "win32" ? "npm.cmd" : "npm";
      expect(calls).toEqual([
        [
          executable,
          ["install", "--global", "--no-audit", "--no-fund", "npm@99.2.3"],
          {
            cwd: root,
            windowsHide: true,
            shell: platform === "win32",
            stdio: "inherit",
          },
        ],
        [
          executable,
          ["--version"],
          {
            cwd: root,
            windowsHide: true,
            shell: platform === "win32",
            encoding: "utf8",
          },
        ],
      ]);
    });
  },
);

test.each([
  undefined,
  "pnpm@99.2.3",
  "npm@latest",
  "npm@99.2.3-beta.1",
  "npm@99.2.3 & echo injected",
  "npm@099.2.3",
  "npm@99.2.3\n",
  "undefined",
])("invalid npm selector %j cannot start installation", (selector) => {
  withNpmSelector(selector, (root) => {
    let invoked = false;
    expect(() =>
      installRepositoryNpm({
        root,
        run: () => {
          invoked = true;
        },
      }),
    ).toThrow("package.json.packageManager");
    expect(invoked).toBe(false);
  });
});

test.each([
  [{ status: 17 }, /bootstrap failed/u],
  [{ status: null, signal: "SIGTERM" }, /bootstrap failed/u],
  [{ status: 0, stdout: "99.2.4\n" }, /differs from package.json/u],
  [{ error: new Error("unavailable") }, /unavailable/u],
])(
  "npm bootstrap preserves failed or mismatched observations: %j",
  (result, message) => {
    withNpmSelector("npm@99.2.3", (root) => {
      expect(() => installRepositoryNpm({ root, run: () => result })).toThrow(
        message,
      );
    });
  },
);

test("the npm selector prints the manifest pin through a linked checkout", () => {
  const checkout = fileURLToPath(new URL("../", import.meta.url));
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "uo-npm-link-"));
  const linkedCheckout = join(directory, "checkout");
  try {
    symlinkSync(
      checkout,
      linkedCheckout,
      process.platform === "win32" ? "junction" : "dir",
    );
    try {
      const { packageManager } = JSON.parse(
        readFileSync(join(checkout, "package.json"), "utf8"),
      );
      expect(
        execFileSync(
          process.execPath,
          [join(linkedCheckout, "scripts/repositoryNpmTarget.js"), "--print"],
          { encoding: "utf8" },
        ),
      ).toBe(`${packageManager}\n`);
    } finally {
      unlinkSync(linkedCheckout);
    }
  } finally {
    rmdirSync(directory);
  }
});

test("importing the npm selector from an inline Node program does not invoke its CLI", () => {
  const selector = new URL(
    "../scripts/repositoryNpmTarget.js",
    import.meta.url,
  );
  expect(
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `import ${JSON.stringify(selector.href)}`,
        "--",
        "package.json/not-a-script.js",
      ],
      { encoding: "utf8" },
    ),
  ).toBe("");
});

test("release npm and build tool projections agree with the repository lock", () => {
  expect(() => syncNpmProjections()).not.toThrow();
});

test.each(["outdated versions", "missing tar"])(
  "release npm and build tool projections repair %s and preserve other fields",
  (drift) =>
    withNpmSelector("npm@99.2.3", (root) => {
      const directory = join(root, "scripts/distribution");
      mkdirSync(directory, { recursive: true });
      const file = join(directory, "universalOntologyMcpReleaseInputs.json");
      const expected = [
        "{",
        '  "selectedNpmVersion": "99.2.3",',
        '  "buildToolVersions": {',
        '    "esbuild": "4.0.0",',
        '    "tar": "5.0.0",',
        '    "yazl": "6.0.0",',
        '    "yauzl": "7.0.0",',
        '    "ajv": "8.0.0",',
        '    "ajv-formats": "9.0.0",',
        '    "yaml": "10.0.0"',
        drift === "outdated versions" ? "  },   " : "  },",
        '  "ociBaseImage": {',
        `    "reference": "node:26-bookworm-slim@sha256:${"a".repeat(64)}",`,
        `    "indexSha256": "${"a".repeat(64)}"`,
        "  }",
        "}",
        "",
      ].join("\r\n");
      const original =
        drift === "missing tar"
          ? expected.replace('    "tar": "5.0.0",\r\n', "")
          : expected
              .replace('"99.2.3"', '"1.2.3"')
              .replace('"4.0.0"', '"1.0.0"');
      writeFileSync(file, original);
      writeFileSync(
        join(root, "package-lock.json"),
        JSON.stringify({
          packages: {
            "node_modules/esbuild": { version: "3.0.0" },
            "packages/universal-ontology-mcp-server/node_modules/esbuild": {
              version: "4.0.0",
            },
            "node_modules/tar": { version: "5.0.0" },
            "node_modules/yazl": { version: "6.0.0" },
            "node_modules/yauzl": { version: "7.0.0" },
            "node_modules/ajv": { version: "8.0.0" },
            "node_modules/ajv-formats": { version: "9.0.0" },
            "node_modules/yaml": { version: "10.0.0" },
          },
        }),
      );
      expect(repositoryNpmTarget(root)).toBe("99.2.3");
      expect(() => syncNpmProjections({ root })).toThrow(
        "Stale release npm or build tool projection",
      );
      expect(readFileSync(file, "utf8")).toBe(original);
      syncNpmProjections({ root, write: true });
      expect(readFileSync(file, "utf8")).toBe(expected);
      expect(() => syncNpmProjections({ root })).not.toThrow();
    }),
);

const NODE_PROJECTION_RELEASE = {
  npmVersion: "88.0.0",
  archiveSha256: { "node-v99.1.2-win-x64.zip": "b".repeat(64) },
  imageDigest: "d".repeat(64),
};

/** One target is enough: each target's fields use the same projection. */
function writeNodeProjectionFixture(root) {
  const files = {
    ".node-version": "99.1.2\n",
    "scripts/distribution/universalOntologyMcpReleaseInputs.json": `{
  "nodeRuntime": {
    "version": "1.2.3",
    "bundledNpmVersion": "4.5.6",
    "sentinel": "unchanged",
    "targets": [
      {
        "runtimeArchiveUrl": "https://nodejs.org/dist/v1.2.3/node-v1.2.3-win-x64.zip",
        "runtimeArchiveSha256": "${"a".repeat(64)}",
        "upstreamRuntimeExecutablePath": "node-v1.2.3-win-x64/node.exe",
        "upstreamRuntimeLicensePath": "node-v1.2.3-win-x64/LICENSE"
      }
    ]
  },
  "ociBaseImage": {
    "reference": "node:1.2.3-bookworm-slim@sha256:${"c".repeat(64)}",
    "indexSha256": "${"c".repeat(64)}"
  }
}
`,
    "packages/universal-ontology-mcp-server/Dockerfile": `# Sentinel 1.2.3
FROM node:1.2.3-bookworm-slim@sha256:${"c".repeat(64)}
`,
    "docs/mcp/local-installation.md":
      "Sentinel 1.2.3.\n  The self-contained archives carry the pinned Node.js 1.2.3 runtime.\n",
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return files;
}

test("the Node projections report drift and change only their declared fields", () => {
  expect(() => syncNodeProjections()).not.toThrow();
  withNpmSelector("npm@77.0.0", (root) => {
    const files = writeNodeProjectionFixture(root);
    const read = (path) => readFileSync(join(root, path), "utf8");
    const inputs =
      "scripts/distribution/universalOntologyMcpReleaseInputs.json";
    const dockerfile = "packages/universal-ontology-mcp-server/Dockerfile";
    const guide = "docs/mcp/local-installation.md";

    expect(() => syncNodeProjections({ root })).toThrow(
      "Stale Node projection",
    );
    expect(() =>
      syncNodeProjections({
        root,
        release: { ...NODE_PROJECTION_RELEASE, archiveSha256: {} },
      }),
    ).toThrow("Node.js 99.1.2 has no node-v99.1.2-win-x64.zip.");
    expect(read(inputs)).toBe(files[inputs]);
    expect(read(dockerfile)).toBe(files[dockerfile]);

    syncNodeProjections({ root, release: NODE_PROJECTION_RELEASE });
    expect(read(inputs)).toBe(
      files[inputs]
        .replaceAll("1.2.3", "99.1.2")
        .replace("4.5.6", "88.0.0")
        .replace("a".repeat(64), "b".repeat(64))
        .replaceAll("c".repeat(64), "d".repeat(64)),
    );
    expect(read(dockerfile)).toBe(
      files[dockerfile]
        .replace("node:1.2.3", "node:99.1.2")
        .replace("c".repeat(64), "d".repeat(64)),
    );
    expect(read(guide)).toBe(
      files[guide].replace("Node.js 1.2.3", "Node.js 99.1.2"),
    );
    expect(() => syncNodeProjections({ root })).not.toThrow();
  });
});

test("Node release facts come from the selected upstream release", async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "uo-node-release-"));
  const requests = [];
  const responses = {
    "https://nodejs.org/dist/index.json": Response.json([
      { version: "v99.1.1", npm: "1.0.0" },
      { version: "v99.1.2", npm: "88.0.0" },
    ]),
    "https://nodejs.org/dist/v99.1.2/SHASUMS256.txt": new Response(
      `${"b".repeat(64)}  node-v99.1.2-win-x64.zip\n`,
    ),
    "https://auth.docker.io/token?service=registry.docker.io&scope=repository:library/node:pull":
      Response.json({ token: "fixture" }),
    "https://registry-1.docker.io/v2/library/node/manifests/99.1.2-bookworm-slim":
      new Response(null, {
        headers: { "docker-content-digest": `sha256:${"d".repeat(64)}` },
      }),
  };
  try {
    writeNodeProjectionFixture(root);
    await expect(
      fetchNodeRelease({
        root,
        fetchUrl: async (url, options) => {
          requests.push({ url, options });
          return responses[url] ?? new Response(null, { status: 404 });
        },
      }),
    ).resolves.toEqual(NODE_PROJECTION_RELEASE);
    expect(requests.at(-1).options).toMatchObject({
      method: "HEAD",
      headers: { Authorization: "Bearer fixture" },
    });
    expect(requests.at(-1).options.headers.Accept).toContain("image.index");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.each([
  [
    "development-checks.yml",
    [
      "python-style",
      "python-tests",
      "python-node-tests",
      "agent-skills-lock",
      "style-tooling",
      "checks",
    ],
  ],
  ["ontology-validation.yml", ["validate-ontologies", "policy-qa", "qualify"]],
])(
  "%s provisions repository-selected Python through the shared action",
  (fileName, jobNames) => {
    const workflow = parseYaml(
      readFileSync(
        new URL(`../.github/workflows/${fileName}`, import.meta.url),
        "utf8",
      ),
    );
    for (const jobName of jobNames) {
      const steps = workflow.jobs[jobName].steps;
      const provisioning = steps.filter(
        ({ uses }) => uses === PYTHON_PROVISIONING_ACTION,
      );
      expect(provisioning).toHaveLength(1);
      expect(provisioning[0].with).toBeUndefined();
      expect(
        steps.some(({ uses }) => uses?.startsWith("actions/setup-python@")),
      ).toBe(false);
      if (jobName === "validate-ontologies") {
        expect(provisioning[0].if).toBe(
          "steps.ontology_jobs.outputs.ontology_validation == 'true'",
        );
      }
    }
  },
);

test.each([
  [
    "development-checks.yml",
    {
      scope: 5,
      documentation: 10,
      "json-quality": 15,
      "python-style": 10,
      "python-tests": 30,
      "python-node-tests": 30,
      "agent-skills-lock": 5,
      "style-tooling": 30,
      checks: 30,
      complete: 5,
    },
  ],
  [
    "ontology-validation.yml",
    { "validate-ontologies": 20, "policy-qa": 30, qualify: 45, complete: 5 },
  ],
  [
    "verify-universal-ontology-mcp-distribution.yml",
    {
      scope: 5,
      validate: 30,
      archive: 30,
      container: 30,
      assemble: 20,
      complete: 5,
    },
  ],
  ["codeql.yml", { scope: 5, analyze: 20 }],
])(
  "%s bounds every job with its approved timeout",
  (fileName, expectedTimeouts) => {
    const workflow = parseYaml(
      readFileSync(
        new URL(`../.github/workflows/${fileName}`, import.meta.url),
        "utf8",
      ),
    );
    expect(
      Object.fromEntries(
        Object.entries(workflow.jobs).map(([name, job]) => [
          name,
          job["timeout-minutes"],
        ]),
      ),
    ).toEqual(expectedTimeouts);
  },
);

test.each([["codeql.yml", "codeql"]])(
  "%s cancels only PR runs and isolates every non-PR run attempt",
  (fileName, prefix) => {
    const workflow = parseYaml(
      readFileSync(
        new URL(`../.github/workflows/${fileName}`, import.meta.url),
        "utf8",
      ),
    );
    // A shared non-PR group replaces pending runs even when cancellation is false.
    // This exact approved Actions expression isolates runs and their reruns.
    expect(workflow.concurrency).toEqual({
      group: `${prefix}-\${{ github.event_name }}-\${{ github.event.pull_request.number || format('{0}-{1}', github.run_id, github.run_attempt) }}`,
      "cancel-in-progress": "${{ github.event_name == 'pull_request' }}",
    });
    for (const job of Object.values(workflow.jobs)) {
      expect(job.concurrency).toBeUndefined();
    }
  },
);

test("the ontology gate excludes Python provisioning when no ontology input changed", () => {
  const workflow = parseYaml(
    readFileSync(
      new URL("../.github/workflows/ontology-validation.yml", import.meta.url),
      "utf8",
    ),
  );
  const steps = workflow.jobs["validate-ontologies"].steps;
  for (const name of [
    "Provision Python Runtime",
    "Create isolated Python environment",
    "Select ontology validation before installing dependencies",
  ]) {
    expect(steps.find((step) => step.name === name).if).toBe(
      "steps.ontology_jobs.outputs.ontology_validation == 'true'",
    );
  }
});

test("development checks accept only a revision-bound reusable plan", () => {
  const workflow = readWorkflow();
  expect(workflow.name).toBe("Development checks");
  expect(Object.keys(workflow.on)).toEqual(["workflow_call"]);
  expect(workflow.on.workflow_call.inputs.plan).toEqual({
    required: true,
    type: "string",
  });
  expect(workflow.permissions).toEqual({});
  expect(Object.keys(workflow.jobs)).toEqual([
    "scope",
    "documentation",
    "json-quality",
    "python-style",
    "python-tests",
    "python-node-tests",
    "agent-skills-lock",
    "style-tooling",
    "checks",
    "complete",
  ]);
  for (const job of Object.values(workflow.jobs)) {
    for (const { uses } of job.steps) {
      if (uses) {
        // Immutable action references: an owner/repo@<40-hex-sha> pin.
        if (uses !== PYTHON_PROVISIONING_ACTION) {
          expect(uses).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/u);
        }
      }
    }
  }
});

test("unrelated PRs do not unconditionally launch the development matrix", () => {
  const workflow = readWorkflow();
  expect(workflow.jobs.scope.outputs).toEqual({
    development: "${{ steps.scope.outputs.development }}",
    documentation: "${{ steps.scope.outputs.documentation }}",
    python_style: "${{ steps.scope.outputs.python_style }}",
    python_tests: "${{ steps.scope.outputs.python_tests }}",
    python_setup_tests: "${{ steps.scope.outputs.python_setup_tests }}",
    agent_skills_lock: "${{ steps.scope.outputs.agent_skills_lock }}",
    style_tooling: "${{ steps.scope.outputs.style_tooling }}",
    json_quality_exclude: "${{ steps.scope.outputs.json_quality_exclude }}",
  });
  expect(workflow.jobs.scope.steps.at(-1).run).toBe(SELECTOR_COMMAND);
  expect(workflow.jobs.checks.needs).toBe("scope");
  expect(workflow.jobs.checks.if).toBe(
    "needs.scope.outputs.development == 'true'",
  );
});

test("JSON quality keeps both platforms as the fallback and applies the planned Ubuntu exclusion", () => {
  const workflow = readWorkflow();
  expect(workflow.on.workflow_call.inputs.website_checks_ubuntu_json).toEqual({
    type: "boolean",
    default: false,
  });
  expect(workflow.jobs.scope.steps.at(-1).env.PR_CHECK_WEBSITE_JSON).toBe(
    "${{ inputs.website_checks_ubuntu_json }}",
  );
  expect(workflow.jobs.scope.outputs.json_quality_exclude).toBe(
    "${{ steps.scope.outputs.json_quality_exclude }}",
  );
  const job = workflow.jobs["json-quality"];
  expect(job.if).toBeUndefined();
  expect(job.needs).toBe("scope");
  expect(job.strategy.matrix.os).toEqual([ubuntu.runner, "windows-2025"]);
  expect(job.strategy.matrix.exclude).toBe(
    "${{ fromJSON(needs.scope.outputs.json_quality_exclude) }}",
  );
  expect(job.permissions).toEqual({ contents: "read" });
  const runs = job.steps.map((step) => step.run).filter(Boolean);
  expect(
    runs.indexOf("node scripts/evaluatePullRequestChecks.js --verify"),
  ).toBeLessThan(runs.indexOf("npm ci --include=dev --ignore-scripts"));
  expect(runs.indexOf("npm run build:verify")).toBeGreaterThan(
    runs.indexOf("npm ci --include=dev --ignore-scripts"),
  );
  expect(runs.at(-1)).toBe("npm run check:json:generated");
  const manifest = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  );
  const command = manifest.scripts["check:json:generated"];
  expect(command).toMatch(
    /^node scripts\/runRepositoryJsonQuality\.js check /u,
  );
  const args = command.split(" ").slice(3);
  expect(args).toContain("--require-generated");
  expect(args).not.toContain("--max-check-time-ms");
  const policy = JSON.parse(
    readFileSync(new URL("../.json-quality.json", import.meta.url), "utf8"),
  );
  const budget = policy.runtimeControls.maxCheckTimeMs;
  expect(Number.isSafeInteger(budget)).toBe(true);
  expect(budget).toBeGreaterThan(0);
  expect(budget).toBeLessThan(job["timeout-minutes"] * 60_000);
  expect(manifest.scripts["check:qualification"].split(" && ").at(-1)).toBe(
    runs.at(-1),
  );
  expect(workflow.jobs.complete.needs).toContain("json-quality");
});

test.each(["pr-validation.yml", "repository-checks.yml"])(
  "%s checks generated JSON in the required website job before reporting its revision",
  (file) => {
    const workflow = parseYaml(
      readFileSync(
        new URL(`../.github/workflows/${file}`, import.meta.url),
        "utf8",
      ),
    );
    const { website, development, gate } = workflow.jobs;
    const websiteRequired =
      "contains(fromJSON(needs.select.outputs.plan).requiredJobs, 'website')";
    expect(website.if).toContain(websiteRequired);
    expect(development.with.website_checks_ubuntu_json).toBe(
      `\${{ ${websiteRequired} }}`,
    );
    expect(website.steps.slice(-3)).toEqual([
      { run: "npm run build:verify" },
      { run: "npm run check:json:generated" },
      {
        id: "complete",
        run: 'echo "verified-revision=$GITHUB_SHA" >> "$GITHUB_OUTPUT"',
      },
    ]);
    expect(gate.needs).toEqual(
      expect.arrayContaining(["website", "development"]),
    );
  },
);

test("Python-only work retains both platforms without installing Node dependencies", () => {
  const job = readWorkflow().jobs["python-tests"];
  expect(job.needs).toBe("scope");
  expect(job.if).toBe("needs.scope.outputs.python_tests == 'true'");
  expect(job.strategy.matrix.os).toEqual([ubuntu.runner, "windows-2025"]);
  const runs = job.steps.map(({ run }) => run).filter(Boolean);
  const npmBootstrap = "node scripts/installRepositoryNpm.js";
  expect(runs).toContain(npmBootstrap);
  expect(
    runs
      .filter((run) => run !== npmBootstrap)
      .some((run) => /npm (?:ci|install)|set-up:development/u.test(run)),
  ).toBe(false);
  const setup = job.steps.find(
    (step) => step.name === "Set up only the locked Python environment",
  );
  expect(setup.run).toContain(
    "--require-hashes --only-binary=:all: -r requirements.lock.txt",
  );
  expect(setup.run).toContain('"$python_executable" -m pip check');
  expect(setup.run).toContain(".venv/Scripts/python.exe");
  expect(setup.run).toContain(".venv/bin/python");
  expect(runs.at(-1)).toBe("npm run test:python -- --family python-only");
});

test("Node-backed Python work retains full setup and both platforms", () => {
  const workflow = readWorkflow();
  const job = workflow.jobs["python-node-tests"];
  expect(job.needs).toBe("scope");
  expect(job.if).toBe("needs.scope.outputs.python_setup_tests == 'true'");
  expect(job.strategy.matrix.os).toEqual([ubuntu.runner, "windows-2025"]);
  const runs = job.steps.map(({ run }) => run).filter(Boolean);
  expect(runs.indexOf("npm run set-up:development")).toBeGreaterThan(
    runs.indexOf("node scripts/evaluatePullRequestChecks.js --verify"),
  );
  expect(runs.indexOf("npm run set-up:development")).toBeLessThan(
    runs.indexOf("npm run test:python -- --family node-backed"),
  );
  expect(runs.at(-1)).toBe("npm run test:python -- --family node-backed");
  expect(workflow.jobs.complete.needs).toContain("python-node-tests");
});

test("a lock change validates the committed Agent Skills lock without the development setup", () => {
  const job = readWorkflow().jobs["agent-skills-lock"];
  expect(job.needs).toBe("scope");
  expect(job.if).toBe("needs.scope.outputs.agent_skills_lock == 'true'");
  expect(job["runs-on"]).toBe(ubuntu.runner);
  expect(job.strategy).toBeUndefined();
  const runs = job.steps.map(({ run }) => run).filter(Boolean);
  expect(runs).toEqual([
    "node scripts/evaluatePullRequestChecks.js --verify",
    "python -I -B tools/repository-skills.pyz check",
  ]);
  expect(
    job.steps.some(({ uses }) => uses === PYTHON_PROVISIONING_ACTION),
  ).toBe(true);
});

test("toolchain changes retain a Windows and Ubuntu owner for formatter regressions", () => {
  const job = readWorkflow().jobs["style-tooling"];
  expect(job.needs).toBe("scope");
  expect(job.if).toBe("needs.scope.outputs.style_tooling == 'true'");
  expect(job.strategy.matrix.os).toEqual([ubuntu.runner, "windows-2025"]);
  expect(
    job.steps.some(({ uses }) => uses === PYTHON_PROVISIONING_ACTION),
  ).toBe(true);
  expect(
    job.steps.some(({ uses }) => uses?.startsWith("actions/setup-node@")),
  ).toBe(true);
  const runs = job.steps.map(({ run }) => run).filter(Boolean);
  expect(runs.indexOf("npm run set-up:development")).toBeLessThan(
    runs.indexOf("npm run format:python:check && npm run lint:python"),
  );
  expect(runs).toContain(
    "npm test -- --runInBand --runTestsByPath tests/python-style-tools.test.js tests/markdown-quality.test.js tests/json-quality.test.js",
  );
});

test("every route checks the full Markdown corpus on Windows and Linux", () => {
  const job = readWorkflow().jobs.documentation;
  expect(job["runs-on"]).toBe("${{ matrix.os }}");
  expect(job.strategy).toEqual({
    "fail-fast": false,
    matrix: { os: [ubuntu.runner, "windows-2025"] },
  });
  expect(job.if).toBeUndefined();
  expect(job.steps.map((step) => step.run).filter(Boolean)).toEqual([
    "node scripts/evaluatePullRequestChecks.js --verify",
    "node scripts/installRepositoryNpm.js",
    "npm ci --include=dev --ignore-scripts",
    "npm run check:markdown",
  ]);
  expect(
    job.steps.some((step) => step.uses?.startsWith("actions/setup-python@")),
  ).toBe(false);
  expect(
    job.steps.some(({ uses }) => uses === PYTHON_PROVISIONING_ACTION),
  ).toBe(false);
});

test("Windows and Ubuntu checks exercise the complete development setup before the retained tests", () => {
  const job = readWorkflow().jobs.checks;
  expect(job.strategy).toEqual({
    "fail-fast": false,
    matrix: { os: [ubuntu.runner, "windows-2025"] },
  });
  expect(job["runs-on"]).toBe("${{ matrix.os }}");
  const runs = job.steps.map(({ run }) => run).filter(Boolean);
  const setupIndex = runs.indexOf("npm run set-up:development");
  expect(setupIndex).toBeGreaterThan(0);
  // Every retained command formerly owned by the SDLC control workflow keeps a
  // CI owner and runs after the real dependency installation.
  expect(runs.slice(setupIndex + 1)).toEqual([
    ONTOLOGY_RUNNER_COMMAND,
    PYTHON_SETUP_TOOL_COMMAND,
    JAVASCRIPT_DEVELOPMENT_COMMAND,
  ]);
  const before = job.steps.slice(
    0,
    job.steps.findIndex(({ run }) => run === "npm run set-up:development"),
  );
  for (const prefix of [
    "actions/checkout@",
    "actions/setup-node@",
    PYTHON_PROVISIONING_ACTION,
  ]) {
    expect(before.some(({ uses }) => uses?.startsWith(prefix))).toBe(true);
  }
  expect(
    before.some(({ run }) => run === "node scripts/installRepositoryNpm.js"),
  ).toBe(true);
  for (const run of runs) {
    // Dependency installation belongs to the setup command, not ad hoc steps.
    expect(run).not.toMatch(/npm ci|python -m venv|pip install/u);
    expect(run).not.toMatch(/sdlc/iu);
  }
});
