import { ubuntu } from "../scripts/repositoryRunnerPolicy.js";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import yazl from "yazl";
import {
  CI_CONTROL_SUITES,
  createNativeNodeCoverage,
  nodeCheckArguments,
  encodeNodeQualificationProof,
  decodeNodeQualificationProof,
} from "../scripts/runPullRequestNodeChecks.js";
import {
  CORE_CHECK_SCOPE_NAMES,
  requiredJobsForScopes,
} from "../scripts/selectPullRequestChecks.js";
import { suitesForNodeFamilies } from "../scripts/pullRequestNodeFamilies.js";
import {
  createPrQualificationRecord,
  prQualificationJobConclusions,
} from "../scripts/prQualification.js";
import {
  selectOriginalPrQualification,
  verifyOriginalPrQualification,
  assertQualificationReuseCompletion,
  MAIN_CI_WORKFLOW,
  FULL_QUALIFICATION_WORKFLOW,
} from "../scripts/prQualificationReuse.js";
import {
  readOriginalQualificationArchive,
  selectQualificationReuse,
} from "../scripts/prQualificationReuseCommand.js";
const hash = (c) => c.repeat(40),
  time = Date.parse("2026-10-06T20:00:00Z"),
  clone = (v) => JSON.parse(JSON.stringify(v));
