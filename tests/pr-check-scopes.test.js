import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import {
  changedFilePaths,
  createCheckPlan,
  CORE_CHECK_CONSUMER_IDS,
  CI_CONTROL_INPUTS,
  PYTHON_ONLY_TEST_INPUTS,
} from "../scripts/selectPullRequestChecks.js";

const SCOPES = [
  "development",
  "product_tests",
  "mcp_artifacts",
  "website_build",
  "mcp_docs",
];

test("the stable ontology check selects files before installing its dependencies", () => {
  const workflow = parseYaml(
    readFileSync(
      new URL("../.github/workflows/ontology-validation.yml", import.meta.url),
      "utf8",
    ),
  );
  expect(Object.keys(workflow.on)).toEqual(["workflow_call"]);
  expect(workflow.permissions).toEqual({});
  for (const [jobId, scope] of [["qualify", "ontology_qualification"]]) {
    expect(workflow.jobs[jobId].needs).toBe("validate-ontologies");
    expect(workflow.jobs[jobId].if).toBe(
      `\${{ !cancelled() && needs.validate-ontologies.outputs.${scope} == 'true' }}`,
    );
    expect(workflow.jobs["validate-ontologies"].outputs[scope]).toBe(
      `\${{ steps.ontology_jobs.outputs.${scope} }}`,
    );
  }
  const policyJob = workflow.jobs["policy-qa"];
  const generalPolicy =
    "needs.validate-ontologies.outputs.ontology_policy_qa == 'true'";
  const entityContracts =
    "needs.validate-ontologies.outputs.ontology_entity_contracts == 'true'";
  expect(policyJob.needs).toBe("validate-ontologies");
  expect(policyJob.if).toBe(
    `\${{ !cancelled() && (${generalPolicy} || ${entityContracts}) }}`,
  );
  for (const name of [
    "Generated policy is current",
    "Policy, rendering, authority, change and publication-gate contracts",
  ]) {
    expect(policyJob.steps.find((step) => step.name === name).if).toBe(
      name === "Generated policy is current"
        ? generalPolicy
        : `(${generalPolicy}) && !fromJSON(inputs.plan).scopes.python_tests`,
    );
  }
  expect(
    policyJob.steps.find(
      (step) => step.name === "Entity change and publication gate contracts",
    ).if,
  ).toBe(
    `(${generalPolicy} || ${entityContracts}) && !fromJSON(inputs.plan).scopes.python_tests`,
  );
  for (const scope of ["ontology_policy_qa", "ontology_entity_contracts"]) {
    expect(workflow.jobs["validate-ontologies"].outputs[scope]).toBe(
      `\${{ steps.ontology_jobs.outputs.${scope} }}`,
    );
  }
  const selectionStep = workflow.jobs["validate-ontologies"].steps.find(
    ({ id }) => id === "ontology_jobs",
  );
  expect(selectionStep.if).toBeUndefined();
  expect(selectionStep["continue-on-error"]).toBeUndefined();
  expect(selectionStep.run).toBe(
    "node scripts/evaluatePullRequestChecks.js --scopes",
  );
  const job = workflow.jobs["validate-ontologies"];
  expect(job.name).toBe("OWL Differential Analysis");
  expect(job.env).toEqual({
    ONTOLOGY_DIFF_BASE: "${{ fromJSON(inputs.plan).comparisonBase }}",
    ONTOLOGY_DIFF_HEAD: "${{ github.sha }}",
  });
  const scopeIndex = job.steps.findIndex(({ id }) => id === "scope");
  const installationIndex = job.steps.findIndex(
    ({ name }) => name === "Install the hash-locked Python environment",
  );
  expect(scopeIndex).toBeGreaterThanOrEqual(0);
  expect(installationIndex).toBeGreaterThan(scopeIndex);
  expect(job.steps[scopeIndex].run).toContain('--plan >> "$GITHUB_OUTPUT"');
  expect(job.steps[scopeIndex].run).toContain("args=(--all-current)");
  expect(job.steps[installationIndex]).toMatchObject({
    if: "steps.scope.outputs.validation_required == 'true'",
    run: '.venv/bin/python -m pip install --require-hashes "--only-binary=:all:" -r requirements.lock.txt',
  });
  expect(
    job.steps.find(({ name }) => name === "Test ontology validation runner"),
  ).toMatchObject({
    if: "steps.scope.outputs.validator_changed == 'true' && !fromJSON(inputs.plan).scopes.python_tests && !fromJSON(inputs.plan).scopes.development",
    run: ".venv/bin/python -B -m unittest discover -s tests -p test_validate_ontologies.py -v",
  });
  // The SHACL editing policy is the only validator; the legacy per-file
  // invariant step no longer exists.
  expect(
    job.steps.find(({ name }) => name === "Validate selected ontology files"),
  ).toBeUndefined();
  const validation = job.steps.find(
    ({ name }) =>
      name === "Editing-policy draft diagnostics for the changed sources",
  );
  expect(validation.if).toBe(
    "steps.scope.outputs.validation_required == 'true'",
  );
  expect(validation.run).toContain(
    'scripts/validate_ontologies.py "${args[@]}" --purpose draft --github-actions',
  );
  for (const step of [job.steps[scopeIndex], validation]) {
    expect(step.run).toContain(
      'args=(--diff-base "$ONTOLOGY_DIFF_BASE" --diff-head "$ONTOLOGY_DIFF_HEAD")',
    );
    expect(step.run).toContain(
      'if [[ "${{ steps.ontology_jobs.outputs.ontology_validation_workflow }}" == "true" ]]; then\n  args+=(--validation-workflow-changed)\nfi',
    );
  }
  expect(job.steps.at(-1).if).toBe(
    "steps.ontology_jobs.outputs.ontology_validation == 'false' || steps.scope.outputs.validation_required == 'false'",
  );
});