let nativeRoot, report, familyReport;
beforeAll(() => {
  // Native Jest matches files against canonical long paths, not 8.3 spellings.
  nativeRoot = realpathSync.native(
    mkdtempSync(join(tmpdir(), "uo-original-proof-native-")),
  );
  for (const path of CI_CONTROL_SUITES) {
    const destination = join(nativeRoot, path);
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(
      destination,
      "test.each([1,2])('original fixture obligation',n=>expect(n).toBeGreaterThan(0));\n",
    );
  }
  const output = join(nativeRoot, "native.json");
  execFileSync(
    process.execPath,
    [
      fileURLToPath(
        new URL("../node_modules/jest/bin/jest.js", import.meta.url),
      ),
      "--config",
      JSON.stringify({
        rootDir: nativeRoot,
        testEnvironment: "node",
        transform: {},
        testMatch: ["**/*.test.js"],
      }),
      "--runInBand",
      "--json",
      `--outputFile=${output}`,
    ],
    { encoding: "utf8", windowsHide: true, timeout: 60000, maxBuffer: 1048576 },
  );
  report = JSON.parse(readFileSync(output, "utf8"));
  const paths = suitesForNodeFamilies(["frontend"]);
  for (const path of paths) {
    const destination = join(nativeRoot, path);
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(
      destination,
      "test('native frontend obligation',()=>expect(2+2).toBe(4));\n",
    );
  }
  execFileSync(
    process.execPath,
    [
      fileURLToPath(
        new URL("../node_modules/jest/bin/jest.js", import.meta.url),
      ),
      "--config",
      JSON.stringify({
        rootDir: nativeRoot,
        testEnvironment: "node",
        transform: {},
        testMatch: ["**/*.test.js"],
      }),
      "--runTestsByPath",
      ...paths.map((path) => join(nativeRoot, path)),
      "--runInBand",
      "--json",
      `--outputFile=${output}`,
    ],
    { encoding: "utf8", windowsHide: true, timeout: 60000, maxBuffer: 1048576 },
  );
  familyReport = JSON.parse(readFileSync(output, "utf8"));
});
afterAll(() => rmSync(nativeRoot, { recursive: true, force: true }));
function fixture(selected = ["ci_control"], families = null) {
  const repository = {
    id: 168553222,
    full_name: "Hadden-Industries/universal-ontology",
    default_branch: "main",
  };
  const snapshot = {
    commit: hash("c"),
    tree: hash("d"),
    parents: [hash("a"), hash("b")],
    workflow: hash("e"),
  };
  const environment = {
    os: "Linux",
    architecture: "X64",
    image: ubuntu.image,
    imageVersion: "20261001.1",
    node: `v${readFileSync(new URL("../.node-version", import.meta.url), "utf8").trim()}`,
    npm: "12.2.0",
    nodeOptions: "",
    timezone: "",
    language: "C.UTF-8",
    externalInputs: "NO_LIVE_EXTERNAL_SOURCE_OBLIGATIONS",
  };
  const scopes = Object.fromEntries(
    CORE_CHECK_SCOPE_NAMES.map((name) => [name, selected.includes(name)]),
  );
  const plan = {
    schemaVersion: 5,
    mode: "changed",
    packageMode: "disabled",
    revision: snapshot.commit,
    comparisonBase: snapshot.parents[0],
    scopes,
    requiredJobs: requiredJobsForScopes(scopes),
  };
  const pr = {
    number: 123,
    state: "closed",
    merged_at: "2026-10-06T19:59:00Z",
    base: { ref: "main", sha: hash("a"), repo: repository },
    head: { sha: hash("b"), repo: repository },
  };
  const needs = Object.fromEntries(
    [
      "select",
      "node",
      "development",
      "ontology",
      "website",
      "distribution",
    ].map((name) => [
      name,
      {
        result:
          name === "select" || plan.requiredJobs.includes(name)
            ? "success"
            : "skipped",
        outputs: plan.requiredJobs.includes(name)
          ? { "verified-revision": snapshot.commit }
          : {},
      },
    ]),
  );
  const run = {
    id: 100,
    run_attempt: 2,
    event: "pull_request",
    path: ".github/workflows/pr-validation.yml",
    head_sha: hash("b"),
    repository,
    head_repository: repository,
    status: "completed",
    conclusion: "success",
    created_at: "2026-10-06T19:50:00Z",
    run_started_at: "2026-10-06T19:55:00Z",
  };
  const expectedJobs = prQualificationJobConclusions(plan);
  const jobs = {
    total_count: Object.keys(expectedJobs).length,
    jobs: Object.keys(expectedJobs).map((name, index) => ({
      id: 1000 + index,
      name,
      labels:
        name === "node" || name.endsWith(` (${ubuntu.runner})`)
          ? [ubuntu.runner]
          : [],
      run_id: 100,
      run_attempt: name === "PR validation" ? 2 : 1,
      head_sha: hash("b"),
      status: "completed",
      conclusion: expectedJobs[name],
    })),
  };
  const original = {
    eventName: "pull_request",
    ref: "refs/pull/123/merge",
    sha: snapshot.commit,
    repository: repository.full_name,
    repositoryId: repository.id,
    runId: 100,
    runAttempt: 2,
    event: { number: 123, pull_request: pr },
    snapshot,
    plan,
    environment,
  };
  const nativeNode = createNativeNodeCoverage(
    families ? familyReport : report,
    families ? suitesForNodeFamilies(families) : [...CI_CONTROL_SUITES].sort(),
    {
      root: nativeRoot,
      revision: snapshot.commit,
      runId: 100,
      runAttempt: 1,
      environment: { ...environment },
      arguments: nodeCheckArguments(plan, { families }),
      families,
    },
  );
  const record = createPrQualificationRecord({
    context: original,
    needs,
    nativeNode,
    run,
    jobs,
    now: time - 30000,
  });
  const context = {
    ...original,
    eventName: "push",
    ref: "refs/heads/main",
    workflowRef: `Hadden-Industries/universal-ontology/${MAIN_CI_WORKFLOW}@refs/heads/main`,
    sha: hash("f"),
    runId: 200,
    runAttempt: 1,
    disabled: false,
    snapshot: { ...snapshot, commit: hash("f") },
    plan: { ...plan, revision: hash("f") },
    event: {
      ref: "refs/heads/main",
      before: hash("a"),
      after: hash("f"),
      deleted: false,
      created: false,
      forced: false,
      repository,
    },
  };
  const artifact = {
    id: 300,
    name: "uo-pr-qualification-100-2",
    size_in_bytes: 1000,
    digest: `sha256:${"1".repeat(64)}`,
    expired: false,
    expires_at: "2026-10-06T20:05:00Z",
    workflow_run: {
      id: 100,
      repository_id: repository.id,
      head_repository_id: repository.id,
      head_sha: hash("b"),
    },
  };
  const mainRun = {
    id: 200,
    run_attempt: 1,
    event: "push",
    path: MAIN_CI_WORKFLOW,
    head_sha: hash("f"),
    head_branch: "main",
    repository,
    head_repository: repository,
    status: "in_progress",
    conclusion: null,
  };
  const data = {
    context,
    record,
    pr,
    run,
    jobs,
    artifact,
    mainRun,
    clock: time,
    calls: [],
    sourceReads: 0,
    artifactReads: 0,
  };
  data.read = async (path) => {
    data.calls.push(path);
    if (path === "/actions/runs/200") return clone(data.mainRun);
    if (path === `/git/commits/${hash("f")}`)
      return {
        sha: hash("f"),
        tree: { sha: hash("d") },
        parents: [{ sha: hash("a") }, { sha: hash("b") }],
      };
    if (path.startsWith("/commits/")) return [clone(data.pr)];
    if (path.startsWith("/actions/workflows/"))
      return {
        total_count: data.newer ? 2 : 1,
        workflow_runs: [
          clone(data.run),
          ...(data.newer ? [clone(data.newer)] : []),
        ],
      };
    if (path === "/actions/runs/100/artifacts?per_page=100")
      return { total_count: 1, artifacts: [clone(data.artifact)] };
    if (path === "/actions/runs/100") {
      data.sourceReads++;
      return {
        ...clone(data.run),
        ...(data.rerun && data.sourceReads > 1 ? { run_attempt: 3 } : {}),
      };
    }
    if (path === "/actions/artifacts/300") {
      data.artifactReads++;
      return {
        ...clone(data.artifact),
        ...(data.changedDigest && data.artifactReads > 1
          ? { digest: `sha256:${"2".repeat(64)}` }
          : {}),
      };
    }
    if (path === `/git/commits/${hash("c")}`)
      return {
        sha: hash("c"),
        tree: { sha: data.foreignTree ? hash("0") : hash("d") },
        parents: [{ sha: hash("a") }, { sha: hash("b") }],
      };
    const trees = {
      [hash("d")]: [".github", "tree", hash("1")],
      [hash("1")]: ["workflows", "tree", hash("2")],
      [hash("2")]: ["pr-validation.yml", "blob", hash("e")],
    };
    if (path.startsWith("/git/trees/")) {
      const tree = path.split("/").at(-1),
        [name, type, sha] = trees[tree];
      return { sha: tree, truncated: false, tree: [{ path: name, type, sha }] };
    }
    if (path === "/actions/runs/100/jobs?filter=latest&per_page=100") {
      if (data.expireDuringJobs) data.clock = time + 600000;
      if (data.invalidFinalRow) data.newer = { ...data.run, id: undefined };
      if (data.newerDuringJobs)
        data.newer = {
          ...data.run,
          id: 101,
          status: "in_progress",
          conclusion: null,
        };
      return clone(data.jobs);
    }
    throw Error(`Unexpected fixture native API path: ${path}`);
  };
  return data;
}
async function admit(data) {
  const now = () => data.clock,
    selection = await selectOriginalPrQualification({
      context: data.context,
      read: data.read,
      now,
    });
  return verifyOriginalPrQualification({
    context: data.context,
    selection,
    record: data.record,
    read: data.read,
    now,
  });
}