test("CodeQL consumes the selected languages and keeps privileged uploads in analysis", () => {
  const workflow = parseYaml(
    readFileSync(
      new URL("../.github/workflows/codeql.yml", import.meta.url),
      "utf8",
    ),
  );
  expect(workflow.permissions).toEqual({});
  expect(workflow.jobs.scope.permissions).toEqual({ contents: "read" });
  expect(workflow.jobs.scope.if).toBe(
    "github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository",
  );
  expect(workflow.jobs.scope.steps[0].with).toMatchObject({
    "fetch-depth": 0,
    "persist-credentials": false,
  });
  expect(workflow.jobs.scope.steps.at(-1).run).toBe(
    "node scripts/selectPullRequestChecks.js --scope codeql_actions --scope codeql_python --scope codeql_javascript --codeql-matrix",
  );
  expect(workflow.jobs.scope.outputs.languages).toBe(
    "${{ steps.languages.outputs.codeql_languages }}",
  );
  expect(workflow.jobs.analyze.needs).toBe("scope");
  expect(workflow.jobs.analyze.if).toBe(
    "needs.scope.outputs.languages != '[]'",
  );
  expect(workflow.jobs.analyze.strategy.matrix.language).toBe(
    "${{ fromJSON(needs.scope.outputs.languages) }}",
  );
  expect(workflow.jobs.analyze.permissions).toEqual({
    contents: "read",
    "security-events": "write",
  });
  expect(workflow.jobs.analyze.steps.at(-1).with.category).toBe(
    "/language:${{ matrix.language }}",
  );
  expect(workflow.on).toHaveProperty("schedule");
  expect(workflow.on).toHaveProperty("workflow_dispatch");
});