const fullSourceScopes = CORE_CHECK_SCOPE_NAMES.filter(
  (name) => !["mcp_artifacts", "mcp_release_qualification"].includes(name),
);

function forFullQualification(data, eventName = "schedule") {
  const { context, mainRun, pr } = data;
  context.eventName = eventName;
  context.workflowRef = `${context.repository}/${FULL_QUALIFICATION_WORKFLOW}@${context.ref}`;
  context.event = {};
  const scopes = Object.fromEntries(
    CORE_CHECK_SCOPE_NAMES.map((name) => [
      name,
      fullSourceScopes.includes(name),
    ]),
  );
  context.plan = {
    ...context.plan,
    mode: "full",
    comparisonBase: null,
    scopes,
    requiredJobs: requiredJobsForScopes(scopes),
  };
  mainRun.event = eventName;
  mainRun.path = FULL_QUALIFICATION_WORKFLOW;
  pr.merge_commit_sha = context.sha;
  return data;
}

test.each(["schedule", "workflow_dispatch"])(
  "full qualification reuses the matching pinned Node proof on %s",
  async (eventName) => {
    const data = forFullQualification(
      fixture(fullSourceScopes.filter((scope) => scope !== "mcp_docs")),
      eventName,
    );
    const accepted = await admit(data);
    expect(accepted.record.plan.scopes.mcp_docs).toBe(false);
    expect(data.context.plan.scopes.mcp_docs).toBe(true);
    expect(accepted.record.nativeNode.arguments).toEqual(
      nodeCheckArguments(data.context.plan),
    );
    const needs = Object.fromEntries(
      ["select", ...data.context.plan.requiredJobs].map((name) => [
        name,
        {
          result: name === "node" ? "skipped" : "success",
          outputs: { "verified-revision": data.context.sha },
        },
      ]),
    );
    expect(
      assertQualificationReuseCompletion(data.context, accepted, needs),
    ).toBe(data.context.sha);
    needs.ontology.result = "skipped";
    expect(() =>
      assertQualificationReuseCompletion(data.context, accepted, needs),
    ).toThrow(/unexpected, failed or cancelled consumers/u);
  },
);

test.each([
  "narrow Node coverage",
  "different Node version",
  "matching Node version above the pin",
  "different runner image",
  "wrong merged PR revision",
  "wrong native workflow",
  "package qualification",
])("full qualification requires fresh work for %s", async (scenario) => {
  const data = forFullQualification(
    scenario === "narrow Node coverage" ? fixture() : fixture(fullSourceScopes),
  );
  if (
    scenario === "different Node version" ||
    scenario === "matching Node version above the pin"
  ) {
    const [major] = data.record.environment.node.slice(1).split(".");
    const node = `v${Number(major) + 1}.0.0`;
    data.record.environment.node = node;
    data.record.nativeNode.environment.node = node;
    if (scenario === "matching Node version above the pin")
      data.context.environment = { ...data.context.environment, node };
  }
  if (scenario === "different runner image")
    data.context.environment.imageVersion = "20261002.1";
  if (scenario === "wrong merged PR revision")
    data.pr.merge_commit_sha = hash("0");
  if (scenario === "wrong native workflow")
    data.mainRun.path = MAIN_CI_WORKFLOW;
  if (scenario === "package qualification") {
    data.context.plan.packageMode = "ci";
    data.context.plan.scopes.mcp_artifacts = true;
  }
  await expect(admit(data)).rejects.toThrow();
});

test.each([false, true])(
  "admits original direct assertions after equivalent integration with a newer PR Node version: %s",
  async (newerNode) => {
    const data = fixture();
    if (newerNode) {
      const [major] = data.record.environment.node
        .slice(1)
        .split(".")
        .map(Number);
      const node = `v${major + 1}.0.0`;
      data.record.environment = { ...data.record.environment, node };
      data.record.nativeNode.environment = {
        ...data.record.nativeNode.environment,
        node,
      };
      expect(data.context.environment.node).not.toBe(node);
    }
    const accepted = await admit(data);
    expect(accepted.proof).toBe("ORIGINAL_PR_REUSE");
    expect(accepted.record.proof).toBe("DIRECT_EXECUTION");
    expect(accepted.record.nativeNode.runAttempt).toBe(1);
    expect(accepted.record.environment.node).toBe(data.record.environment.node);
    expect(accepted.record.runAttempt).toBe(2);
    expect(data.calls).toHaveLength(16);
    const needs = Object.fromEntries(
      [
        "select",
        "node",
        "development",
        "ontology",
        "website",
        "distribution",
      ].map((name) => [
        name,
        {
          result: ["select", "development"].includes(name)
            ? "success"
            : "skipped",
          outputs:
            name === "development" ? { "verified-revision": hash("f") } : {},
        },
      ]),
    );
    expect(
      assertQualificationReuseCompletion(data.context, accepted, needs),
    ).toBe(hash("f"));
    needs.node.result = "cancelled";
    expect(() =>
      assertQualificationReuseCompletion(data.context, accepted, needs),
    ).toThrow();
  },
);