describe("native Git PR check selection", () => {
  const ontologyScopes = ["ontology_policy_qa", "ontology_qualification"];
  let root;
  let environment;
  let base;
  let selectorPath;

  function write(relativePath, content = "changed input\n") {
    const path = join(root, relativePath);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }

  function git(args, input) {
    const result = spawnSync("git", args, {
      cwd: root,
      env: environment,
      encoding: "utf8",
      windowsHide: true,
      input,
    });
    if (result.error || result.status !== 0) {
      throw new Error(result.error?.message ?? result.stderr);
    }
    return result.stdout.trim();
  }

  function commit(paths) {
    git(["add", "--", ...paths]);
    git([
      "-c",
      "user.name=PR selection fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-m",
      "Record fixture inputs",
    ]);
    return git(["rev-parse", "HEAD"]);
  }

  function corePlan(overrides = {}, options) {
    const eventPath = join(root, "core-event.json");
    writeFileSync(
      eventPath,
      JSON.stringify({ pull_request: { base: { sha: base } }, before: base }),
    );
    return createCheckPlan(
      {
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_SHA: git(["rev-parse", "HEAD"]),
        GITHUB_EVENT_PATH: eventPath,
        ...overrides,
      },
      root,
      options,
    );
  }

  test("explicit full qualification selects every source scope on a main push", () => {
    write("docs/example.md");
    commit(["docs/example.md"]);
    const event = { GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main" };
    expect(corePlan(event).mode).toBe("changed");
    const full = corePlan(event, { forceFull: true });
    expect(full.mode).toBe("full");
    expect(full.comparisonBase).toBeNull();
    expect(full.requiredJobs).toEqual(CORE_CHECK_CONSUMER_IDS);
  });

  test.each([
    "tests/build/built-ontology-page.test.js",
    "tests/import-closure/atomic-ontology-writer.test.js",
    "packages/universal-ontology-projection-policy/tests/ontology-projection-properties.test.js",
    "tests/webmcp/displayed-ontology-entity-definition-tool.test.js",
    "packages/universal-ontology-mcp-server/tests/local-universal-ontology-mcp-server.integration.test.js",
    "tests/distribution/mcp-registry-server-metadata.test.js",
    "tests/braces-dependency.test.js",
  ])("isolated reviewed native test %s selects only Node", (path) => {
    write(path);
    commit([path]);
    expect(corePlan().requiredJobs).toEqual(["development", "node"]);
    expect(corePlan().scopes.product_tests).toBe(true);
  });
  test("new native UML tests retain the conservative route", () => {
    const path = "tests/uml/ontology-metadata-xmi.test.js";
    write(path);
    commit([path]);
    expect(corePlan().requiredJobs).toEqual(CORE_CHECK_CONSUMER_IDS);
  });
  test("mixed native test and source retains production work", () => {
    const paths = [
      "packages/universal-ontology-query/tests/ontology-query-module.test.js",
      "src/main.js",
    ];
    paths.forEach((path) => write(path));
    commit(paths);
    expect(corePlan().scopes.website_build).toBe(true);
  });
  test.each([
    "scripts/uml/exportOntologyUmlXmi.js",
    "docs/uml/mapping-register.v1.json",
  ])(
    "UML producer and contract input %s retain product and website checks",
    (path) => {
      write(path);
      commit([path]);
      expect(corePlan().scopes.product_tests).toBe(true);
      expect(corePlan().scopes.website_build).toBe(true);
    },
  );
  test.each(PYTHON_ONLY_TEST_INPUTS)(
    "isolated Python-only test %s retains lean setup",
    (path) => {
      write(path);
      commit([path]);
      const plan = corePlan();
      expect(plan.scopes.python_tests).toBe(true);
      expect(plan.scopes.python_setup_tests).toBe(false);
      expect(plan.scopes.python_style).toBe(true);
      expect(plan.requiredJobs).toContain("development");
      expect(plan.scopes.product_tests).toBe(false);
    },
  );

  test.each([
    "scripts/build/readOntologyOwnershipInventory.js",
    "scripts/build/ontologySourceLimits.js",
    "scripts/build/readRepositoryActiveCore.js",
    "policy/activation.ttl",
    "core/catalog-v001.xml",
    "extended/catalog-v001.xml",
    "reference-data/catalog-v001.xml",
    "iso-iec11179-3/catalog-v001.xml",
    "core/universal-core.owl",
    "extended/universal-extended.owl",
    "reference-data/reference-data.owl",
    "iso-31073/iso-31073.owl",
    "iso-iec11179-3/iso-iec11179-3.owl",
    "src/universal/core/2026-01-01",
    "src/iso/31073/2026-01-01",
    "src/iso-iec/11179/-3/2026-01-01",
    "src/external/local-target.owl",
  ])("Python consumer input %s selects both native families", (path) => {
    write(path);
    commit([path]);
    const plan = corePlan();
    expect(plan.scopes.python_tests).toBe(true);
    expect(plan.scopes.python_setup_tests).toBe(true);
    expect(plan.requiredJobs).toContain("development");
  });

  test("activation-only edits select actual Node document startup checks", () => {
    const path = "policy/activation.ttl";
    write(
      path,
      `${readFileSync(new URL(`../${path}`, import.meta.url), "utf8")}\n# activation review\n`,
    );
    commit([path]);
    const plan = corePlan();
    expect(plan.scopes.product_tests).toBe(true);
    expect(plan.requiredJobs).toContain("node");
    expect(plan.scopes.python_setup_tests).toBe(true);
  });

  test.each([
    ["src/external/time.rdf", true],
    ["src/external/time.rdf.url", false],
  ])(
    "actual external input %s selects only its Python consumers",
    (path, python) => {
      const content = readFileSync(
        new URL(`../${path}`, import.meta.url),
        "utf8",
      );
      expect(content.length).toBeGreaterThan(0);
      write(path, content);
      commit([path]);
      const plan = corePlan();
      expect(plan.scopes.python_tests).toBe(python);
      expect(plan.scopes.python_setup_tests).toBe(python);
      expect(plan.scopes.website_build).toBe(true);
    },
  );

  test.each(["delete", "rename", "mixed"])(
    "%s catalog input retains its Python consumers",
    (operation) => {
      const path = "core/catalog-v001.xml";
      write(path);
      base = commit([path]);
      if (operation === "delete") unlinkSync(join(root, path));
      else if (operation === "rename")
        renameSync(join(root, path), join(root, "core/renamed-catalog.xml"));
      else {
        write(path, "changed catalog\n");
        write("docs/example.md");
      }
      commit(["core", ...(operation === "mixed" ? ["docs"] : [])]);
      expect(corePlan().scopes.python_tests).toBe(true);
      expect(corePlan().scopes.python_setup_tests).toBe(true);
    },
  );

  test.each([
    "tests/test_set_up_mcp_servers.py",
    "tests/test_editing_policy_rendering.py",
    "tests/test_website_publication_cli.py",
    "scripts/check_website_publication.py",
    "tests/test_future_tool.py",
    "tests/test_import_catalogs.py/unknown.py",
    "scripts/runTestsInParallel.py",
    "requirements.lock.txt",
    "scripts/ontology_policy/publication.py",
    "scripts/validate_ontologies.py",
    "scripts/render_editing_policy.py",
  ])("Node-backed or shared Python input %s retains full setup", (path) => {
    write(path);
    commit([path]);
    expect(corePlan().scopes.python_setup_tests).toBe(true);
  });

  test.each(["docs/development.md", "scripts/check_website_publication.py"])(
    "mixed Python-only test and %s retains Node-backed assurance",
    (other) => {
      const paths = ["tests/test_import_catalogs.py", other];
      paths.forEach((path) => write(path));
      commit(paths);
      expect(corePlan().scopes.python_setup_tests).toBe(true);
    },
  );

  test.each(CI_CONTROL_INPUTS)(
    "isolated MCP control %s selects native controls",
    (path) => {
      write(path);
      commit([path]);
      const plan = corePlan();
      expect(plan.schemaVersion).toBe(5);
      expect(plan.requiredJobs).toEqual(["development", "node"]);
      expect(
        Object.entries(plan.scopes)
          .filter(([, value]) => value)
          .map(([name]) => name),
      ).toEqual(["ci_control"]);
      const packages = corePlan({ MCP_PACKAGE_CI_ENABLED: "true" });
      expect(packages.requiredJobs).toContain("distribution");
      expect(packages.scopes.mcp_artifacts).toBe(true);
      expect(packages.scopes.mcp_release_qualification).toBe(false);
      expect(packages.scopes.product_tests).toBe(true);
    },
  );

  test("measured three-file MCP control union selects only native controls", () => {
    const paths = [
      CI_CONTROL_INPUTS[0],
      CI_CONTROL_INPUTS[2],
      CI_CONTROL_INPUTS[4],
    ];
    paths.forEach((path) => write(path));
    commit(paths);
    expect(corePlan().requiredJobs).toEqual(["development", "node"]);
  });

  test.each([
    "src/main.js",
    "docs/development.md",
    "unclassified/control.xyz",
    "scripts/selectPullRequestChecks.js",
  ])("mixed MCP control with %s preserves broad fallback", (path) => {
    const paths = [CI_CONTROL_INPUTS[0], path];
    paths.forEach((input) => write(input));
    commit(paths);
    expect(corePlan().requiredJobs).toEqual(CORE_CHECK_CONSUMER_IDS);
  });

  test.each([
    "scripts/runPullRequestNodeChecks.js",
    "tests/pr-node-checks.test.js",
  ])("shared runner input %s selects broad assurance", (path) => {
    write(path);
    commit([path]);
    expect(corePlan().requiredJobs).toEqual(CORE_CHECK_CONSUMER_IDS);
  });

  test.each(["pull_request", "push", "schedule", "workflow_dispatch"])(
    "%s keeps application assurance with package CI disabled by default",
    (eventName) => {
      write("packages/universal-ontology-mcp-server/src/server.js");
      commit(["packages/universal-ontology-mcp-server/src/server.js"]);
      const plan = corePlan({
        GITHUB_EVENT_NAME: eventName,
        GITHUB_REF: "refs/heads/main",
      });
      expect(plan.packageMode).toBe("disabled");
      expect(plan.scopes.mcp_application).toBe(true);
      expect(plan.scopes.mcp_artifacts).toBe(false);
      expect(plan.scopes.mcp_release_qualification).toBe(false);
      expect(plan.requiredJobs).toContain("node");
      expect(plan.requiredJobs).toContain("distribution");
    },
  );

  test("a main documentation push uses affected checks", () => {
    write("docs/development.md");
    commit(["docs/development.md"]);
    const plan = corePlan({
      GITHUB_EVENT_NAME: "push",
      GITHUB_REF: "refs/heads/main",
    });
    expect(plan.mode).toBe("changed");
    expect(plan.comparisonBase).toBe(base);
    expect(plan.requiredJobs).toEqual(["development"]);
  });

  test("explicit package CI restores affected archives without enabling release", () => {
    write("scripts/distribution/new-runtime.js");
    commit(["scripts/distribution/new-runtime.js"]);
    const plan = corePlan({ MCP_PACKAGE_CI_ENABLED: "true" });
    expect(plan.packageMode).toBe("ci");
    expect(plan.scopes.mcp_artifacts).toBe(true);
    expect(plan.scopes.mcp_release_qualification).toBe(false);
  });

  test("manual packages require a main dispatch and complete source qualification", () => {
    const env = {
      GITHUB_EVENT_NAME: "workflow_dispatch",
      GITHUB_REF: "refs/heads/main",
      MCP_INCLUDE_PACKAGES: "true",
    };
    const plan = corePlan(env);
    expect(plan.packageMode).toBe("manual");
    expect(plan.mode).toBe("full");
    expect(Object.values(plan.scopes).every(Boolean)).toBe(true);
    expect(() =>
      corePlan({ ...env, GITHUB_REF: "refs/heads/feature" }),
    ).toThrow(/main/u);
    expect(() =>
      corePlan({ ...env, GITHUB_EVENT_NAME: "pull_request" }),
    ).toThrow(/manual/u);
  });

  test.each(["TRUE", "1", "yes"])(
    "malformed package CI option %s fails",
    (value) => {
      expect(() => corePlan({ MCP_PACKAGE_CI_ENABLED: value })).toThrow(
        /package/u,
      );
    },
  );

  test("core docs selection transports more than 300 paths including shell metacharacters", () => {
    const paths = Array.from(
      { length: 305 },
      (_, i) => `docs/example ${i} & 'quoted'.md`,
    );
    for (const path of paths) write(path);
    commit(paths);
    expect(corePlan().requiredJobs).toEqual(["development"]);
  });

  test.each([
    "unclassified/tool.xyz",
    ".github/workflows/new.yml",
    ".github/actions/example/action.yml",
  ])("core plan selects full conservative coverage for %s", (path) => {
    write(path);
    commit([path]);
    expect(corePlan().requiredJobs).toEqual(CORE_CHECK_CONSUMER_IDS);
  });

  test("new distribution tooling selects product and application assurance by default", () => {
    write("scripts/distribution/new-runtime.js");
    commit(["scripts/distribution/new-runtime.js"]);
    expect(corePlan().requiredJobs).toEqual([
      "development",
      "node",
      "distribution",
    ]);
    expect(corePlan().scopes.mcp_application).toBe(true);
    expect(corePlan().scopes.mcp_artifacts).toBe(false);
  });

  test("packaged README selects native qualification only with package CI enabled", () => {
    write("packages/universal-ontology-mcp-server/README.md");
    commit(["packages/universal-ontology-mcp-server/README.md"]);
    expect(corePlan().scopes.mcp_artifacts).toBe(false);
    expect(
      corePlan({ MCP_PACKAGE_CI_ENABLED: "true" }).scopes.mcp_artifacts,
    ).toBe(true);
  });

  test.each(["schedule", "workflow_dispatch"])(
    "%s selects full source qualification independently of changed paths",
    (eventName) => {
      const plan = corePlan({
        GITHUB_EVENT_NAME: eventName,
        GITHUB_REF: "refs/heads/main",
      });
      expect(plan.mode).toBe("full");
      expect(plan.comparisonBase).toBeNull();
      expect(plan.requiredJobs).toEqual(CORE_CHECK_CONSUMER_IDS);
      expect(plan.scopes.mcp_artifacts).toBe(false);
      expect(plan.scopes.mcp_release_qualification).toBe(false);
      expect(
        Object.entries(plan.scopes)
          .filter(
            ([name]) =>
              !["mcp_artifacts", "mcp_release_qualification"].includes(name),
          )
          .every(([, value]) => value),
      ).toBe(true);
    },
  );
  test("full events require checkout identity and package CI opt-in", () => {
    expect(
      Object.values(
        corePlan({
          GITHUB_EVENT_NAME: "workflow_dispatch",
          GITHUB_REF: "refs/heads/main",
          MCP_INCLUDE_PACKAGES: "true",
        }).scopes,
      ).every(Boolean),
    ).toBe(true);
    expect(() =>
      corePlan({ GITHUB_EVENT_NAME: "schedule", GITHUB_SHA: "a".repeat(40) }),
    ).toThrow(/checkout/u);
    expect(() => corePlan({ GITHUB_EVENT_NAME: "merge_group" })).toThrow(
      /Unsupported/u,
    );
    expect(() => corePlan({ GITHUB_SHA: "" })).toThrow();
  });

  test("unavailable comparison objects never become an empty plan", () => {
    base = "f".repeat(40);
    expect(() => corePlan()).toThrow();
  });

  test.each(["0".repeat(40), "f".repeat(40)])(
    "main push with unavailable base %s preserves all source checks and package default",
    (missing) => {
      base = missing;
      const plan = corePlan({
        GITHUB_EVENT_NAME: "push",
        GITHUB_REF: "refs/heads/main",
      });
      expect(plan.mode).toBe("full");
      expect(plan.comparisonBase).toBeNull();
      expect(plan.requiredJobs).toEqual(CORE_CHECK_CONSUMER_IDS);
      expect(plan.scopes.mcp_artifacts).toBe(false);
      expect(plan.scopes.mcp_application).toBe(true);
    },
  );

  function runSelection({
    eventName = "pull_request",
    head = git(["rev-parse", "HEAD"]),
    comparisonBase = base,
    scopes = SCOPES,
    env = {},
    codeqlMatrix = false,
  } = {}) {
    write(
      "event.json",
      JSON.stringify({
        pull_request: { base: { sha: comparisonBase } },
        before: comparisonBase,
      }),
    );
    return spawnSync(
      process.execPath,
      [
        selectorPath,
        ...scopes.flatMap((scope) => ["--scope", scope]),
        ...(codeqlMatrix ? ["--codeql-matrix"] : []),
      ],
      {
        cwd: root,
        env: {
          ...environment,
          GITHUB_EVENT_NAME: eventName,
          GITHUB_REF: "refs/heads/main",
          GITHUB_SHA: head,
          GITHUB_EVENT_PATH: join(root, "event.json"),
          GITHUB_OUTPUT: join(root, "github-output.txt"),
          GITHUB_STEP_SUMMARY: join(root, "github-summary.md"),
          ...env,
        },
        encoding: "utf8",
        windowsHide: true,
      },
    );
  }

  function expectSelection(requiredScopes, options) {
    const result = runSelection(options);
    expect({ status: result.status, error: result.stderr }).toEqual({
      status: 0,
      error: "",
    });
    const scopes = options?.scopes ?? SCOPES;
    expect(readFileSync(join(root, "github-output.txt"), "utf8")).toBe(
      scopes
        .map((scope) => `${scope}=${requiredScopes.includes(scope)}\n`)
        .join(""),
    );
    const summary = readFileSync(join(root, "github-summary.md"), "utf8");
    for (const scope of scopes) {
      expect(summary).toContain(
        `- ${scope}: ${requiredScopes.includes(scope) ? "selected" : "not selected by the current input and policy plan"}`,
      );
    }
  }

  function expectFailureWithoutOutputs(options) {
    write("github-output.txt", "prior-output=retained\n");
    const result = runSelection(options);
    expect(result.status).not.toBe(0);
    expect(result.stderr).not.toBe("");
    expect(result.stdout).not.toContain("PR check selection");
    expect(readFileSync(join(root, "github-output.txt"), "utf8")).toBe(
      "prior-output=retained\n",
    );
    expect(existsSync(join(root, "github-summary.md"))).toBe(false);
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ontology-pr-checks-"));
    symlinkSync(
      fileURLToPath(new URL("../node_modules", import.meta.url)),
      join(root, "node_modules"),
      "junction",
    );
    environment = {
      ...Object.fromEntries(
        Object.entries(process.env).filter(
          ([name]) => !/^(?:GIT|GITHUB)_/iu.test(name),
        ),
      ),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(root, "empty-global-config"),
    };
    write("empty-global-config", "");
    git(["init", "--initial-branch=main"]);
    write("package.json", '{"type":"module"}\n');
    // The actual approved CLI is copied to give its repository-root discovery
    // a real disposable checkout. Neither its decisions nor Git are mocked.
    write(
      "scripts/selectPullRequestChecks.js",
      readFileSync(
        new URL("../scripts/selectPullRequestChecks.js", import.meta.url),
        "utf8",
      ),
    );
    write(
      "scripts/pullRequestNodeFamilies.js",
      readFileSync(
        new URL("../scripts/pullRequestNodeFamilies.js", import.meta.url),
        "utf8",
      ),
    );
    selectorPath = join(root, "scripts/selectPullRequestChecks.js");
    write(
      "scripts/pullRequestCheckPlanValidator.js",
      readFileSync(
        new URL("../scripts/pullRequestCheckPlanValidator.js", import.meta.url),
        "utf8",
      ),
    );
    base = commit(["package.json", "scripts/selectPullRequestChecks.js"]);
  });

  afterEach(() => {
    const target = resolve(root);
    if (
      dirname(target) !== resolve(tmpdir()) ||
      !basename(target).startsWith("ontology-pr-checks-")
    ) {
      throw new Error("Refusing cleanup outside the owned PR check fixture.");
    }
    rmSync(target, { recursive: true, force: true });
  });

  test.each([
    "requirements.txt",
    "requirements-dev.txt",
    "requirements.lock.txt",
    "scripts/validate_ontologies.py",
    "tests/test_validate_ontologies.py",
  ])("Python setup input %s selects the development checks", (path) => {
    write(path);
    commit([path]);
    expectSelection(["development"], { scopes: ["development"] });
  });

  test("npm configuration selects the manifest-dependent checks", () => {
    write(".npmrc", "allow-git=root\n");
    commit([".npmrc"]);
    expectSelection(SCOPES);
  });

  test("a lock-only change selects the Agent Skills lock check alone", () => {
    write("skills-lock.json");
    commit(["skills-lock.json"]);
    expectSelection(["agent_skills_lock"], {
      scopes: ["development", "agent_skills_lock", "python_tests"],
    });
  });

  test.each([
    ["tools/repository-skills.pyz", ["development", "agent_skills_lock"]],
    ["repository-skills.json", ["development", "agent_skills_lock"]],
    ["scripts/_repository.py", ["development", "agent_skills_lock"]],
    [".python-version", ["development", "agent_skills_lock"]],
    ["requirements.txt", ["development"]],
    ["scripts/set_up_mcp_servers.py", ["development"]],
  ])("%s selects %j among the development checks", (path, selected) => {
    write(path);
    commit([path]);
    expectSelection(selected, {
      scopes: ["development", "agent_skills_lock"],
    });
  });

  test("the lock with a tooling change selects both development checks", () => {
    const paths = ["skills-lock.json", "tools/repository-skills.pyz"];
    paths.forEach((path) => write(path));
    commit(paths);
    expectSelection(["development", "agent_skills_lock"], {
      scopes: ["development", "agent_skills_lock"],
    });
  });

  test("a draft plan selects documentation alone", () => {
    const path = "docs/plans/2026-09-23-mcp-ontology-context.md";
    write(path);
    commit([path]);
    const result = runSelection({ scopes: [] });
    expect({ status: result.status, error: result.stderr }).toEqual({
      status: 0,
      error: "",
    });
    const selected = readFileSync(join(root, "github-output.txt"), "utf8")
      .trim()
      .split("\n")
      .filter((line) => line.endsWith("=true"));
    expect(selected).toEqual(["documentation=true"]);
  });

  test.each([
    ["README.md", ["documentation"]],
    ["docs/development.md", ["documentation"]],
    ["packages/universal-ontology-mcp-server/README.md", ["documentation"]],
    ["scripts/ontology_policy/validation.py", ["python_style"]],
    [".markdown-quality-execution.json", ["style_tooling"]],
    ["scripts/formatEditingPolicyMarkdown.mjs", ["style_tooling"]],
    ["tests/markdown-quality.test.js", ["style_tooling"]],
    ["ruff.toml", ["style_tooling"]],
    [".prettierignore", ["style_tooling"]],
    [".gitignore", ["style_tooling"]],
    [".prettierrc.json", ["style_tooling"]],
    [".markdown-quality.json", ["style_tooling"]],
    [".json-quality.json", ["style_tooling"]],
    ["eslint.config.js", ["style_tooling"]],
    ["scripts/runRepositoryJsonQuality.js", ["style_tooling"]],
    ["tests/json-quality.test.js", ["style_tooling"]],
    ["requirements.lock.txt", ["style_tooling"]],
    ["docs/reviews/external.md", ["documentation"]],
    ["docs/sdlc/baseline.md", ["documentation"]],
    ["docs/plans/sdlc-improvements/README.md", ["documentation"]],
    ["docs/policy/Editing-Policy.generated.md", ["documentation"]],
    ["docs/policy/migration-evidence.md", ["documentation"]],
    ["AGENTS.md", ["documentation"]],
    ["src/external/vendor.py", []],
    ["src/universal/example.ttl", []],
  ])("selects the applicable style consumer for %s", (path, selected) => {
    write(path);
    commit([path]);
    expectSelection(selected, {
      scopes: ["documentation", "python_style", "style_tooling"],
    });
  });

  test.each([
    ["scripts/runTestsInParallel.py", ["python_tests"]],
    ["scripts/example_ontology_tool.py", ["python_tests"]],
    ["scripts/ontology_policy/rendering.py", ["python_tests"]],
    ["tests/test_run_tests_in_parallel.py", ["python_tests"]],
    ["tests/fixtures/ontology-policy/example.ttl", ["python_tests"]],
    ["requirements.lock.txt", ["python_tests"]],
    [".python-version", ["python_tests"]],
    ["scripts/runRepositoryPython.js", ["python_tests"]],
    [".github/workflows/development-checks.yml", ["python_tests"]],
    [".markdown-quality.json", ["python_tests"]],
    ["scripts/formatEditingPolicyMarkdown.mjs", ["python_tests"]],
    ["docs/development.md", []],
    ["src/ontology.js", []],
    ["core/universal-core.owl", ["python_tests"]],
    ["docs/plans/sdlc-improvements/wp3/check_planning_package.py", []],
  ])("the full Python suite runs for %s: %j", (path, selected) => {
    write(path);
    commit([path]);
    expectSelection(selected, { scopes: ["python_tests"] });
  });

  test("a plan mixed with application changes retains product checks", () => {
    const paths = ["docs/plans/draft.md", "src/ontology.js"];
    paths.forEach((path) => write(path));
    commit(paths);
    expectSelection(["documentation", "product_tests", "website_build"], {
      scopes: [
        "documentation",
        "product_tests",
        "website_build",
        "python_style",
        "style_tooling",
      ],
    });
  });

  test.each(["pull_request", "push"])(
    "ontology preflight retains removed validator inputs on %s",
    (eventName) => {
      const path = "tests/test_validate_ontologies.py";
      write(path);
      base = commit([path]);
      unlinkSync(join(root, path));
      commit([path]);
      expectSelection(["ontology_validation"], {
        scopes: ["ontology_validation"],
        eventName,
      });
    },
  );

  test.each([
    ".java-version",
    "core/universal-core.owl",
    "src/universal/core/20260923",
    "dist/iso/31073/ed-1/example.ttl",
  ])("ontology preflight includes %s", (path) => {
    write(path);
    commit([path]);
    expectSelection(["ontology_validation"], {
      scopes: ["ontology_validation"],
    });
  });

  test("changed-file selection keeps literal rename destinations and excludes deletions", () => {
    write("docs/old.md");
    write("docs/deleted.md");
    base = commit(["docs/old.md", "docs/deleted.md"]);
    const destination =
      process.platform === "win32"
        ? "docs/quoted ' café.md"
        : "docs/quoted ' café\nline.md";
    renameSync(join(root, "docs/old.md"), join(root, destination));
    unlinkSync(join(root, "docs/deleted.md"));
    const head = commit(["docs/old.md", "docs/deleted.md", destination]);
    expect(changedFilePaths({ root, base, head })).toEqual([destination]);
  });

  test.each([
    ["README.md", []],
    ["scripts/setUpDevelopmentEnvironment.js", []],
    ["tests/set-up-development-environment.test.js", []],
    ["package.json", ["ontology_policy_qa"]],
    ["package-lock.json", ["ontology_policy_qa"]],
    [".node-version", ["ontology_policy_qa"]],
    ["core/universal-core.owl", ontologyScopes],
    ["policy/authorities/example.ttl", ontologyScopes],
    ["scripts/ontology_policy/validation.py", ontologyScopes],
    ["scripts/ontology_run_purpose.py", ontologyScopes],
    ["requirements.lock.txt", ontologyScopes],
    ["requirements.txt", ontologyScopes],
    [".python-version", ontologyScopes],
    ["tests/fixtures/ontology-policy/example.ttl", ontologyScopes],
    ["tests/test_ontology_entity_changes.py", ontologyScopes],
    ["scripts/render_editing_policy.py", ["ontology_policy_qa"]],
    [".markdown-quality.json", ["ontology_policy_qa"]],
    ["scripts/formatEditingPolicyMarkdown.mjs", ["ontology_policy_qa"]],
    ["docs/policy/Editing-Policy.generated.md", ["ontology_policy_qa"]],
    ["docs/editing-policy/source/reader-guidance.ttl", ["ontology_policy_qa"]],
    ["docs/editing-policy/source/diagram-views.json", ["ontology_policy_qa"]],
    ["docs/editing-policy/diagrams/policy-journey.mmd", ["ontology_policy_qa"]],
    ["docs/editing-policy/examples/manifest.json", ["ontology_policy_qa"]],
    ["docs/policy/Editing-Policy.manifest.json", ["ontology_policy_qa"]],
    [
      "docs/policy/assets/editing-policy/entity-anatomy-light.svg",
      ["ontology_policy_qa"],
    ],
    ["tests/test_publication_gate.py", ["ontology_policy_qa"]],
    ["tests/test_ontology_policy_engines.py", ontologyScopes],
    [".java-version", ["ontology_qualification"]],
    [".github/workflows/ontology-validation.yml", ontologyScopes],
  ])("selects ontology jobs for %s", (path, selected) => {
    write(
      path,
      path === "package.json"
        ? '{"type":"module","private":true}\n'
        : "changed input\n",
    );
    commit([path]);
    expectSelection(selected, { scopes: ontologyScopes });
  });

  test("invalid ontology comparisons fail closed", () => {
    expectFailureWithoutOutputs({
      scopes: ontologyScopes,
      comparisonBase: "f".repeat(40),
    });
  });

  const ontologyWorkflowPath = ".github/workflows/ontology-validation.yml";
  test.each([
    "name: changed\n",
    "jobs: [broken\n",
    "name: first\nname: second\n",
  ])(
    "changed orchestration selects all consumers without loading a YAML parser: %s",
    (contents) => {
      write(ontologyWorkflowPath, contents);
      commit([ontologyWorkflowPath]);
      expect(corePlan().requiredJobs).toEqual(CORE_CHECK_CONSUMER_IDS);
    },
  );
  const codeqlScopes = ["codeql_actions", "codeql_python", "codeql_javascript"];
  test.each([
    [ontologyWorkflowPath, ["codeql_actions"]],
    ["scripts/example.py", ["codeql_python"]],
    ["src/example.js", ["codeql_javascript"]],
    ["requirements.lock.txt", ["codeql_python"]],
    [".github/workflows/codeql.yml", codeqlScopes],
    [".github/codeql/queries/example.ql", codeqlScopes],
    ["README.md", []],
  ])("selects CodeQL language inputs for %s", (path, expected) => {
    write(path);
    commit([path]);
    expectSelection(expected, { scopes: codeqlScopes });
  });

  test.each(["workflow_dispatch", "schedule"])(
    "%s selects all CodeQL languages",
    (eventName) => {
      const result = runSelection({
        eventName,
        scopes: codeqlScopes,
        codeqlMatrix: true,
      });
      expect({ status: result.status, error: result.stderr }).toEqual({
        status: 0,
        error: "",
      });
      expect(readFileSync(join(root, "github-output.txt"), "utf8")).toContain(
        'codeql_languages=["actions","python","javascript-typescript"]\n',
      );
    },
  );

  test("CodeQL workflow-only changes produce an actions-only matrix", () => {
    write(ontologyWorkflowPath);
    commit([ontologyWorkflowPath]);
    const result = runSelection({ scopes: codeqlScopes, codeqlMatrix: true });
    expect({ status: result.status, error: result.stderr }).toEqual({
      status: 0,
      error: "",
    });
    expect(readFileSync(join(root, "github-output.txt"), "utf8")).toContain(
      'codeql_languages=["actions"]\n',
    );
  });

  test("CodeQL docs-only changes produce an empty matrix", () => {
    write("README.md");
    commit(["README.md"]);
    const result = runSelection({ scopes: codeqlScopes, codeqlMatrix: true });
    expect({ status: result.status, error: result.stderr }).toEqual({
      status: 0,
      error: "",
    });
    expect(readFileSync(join(root, "github-output.txt"), "utf8")).toContain(
      "codeql_languages=[]\n",
    );
  });

  test("manual ontology checks are comprehensive", () => {
    expectSelection(ontologyScopes, {
      scopes: ontologyScopes,
      eventName: "workflow_dispatch",
    });
  });

  test("removed policy inputs still select both jobs on a main push", () => {
    const path = "policy/removed.ttl";
    write(path);
    const comparisonBase = commit([path]);
    unlinkSync(join(root, path));
    commit([path]);
    expectSelection(ontologyScopes, {
      scopes: ontologyScopes,
      eventName: "push",
      comparisonBase,
    });
  });

  test.each([
    ["core/universal-core.owl", ["website_build"]],
    ["src/universal/core/20260907", ["website_build"]],
    ["src/iso/new-family/20261005", ["website_build"]],
    ["src/iso-iec/11179/-3/ed-4/20260912", ["website_build"]],
    ["src/external/skos.rdf", ["website_build"]],
    ["core/catalog-v001.xml", ["website_build"]],
    [
      "scripts/verifyFullOntologyBuild.js",
      ["product_tests", "python_tests", "website_build"],
    ],
    [
      "scripts/build/fullOntologyAssets.js",
      ["product_tests", "python_tests", "website_build"],
    ],
    ["scripts/ontology_policy/publication.py", ["website_build"]],
    ["scripts/check_website_publication.py", ["website_build"]],
    ["tests/test_website_publication_cli.py", ["website_build"]],
    ["scripts/build/staticSiteRecipe.mjs", ["website_build"]],
    ["docs/sdlc/baselines/issue-1/v1.json", []],
    ["docs/sdlc/verification.md", []],
    ["docs/sdlc/README.md", []],
    ["AGENTS.md", ["documentation"]],
    [".codex/config.toml", []],
    [".github/PULL_REQUEST_TEMPLATE.md", []],
    ["scripts/set_up_mcp_servers.py", ["development"]],
    ["tools/repository-skills.pyz", ["development"]],
    ["repository-skills.json", ["development"]],
    ["scripts/_repository.py", ["development"]],
    ["scripts/setUpDevelopmentEnvironment.js", ["development"]],
    [".githooks/pre-commit", ["development"]],
    ["skills-lock.json", []],
    ["tests/development-workflow.test.js", ["development"]],
    [".github/workflows/development-checks.yml", ["development"]],
    ["README.md", ["mcp_docs"]],
    ["docs/mcp/usage.md", ["mcp_docs"]],
    ["packages/universal-ontology-mcp-server/README.md", ["mcp_docs"]],
    [
      "packages/universal-ontology-mcp-server/src/example.js",
      ["product_tests", "mcp_artifacts"],
    ],
    ["scripts/distribution/example.js", ["product_tests", "mcp_artifacts"]],
    [
      "packages/universal-ontology-mcp-server/package.json",
      ["product_tests", "mcp_artifacts"],
    ],
    ["src/ontology.js", ["product_tests", "website_build"]],
    ["scripts/build/example.js", ["product_tests", "website_build"]],
    ...[
      "package.json",
      "src/createOntologyQueryModule.js",
      "tests/ontology-query-module.test.js",
      "tests/fixtures/persistent-cache-worker.js",
    ].map((path) => [
      `packages/universal-ontology-query/${path}`,
      ["product_tests", "mcp_artifacts", "website_build"],
    ]),
    ...[
      "package.json",
      "src/ontologyProjectionProperties.js",
      "tests/ontology-projection-properties.test.js",
      "data/field-property-history.v1.json",
      "data/field-property-history.v1.schema.json",
    ].map((path) => [
      `packages/universal-ontology-projection-policy/${path}`,
      ["product_tests", "mcp_artifacts", "website_build"],
    ]),
    ["tests/mcp/example.test.js", ["product_tests"]],
    ["package-lock.json", SCOPES],
    [".node-version", SCOPES],
    ["tests/pr-check-scopes.test.js", SCOPES],
    [
      ".github/workflows/verify-universal-ontology-mcp-distribution.yml",
      ["product_tests", "mcp_artifacts", "website_build"],
    ],
  ])("routes a change to %s by its approved consumers", (path, expected) => {
    write(path);
    commit([path]);
    expectSelection(expected);
  });

  test.each([
    "tests/fixtures/ontology-query/run-query-browser-build.js",
    "tests/fixtures/ontology-query/ontology-query-browser-entries.js",
  ])(
    "runs product checks when only query browser helper %s changes",
    (path) => {
      // Use the actual helper at its maintained location, so a stale fixture
      // path cannot silently stand in for the consuming browser test's input.
      const contents = readFileSync(
        new URL(`../${path}`, import.meta.url),
        "utf8",
      );
      expect(contents.length).toBeGreaterThan(0);
      write(path, contents);
      commit([path]);
      expectSelection(["product_tests"]);
    },
  );

  test("an ontology plus its accepted baseline selects its generated website consumer", () => {
    const paths = [
      "core/universal-core.owl",
      "docs/sdlc/baselines/issue-7/v1.json",
    ];
    paths.forEach((path) => write(path));
    commit(paths);
    expectSelection(["website_build"]);
  });

  test("mixed changes take the union of their applicable checks", () => {
    const paths = [
      "scripts/setUpDevelopmentEnvironment.js",
      "packages/universal-ontology-mcp-server/src/example.js",
      "README.md",
    ];
    paths.forEach((path) => write(path));
    commit(paths);
    expectSelection([
      "development",
      "product_tests",
      "mcp_artifacts",
      "mcp_docs",
    ]);
  });

  test.each([true, false])(
    "a rename into/out of the Git hooks remains applicable (into=%s)",
    (into) => {
      const [oldPath, newPath] = into
        ? ["notes/pre-push", ".githooks/pre-push"]
        : [".githooks/pre-push", "notes/pre-push"];
      write(oldPath);
      base = commit([oldPath]);
      mkdirSync(dirname(join(root, newPath)), { recursive: true });
      renameSync(join(root, oldPath), join(root, newPath));
      commit([oldPath, newPath]);
      expectSelection(["development"]);
    },
  );

  test("deleting a relevant path still selects its checks", () => {
    const path = ".githooks/pre-push";
    write(path);
    base = commit([path]);
    unlinkSync(join(root, path));
    commit([path]);
    expectSelection(["development"]);
  });

  test("unusual filenames are passed through native Git without line parsing", () => {
    const path =
      process.platform === "win32"
        ? "packages/universal-ontology-mcp-server/src/quoted ' and café.js"
        : "packages/universal-ontology-mcp-server/src/quoted ' and café\nline.js";
    write(path);
    commit([path]);
    expectSelection(["product_tests", "mcp_artifacts"]);
  });

  test("a relevant input after more than 3000 other files is still selected", () => {
    const paths = Array.from(
      { length: 3005 },
      (_, index) => `notes/${index}.md`,
    );
    paths.push(
      "packages/universal-ontology-mcp-server/src/last-relevant-input.js",
    );
    paths.forEach((path) => write(path));
    // Batches keep Windows command lines bounded; all paths enter one commit.
    for (let index = 0; index < paths.length; index += 200) {
      git(["add", "--", ...paths.slice(index, index + 200)]);
    }
    commit([paths.at(-1)]);
    expect(
      Number(git(["diff", "--numstat", base, "HEAD"]).split("\n").length),
    ).toBe(3006);
    expectSelection(["product_tests", "mcp_artifacts"]);
  });

  test.each([undefined, "", "HEAD^", "a".repeat(40), "0".repeat(40)])(
    "an unavailable or incomplete base produces no successful output (%s)",
    (comparisonBase) => {
      expectFailureWithoutOutputs({ comparisonBase: comparisonBase ?? null });
    },
  );

  test("a checkout different from the event head fails closed", () => {
    write("notes/changed.md");
    commit(["notes/changed.md"]);
    expectFailureWithoutOutputs({ head: base });
  });

  test.each(["pull_request_target", "issues"])(
    "an unsupported event produces no applicability output (%s)",
    (eventName) => expectFailureWithoutOutputs({ eventName }),
  );

  test("a feature-branch push cannot silently bypass the PR comparison", () => {
    expectFailureWithoutOutputs({
      eventName: "push",
      env: { GITHUB_REF: "refs/heads/feature" },
    });
  });

  test("a main push compares its before SHA", () => {
    write("docs/mcp/changed.md");
    commit(["docs/mcp/changed.md"]);
    expectSelection(["mcp_docs"], { eventName: "push" });
  });

  test("manual dispatch selects only the workflow's requested full set", () => {
    expectSelection(["development"], {
      eventName: "workflow_dispatch",
      scopes: ["development"],
    });
  });

  test("unknown scopes cannot publish a partial successful result", () => {
    expectFailureWithoutOutputs({ scopes: ["development", "unknown"] });
  });

  test("a native Git diff error cannot publish applicability", () => {
    write("notes/changed.md");
    const head = commit(["notes/changed.md"]);
    const tree = git(["rev-parse", `${head}^{tree}`]);
    const treeObject = join(
      root,
      ".git/objects",
      tree.slice(0, 2),
      tree.slice(2),
    );
    expect(existsSync(treeObject)).toBe(true);
    unlinkSync(treeObject);
    // The commits still resolve, but their actual tree comparison must fail.
    expect(git(["rev-parse", "--verify", `${head}^{commit}`])).toBe(head);
    expectFailureWithoutOutputs({ head });
  });
});