test("a broader source merge reuses only Node and requires all other selected consumers at the landed revision", async () => {
  const data = fixture(fullSourceScopes);
  expect(data.context.plan.requiredJobs).toEqual([
    "development",
    "ontology",
    "node",
    "website",
    "distribution",
  ]);
  const wire = encodeNodeQualificationProof(await admit(data), 400 * 1024);
  const accepted = decodeNodeQualificationProof(wire, 400 * 1024);
  const needs = Object.fromEntries(
    [
      "select",
      "development",
      "ontology",
      "node",
      "website",
      "distribution",
    ].map((name) => [
      name,
      {
        result: name === "node" ? "skipped" : "success",
        outputs:
          name === "select" || name === "node"
            ? {}
            : { "verified-revision": hash("f") },
      },
    ]),
  );
  expect(
    assertQualificationReuseCompletion(data.context, accepted, needs),
  ).toBe(hash("f"));
  // A failed-job retry inherits the successful selector's original outputs.
  // Keep both the selector and native assertion producing attempts unchanged.
  const originalProof = clone(accepted);
  const retryContext = {
    ...data.context,
    runAttempt: data.context.runAttempt + 1,
  };
  expect(
    assertQualificationReuseCompletion(retryContext, accepted, needs),
  ).toBe(hash("f"));
  expect(accepted).toEqual(originalProof);
  for (const consumer of [
    "development",
    "ontology",
    "website",
    "distribution",
  ]) {
    for (const result of ["failure", "cancelled", "skipped"]) {
      const broken = clone(needs);
      broken[consumer].result = result;
      expect(() =>
        assertQualificationReuseCompletion(data.context, accepted, broken),
      ).toThrow(/consumers/);
    }
    for (const revision of [undefined, hash("c")]) {
      const broken = clone(needs);
      broken[consumer].outputs["verified-revision"] = revision;
      expect(() =>
        assertQualificationReuseCompletion(data.context, accepted, broken),
      ).toThrow(/consumers/);
    }
  }
  data.jobs.jobs.find(
    (job) =>
      job.name === "ontology / Latest-active qualification (windows-2025)",
  ).conclusion = "failure";
  await expect(admit(data)).rejects.toThrow(/inventory/);
});

test("reviewed test-family proof retains exactly its native discovered family and original attempts", async () => {
  const data = fixture(["product_tests"], ["frontend"]);
  const accepted = await admit(data);
  expect(accepted.record.nativeNode.discoveredSuites).toEqual([
    "tests/webmcp/displayed-ontology-entity-definition-tool.test.js",
    "tests/webmcp/displayed-ontology-release-context.test.js",
    "tests/webmcp/ontology-entity-definition-resolver.test.js",
    "tests/webmcp/ontology-entity-definition-result-schemas.test.js",
  ]);
  expect(accepted.record.nativeNode.assertionCount).toBe(4);
  data.record.nativeNode.suites.pop();
  data.record.nativeNode.discoveredSuites.pop();
  data.record.nativeNode.suiteCount--;
  data.record.nativeNode.assertionCount--;
  await expect(admit(data)).rejects.toThrow(/selected suite inventory/);
});
test.each([
  "manual",
  "schedule",
  "publication-caller",
  "full-qualification-caller",
  "disabled",
  "direct",
  "squash",
  "multi-push",
  "fork",
  "failed-latest",
  "pending-latest",
  "record-reused",
  "record-tree",
  "record-environment",
  "record-below-node-minimum",
  "native-tree",
  "producing-attempt",
  "job-failure",
  "wrong-provider-runner",
  "extra-job",
  "artifact-expired",
  "artifact-identity",
  "rerun-during-readback",
  "digest-during-readback",
  "expiry-during-readback",
  "new-run-during-readback",
  "missing-run-id",
  "negative-run-id",
  "duplicate-run-id",
  "invalid-final-run-id",
])("fresh path required for %s", async (scenario) => {
  const data = fixture();
  if (["manual", "schedule"].includes(scenario))
    data.context.eventName =
      scenario === "manual" ? "workflow_dispatch" : "schedule";
  if (scenario === "publication-caller")
    data.context.workflowRef =
      "Hadden-Industries/universal-ontology/.github/workflows/manual-mcp-packages.yml@refs/heads/main";
  if (scenario === "full-qualification-caller")
    data.context.workflowRef =
      "Hadden-Industries/universal-ontology/.github/workflows/full-qualification.yml@refs/heads/main";
  if (scenario === "disabled") data.context.disabled = true;
  if (["direct", "squash"].includes(scenario))
    data.context.snapshot.parents = [hash("a")];
  if (scenario === "multi-push") data.context.event.before = hash("0");
  if (scenario === "fork")
    data.pr.head.repo = { id: 1, full_name: "foreign/repo" };
  if (["failed-latest", "pending-latest"].includes(scenario))
    data.newer = {
      ...data.run,
      id: 101,
      status: scenario === "pending-latest" ? "in_progress" : "completed",
      conclusion: "failure",
    };
  if (scenario === "record-reused") data.record.proof = "REUSED";
  if (scenario === "record-tree") data.record.snapshot.tree = hash("0");
  if (scenario === "record-environment")
    data.context.environment = {
      ...data.context.environment,
      imageVersion: "20261002.1",
    };
  if (scenario === "record-below-node-minimum") {
    const [major] = data.record.environment.node
      .slice(1)
      .split(".")
      .map(Number);
    const node = `v${major - 1}.0.0`;
    data.record.environment = { ...data.record.environment, node };
    data.record.nativeNode.environment = {
      ...data.record.nativeNode.environment,
      node,
    };
  }
  if (scenario === "native-tree") data.foreignTree = true;
  if (scenario === "producing-attempt")
    data.jobs.jobs.find((j) => j.name === "node").run_attempt = 2;
  if (scenario === "job-failure")
    data.jobs.jobs.find((j) => j.name === "node").conclusion = "failure";
  if (scenario === "wrong-provider-runner")
    data.jobs.jobs.find((job) => job.name === "node").labels = ["ubuntu-24.04"];
  if (scenario === "extra-job") {
    data.jobs.jobs.push({ ...data.jobs.jobs[0], id: 999, name: "foreign" });
    data.jobs.total_count++;
  }
  if (scenario === "artifact-expired") data.artifact.expired = true;
  if (scenario === "artifact-identity")
    data.artifact.workflow_run.repository_id = 1;
  if (scenario === "rerun-during-readback") data.rerun = true;
  if (scenario === "digest-during-readback") data.changedDigest = true;
  if (scenario === "expiry-during-readback") data.expireDuringJobs = true;
  if (scenario === "new-run-during-readback") data.newerDuringJobs = true;
  if (scenario === "missing-run-id")
    data.newer = { ...data.run, id: undefined };
  if (scenario === "negative-run-id") data.newer = { ...data.run, id: -1 };
  if (scenario === "duplicate-run-id") data.newer = { ...data.run };
  if (scenario === "invalid-final-run-id") data.invalidFinalRow = true;
  await expect(admit(data)).rejects.toThrow();
});
test.each([
  "missing-consumer",
  "extra-consumer",
  "failed-selector",
  "executed-node",
  "failed-markdown",
  "skipped-markdown",
  "cancelled-markdown",
  "stale-markdown",
  "foreign-main",
  "foreign-main-revision",
  "extra-main-field",
  "future-producer-attempt",
  "zero-producer-attempt",
  "negative-producer-attempt",
  "fractional-producer-attempt",
  "string-producer-attempt",
  "missing-producer-attempt",
  "null-producer-attempt",
  "foreign-artifact",
  "reissued-proof",
  "changed-checkout",
  "disabled-gate",
])("completion rejects %s", async (scenario) => {
  const data = fixture(),
    accepted = await admit(data);
  const needs = Object.fromEntries(
    [
      "select",
      "node",
      "development",
      "ontology",
      "website",
      "distribution",
    ].map((name) => [
      name,
      {
        result: ["select", "development"].includes(name)
          ? "success"
          : "skipped",
        outputs:
          name === "development" ? { "verified-revision": hash("f") } : {},
      },
    ]),
  );
  if (scenario === "missing-consumer") delete needs.website;
  if (scenario === "extra-consumer") needs.extra = { result: "skipped" };
  if (scenario === "failed-selector") needs.select.result = "failure";
  if (scenario === "executed-node") needs.node.result = "success";
  if (scenario === "failed-markdown") needs.development.result = "failure";
  if (scenario === "skipped-markdown") needs.development.result = "skipped";
  if (scenario === "cancelled-markdown") needs.development.result = "cancelled";
  if (scenario === "stale-markdown")
    needs.development.outputs["verified-revision"] = hash("0");
  if (scenario === "foreign-main") accepted.main.runId++;
  if (scenario === "foreign-main-revision") accepted.main.revision = hash("c");
  if (scenario === "extra-main-field") accepted.main.extra = true;
  const invalidProducerAttempts = {
    "future-producer-attempt": data.context.runAttempt + 1,
    "zero-producer-attempt": 0,
    "negative-producer-attempt": -1,
    "fractional-producer-attempt": 1.5,
    "string-producer-attempt": "1",
    "missing-producer-attempt": undefined,
    "null-producer-attempt": null,
  };
  if (Object.hasOwn(invalidProducerAttempts, scenario))
    accepted.main.runAttempt = invalidProducerAttempts[scenario];
  if (scenario === "foreign-artifact") accepted.artifact.extra = true;
  if (scenario === "reissued-proof")
    accepted.record.proof = "ORIGINAL_PR_REUSE";
  if (scenario === "changed-checkout") data.context.snapshot.tree = hash("0");
  if (scenario === "disabled-gate") data.context.disabled = true;
  expect(() =>
    assertQualificationReuseCompletion(data.context, accepted, needs),
  ).toThrow();
});

test.each([
  "valid-fresh",
  "failed-fresh",
  "skipped-selected",
  "missing-decision",
])("native CLI gate preserves fresh selected completion: %s", (scenario) => {
  const revision = execFileSync("git", ["rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  const data = fixture(),
    plan = { ...data.context.plan, revision };
  const needs = Object.fromEntries(
    [
      "select",
      "node",
      "development",
      "ontology",
      "website",
      "distribution",
    ].map((name) => [
      name,
      {
        result: ["select", "node", "development"].includes(name)
          ? "success"
          : "skipped",
        outputs: ["node", "development"].includes(name)
          ? { "verified-revision": revision }
          : { reuse: "false" },
      },
    ]),
  );
  if (scenario === "failed-fresh") needs.node.result = "failure";
  if (scenario === "skipped-selected") needs.node.result = "skipped";
  if (scenario === "missing-decision") delete needs.select.outputs.reuse;
  const directory = mkdtempSync(join(tmpdir(), "uo-main-gate-cli-"));
  try {
    const output = join(directory, "output");
    writeFileSync(output, "");
    const result = spawnSync(
      process.execPath,
      [
        fileURLToPath(
          new URL("../scripts/prQualificationReuseCommand.js", import.meta.url),
        ),
        "gate",
      ],
      {
        encoding: "utf8",
        windowsHide: true,
        timeout: 10000,
        maxBuffer: 65536,
        env: {
          ...process.env,
          GITHUB_SHA: revision,
          GITHUB_OUTPUT: output,
          GITHUB_STEP_SUMMARY: "",
          PR_CHECK_PLAN: JSON.stringify(plan),
          PR_CHECK_RESULTS: JSON.stringify(needs),
        },
      },
    );
    expect(result.status).toBe(scenario === "valid-fresh" ? 0 : 1);
    expect(readFileSync(output, "utf8")).toBe(
      scenario === "valid-fresh" ? `verified-revision=${revision}\n` : "",
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("unsupported selector callers emit fresh without any API or archive operation", async () => {
  let calls = 0;
  expect(
    await selectQualificationReuse({
      env: { GITHUB_EVENT_NAME: "schedule" },
      fetchImpl: async () => {
        calls++;
      },
      download: () => {
        calls++;
      },
    }),
  ).toBeNull();
  expect(calls).toBe(0);
});
async function archive(entries) {
  const zip = new yazl.ZipFile(),
    chunks = [];
  const done = new Promise((resolve, reject) => {
    zip.outputStream.on("data", (b) => chunks.push(b));
    zip.outputStream.on("end", resolve);
    zip.outputStream.on("error", reject);
  });
  for (const [name, bytes, mode = 0o100644] of entries)
    zip.addBuffer(bytes, name, { mode });
  zip.end();
  await done;
  return Buffer.concat(chunks);
}
const archiveCases = [
  ["regular", null],
  ["symlink", /Original ZIP member is foreign, linked, encrypted or outside/],
  ["extra", /unsupported or non-singleton inventory/],
  ["duplicate", /unsupported or non-singleton inventory/],
  ["expanded", /Original ZIP member is foreign, linked, encrypted or outside/],
  ["digest", /ZIP bytes disagree with the authenticated artifact/],
  ["invalid-json", SyntaxError],
];

// Exercise the command protocol independently of the host's installed tools.
// The Linux integration below checks the same archives with real Info-ZIP.
function infoZipFixture(entries, bytes, args) {
  if (args[0] === "-v") {
    expect(args).toEqual(["-v"]);
    return { status: 0, stdout: "UnZip 6.00 of 20 April 2009, by Info-ZIP.\n" };
  }
  if (args[0] === "-Z") {
    expect(args).toEqual(["-Z", "-l", expect.any(String)]);
    expect(readFileSync(args[2])).toEqual(bytes);
    const total = entries.reduce((sum, [, data]) => sum + data.length, 0);
    const listing = [
      `Archive:  ${args[2]}`,
      `Zip file size: ${bytes.length} bytes, number of entries: ${entries.length}`,
      ...entries.map(([name, data, mode]) => {
        const permissions = mode === 0o120777 ? "lrwxrwxrwx" : "-rw-r--r--";
        return `${permissions}  2.0 unx ${data.length} b- ${data.length} stor 01-Jan-26 00:00 ${name}`;
      }),
      `${entries.length} ${entries.length === 1 ? "file" : "files"}, ${total} bytes uncompressed, ${total} bytes compressed: 0.0%`,
    ];
    return { status: 0, stdout: `${listing.join("\n")}\n` };
  }
  expect(args).toEqual(["-p", expect.any(String), "qualification.json"]);
  expect(readFileSync(args[1])).toEqual(bytes);
  return { status: 0, stdout: entries[0][1] };
}

async function checkZipTransport(scenario, rejection, native) {
  const directory = mkdtempSync(join(tmpdir(), "uo-original-zip-"));
  try {
    const entries = [
      [
        "qualification.json",
        Buffer.from(
          scenario === "invalid-json" ? "invalid" : '{"fixtureOnly":true}\n',
        ),
        scenario === "symlink" ? 0o120777 : 0o100644,
      ],
    ];
    if (scenario === "extra") entries.push(["extra.json", Buffer.from("{}")]);
    if (scenario === "duplicate") entries.push(entries[0]);
    if (scenario === "expanded") entries[0][1] = Buffer.alloc(524289, 97);
    const bytes = await archive(entries),
      artifact = {
        id: 300,
        size_in_bytes: bytes.length,
        digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
      };
    if (scenario === "digest") artifact.digest = `sha256:${"0".repeat(64)}`;
    const run = (program, args, options) => {
      if (program === "gh") return { status: 0, stdout: bytes };
      expect(program).toBe("/usr/bin/unzip");
      if (native) return spawnSync(program, args, options);
      if (scenario === "missing-tool") {
        expect(args).toEqual(["-v"]);
        return { status: null, error: new Error("ENOENT") };
      }
      return infoZipFixture(entries, bytes, args);
    };
    const operation = () =>
      readOriginalQualificationArchive({
        context: {
          repository: "Hadden-Industries/universal-ontology",
          runId: 200,
          runAttempt: 1,
        },
        artifact,
        env: { ...process.env, RUNNER_TEMP: directory },
        deadline: Date.now() + 10000,
        run,
      });
    if (rejection) expect(operation).toThrow(rejection);
    else expect(operation()).toEqual({ fixtureOnly: true });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test.each([
  ...archiveCases,
  ["missing-tool", /Supported native ZIP inspection is unavailable/],
])("bounded native ZIP transport: %s", (scenario, rejection) =>
  checkZipTransport(scenario, rejection, false),
);

if (
  process.platform === "linux" &&
  (process.env.GITHUB_ACTIONS === "true" || existsSync("/usr/bin/unzip"))
) {
  test.each(archiveCases)(
    "Linux Info-ZIP integration: %s",
    (scenario, rejection) => checkZipTransport(scenario, rejection, true),
  );
}
