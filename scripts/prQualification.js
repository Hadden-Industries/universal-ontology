/** Copyright (c) 2026 Hadden Industries Ltd. SPDX-License-Identifier: MIT.
 * UO adapter of OwlAPI original-PR identity concepts, with owner-approved MIT reuse
 * at 4f6adbd3a925ad2e0ccfc98550f216642957f870. The producer always executes fresh.
 */
import { isDeepStrictEqual } from "node:util";
import { assertCheckPlan } from "./selectPullRequestChecks.js";
import {
  consumerJobs,
  evaluatePullRequestChecks,
  websiteChecksUbuntuJson,
} from "./evaluatePullRequestChecks.js";
import { nodeCheckArguments } from "./runPullRequestNodeChecks.js";
import { meetsNodeTarget } from "./nodeTarget.js";
import { ubuntu } from "./repositoryRunnerPolicy.js";
export const PR_WORKFLOW = ".github/workflows/pr-validation.yml";
export const PR_QUALIFICATION_POLICY = "uo-selected-node-fresh-consumers-v4";

/** Native job names expand matrices only when their consumer job is selected.
 * Reuse the consumer-owned selection rules; bind this name map through the
 * reviewed workflow graph, so a renamed or additional job requires fresh proof.
 */
export function prQualificationJobConclusions(plan) {
  assertCheckPlan(plan);
  const conclusions = {
    select: "success",
    node: "success",
    "PR validation": "success",
  };
  const platforms = [ubuntu.runner, "windows-2025"];
  const websiteSuppliesUbuntuJson = websiteChecksUbuntuJson(plan, true);
  const definitions = {
    development: [
      ["scope", "Select relevant checks"],
      ["documentation", "Markdown documents (${{ matrix.os }})", true],
      ["json-quality", "JSON quality (${{ matrix.os }})", true],
      ["python-style", "Python style"],
      ["python-tests", "Python-only tests (${{ matrix.os }})", true],
      [
        "python-node-tests",
        "Node-backed Python tests (${{ matrix.os }})",
        true,
      ],
      ["agent-skills-lock", "Agent Skills lock"],
      ["style-tooling", "Style toolchain (${{ matrix.os }})", true],
      ["checks", "Development controls", true],
    ],
    ontology: [
      ["validate-ontologies", "OWL Differential Analysis"],
      ["policy-qa", "Editing policy QA"],
      ["qualify", "Latest-active qualification (${{ matrix.os }})", true],
    ],
    distribution: [
      ["scope", "Select relevant checks"],
      ["validate", "Validate development distribution sources"],
      ["archive", "Build development archive for ${{ matrix.targetName }}"],
      ["container", "Verify local development container"],
      ["assemble", "Assemble verified development candidate"],
    ],
  };
  for (const [consumer, definitionsForConsumer] of Object.entries(
    definitions,
  )) {
    if (!plan.requiredJobs.includes(consumer)) {
      conclusions[consumer] = "skipped";
      continue;
    }
    const selected = consumerJobs(plan, consumer);
    for (const [id, name, matrix] of definitionsForConsumer) {
      const runners =
        consumer === "development" &&
        id === "json-quality" &&
        websiteSuppliesUbuntuJson
          ? platforms.slice(1)
          : platforms;
      const names =
        selected[id] && matrix
          ? runners.map((os) =>
              name.includes("${{ matrix.os }}")
                ? name.replace("${{ matrix.os }}", os)
                : `${name} (${os})`,
            )
          : [name];
      for (const expanded of names)
        conclusions[`${consumer} / ${expanded}`] = selected[id]
          ? "success"
          : "skipped";
    }
    conclusions[`${consumer} / Verify internal completion`] = "success";
  }
  conclusions.website = plan.requiredJobs.includes("website")
    ? "success"
    : "skipped";
  return conclusions;
}
const sha = (value) =>
  typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
const id = (value) => Number.isSafeInteger(value) && value > 0;
const fact = (condition, message) => {
  if (!condition) throw Error(message);
};
const closed = (value, keys) =>
  value &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  isDeepStrictEqual(Object.keys(value).sort(), [...keys].sort());
export const eligiblePrQualificationPlan = (plan) => {
  assertCheckPlan(plan);
  return (
    plan.mode === "changed" &&
    plan.packageMode === "disabled" &&
    plan.requiredJobs.includes("node") &&
    !plan.scopes.mcp_artifacts &&
    !plan.scopes.mcp_release_qualification
  );
};
/** The authenticated producer compares native discovery with every completed
 * assertion. Retain both inventories and exact selection, rather than treating
 * a count or a successful job alone as complete Node proof.
 */
export function assertNativeNodeCoverage(coverage, identity, plan) {
  fact(
    closed(coverage, [
      "schemaVersion",
      "proof",
      "revision",
      "runId",
      "runAttempt",
      "environment",
      "arguments",
      "families",
      "discoveredSuites",
      "suiteCount",
      "assertionCount",
      "suites",
    ]) &&
      coverage.schemaVersion === 2 &&
      coverage.proof === "DIRECT_EXECUTION" &&
      coverage.revision === identity.revision &&
      coverage.runId === identity.runId &&
      id(coverage.runAttempt) &&
      coverage.runAttempt === identity.runAttempt,
    "Native direct execution identity disagrees.",
  );
  fact(
    Array.isArray(coverage.suites) &&
      Number.isSafeInteger(coverage.suiteCount) &&
      coverage.suiteCount > 0 &&
      coverage.suiteCount <= 1000 &&
      coverage.suites.length === coverage.suiteCount &&
      Array.isArray(coverage.discoveredSuites) &&
      new Set(coverage.discoveredSuites).size === coverage.suiteCount &&
      coverage.discoveredSuites.length === coverage.suiteCount &&
      coverage.discoveredSuites.every(
        (path) =>
          typeof path === "string" &&
          path.length > 0 &&
          path.length <= 4096 &&
          !path.startsWith("/") &&
          !path.includes("\\") &&
          !path.includes(":") &&
          path
            .split("/")
            .every((part) => part && part !== "." && part !== ".."),
      ) &&
      isDeepStrictEqual(
        coverage.suites.map((suite) => suite.path).sort(),
        [...coverage.discoveredSuites].sort(),
      ),
    "Native discovered suite inventory is incomplete.",
  );
  const args = nodeCheckArguments(plan, { families: coverage.families });
  fact(
    isDeepStrictEqual(coverage.arguments, args),
    "Native Node selection disagrees with the plan.",
  );
  if (args[0] === "--runTestsByPath")
    fact(
      isDeepStrictEqual(
        [...coverage.discoveredSuites].sort(),
        args.slice(1).sort(),
      ),
      "Native selected suite inventory is incomplete.",
    );
  else fact(coverage.families === null, "Unexpected native family selection.");
  fact(
    Buffer.byteLength(JSON.stringify(coverage)) <= 256 * 1024,
    "Native retained coverage exceeds 256KiB.",
  );
  let count = 0;
  for (const suite of coverage.suites) {
    fact(
      closed(suite, ["path", "assertions"]) &&
        Array.isArray(suite.assertions) &&
        suite.assertions.length > 0 &&
        suite.assertions.length <= 10000 &&
        suite.assertions.every(
          (label) =>
            typeof label === "string" &&
            label.length > 0 &&
            label.length <= 4096,
        ),
      "Native assertion labels are missing.",
    );
    count += suite.assertions.length;
  }
  fact(
    count === coverage.assertionCount && count > 0,
    "Native assertion accounting disagrees.",
  );
  return coverage;
}
/** GitHub's job inventory supplies scheduling labels for the reusable Node proof. */
export function hasExpectedUbuntuJobLabel(job) {
  const ubuntuJob =
    job.name === "node" || job.name.endsWith(` (${ubuntu.runner})`);
  return (
    !ubuntuJob ||
    job.conclusion !== "success" ||
    isDeepStrictEqual(
      job.labels?.filter((label) => label.startsWith("ubuntu-")),
      [ubuntu.runner],
    )
  );
}

export function assertPrQualificationRecord(record) {
  fact(
    closed(record, [
      "schemaVersion",
      "role",
      "proof",
      "coverage",
      "policy",
      "repository",
      "repositoryId",
      "runId",
      "runAttempt",
      "pullRequest",
      "recordedAt",
      "snapshot",
      "environment",
      "plan",
      "nativeNode",
      "jobs",
    ]) &&
      record.schemaVersion === 2 &&
      record.role === "PR" &&
      record.proof === "DIRECT_EXECUTION" &&
      record.coverage === "SELECTED_NODE" &&
      record.policy === PR_QUALIFICATION_POLICY,
    "Unsupported or reused qualification record.",
  );
  fact(
    record.repository === "Hadden-Industries/universal-ontology" &&
      record.repositoryId === 168553222 &&
      id(record.runId) &&
      id(record.runAttempt) &&
      id(record.pullRequest) &&
      Number.isFinite(Date.parse(record.recordedAt)),
    "Qualification origin is invalid.",
  );
  fact(
    closed(record.snapshot, ["commit", "tree", "parents", "workflow"]) &&
      sha(record.snapshot.commit) &&
      sha(record.snapshot.tree) &&
      sha(record.snapshot.workflow) &&
      Array.isArray(record.snapshot.parents) &&
      record.snapshot.parents.length === 2 &&
      record.snapshot.parents.every(sha),
    "Exact tested merge identity is absent.",
  );
  fact(
    eligiblePrQualificationPlan(record.plan) &&
      record.plan.revision === record.snapshot.commit &&
      record.plan.comparisonBase === record.snapshot.parents[0],
    "Selected plan disagrees with its native inputs.",
  );
  const environment = record.environment;
  fact(
    closed(environment, [
      "os",
      "architecture",
      "image",
      "imageVersion",
      "node",
      "npm",
      "nodeOptions",
      "timezone",
      "language",
      "externalInputs",
    ]) &&
      environment.os === "Linux" &&
      environment.architecture === "X64" &&
      environment.image === ubuntu.image &&
      /^\d{8}\.\d+(?:\.\d+)?$/.test(environment.imageVersion ?? "") &&
      meetsNodeTarget(environment.node) &&
      /^\d+\.\d+\.\d+$/.test(environment.npm ?? "") &&
      environment.nodeOptions === "" &&
      typeof environment.timezone === "string" &&
      typeof environment.language === "string" &&
      environment.externalInputs === "NO_LIVE_EXTERNAL_SOURCE_OBLIGATIONS",
    "Unsupported qualification environment.",
  );
  const expectedJobs = prQualificationJobConclusions(record.plan);
  fact(
    Array.isArray(record.jobs) &&
      record.jobs.length === Object.keys(expectedJobs).length &&
      isDeepStrictEqual(
        record.jobs.map((job) => job.name).sort(),
        Object.keys(expectedJobs).sort(),
      ) &&
      new Set(record.jobs.map((job) => job.id)).size === record.jobs.length &&
      record.jobs.every(
        (job) =>
          closed(job, ["id", "name", "runId", "runAttempt"]) &&
          id(job.id) &&
          job.runId === record.runId &&
          id(job.runAttempt) &&
          job.runAttempt <= record.runAttempt,
      ),
    "Native job identity inventory disagrees.",
  );
  fact(
    isDeepStrictEqual(record.nativeNode?.environment, record.environment),
    "Original test-producing environment is missing or differs from the record.",
  );
  const node = record.jobs.find((job) => job.name === "node");
  const gate = record.jobs.find((job) => job.name === "PR validation");
  fact(
    gate.runAttempt === record.runAttempt,
    "Record producer attempt disagrees.",
  );
  assertNativeNodeCoverage(
    record.nativeNode,
    {
      revision: record.snapshot.commit,
      runId: record.runId,
      runAttempt: node.runAttempt,
    },
    record.plan,
  );
  fact(
    Buffer.byteLength(JSON.stringify(record)) <= 512 * 1024,
    "Qualification record exceeds 512KiB.",
  );
  return record;
}
export function createPrQualificationRecord({
  context,
  needs,
  nativeNode,
  run,
  jobs,
  now = Date.now(),
}) {
  const { event, snapshot } = context;
  const pr = event.pull_request;
  fact(
    context.eventName === "pull_request" &&
      pr?.base?.ref === "main" &&
      id(event.number) &&
      context.ref === "refs/pull/" + event.number + "/merge" &&
      context.sha === snapshot.commit &&
      isDeepStrictEqual(snapshot.parents, [pr.base.sha, pr.head.sha]) &&
      pr.base.repo?.id === context.repositoryId &&
      pr.head.repo?.id === context.repositoryId &&
      pr.base.repo.full_name === context.repository &&
      pr.head.repo.full_name === context.repository,
    "Record requires an exact same-repository PR merge.",
  );
  fact(
    eligiblePrQualificationPlan(context.plan),
    "This selected plan requires fresh Node qualification.",
  );
  fact(
    evaluatePullRequestChecks(
      context.plan,
      Object.fromEntries(
        Object.entries(needs).map(([name, value]) => [name, value.result]),
      ),
    ).ok &&
      context.plan.requiredJobs.every(
        (name) =>
          needs[name]?.outputs?.["verified-revision"] === snapshot.commit,
      ),
    "Selected qualification did not complete.",
  );
  fact(
    run?.id === context.runId &&
      run.run_attempt === context.runAttempt &&
      run.event === "pull_request" &&
      run.path === PR_WORKFLOW &&
      run.head_sha === pr.head.sha &&
      run.repository?.id === context.repositoryId &&
      run.head_repository?.id === context.repositoryId &&
      run.repository.full_name === context.repository &&
      run.head_repository.full_name === context.repository &&
      ["in_progress", "completed"].includes(run.status) &&
      (run.status !== "completed" || run.conclusion === "success") &&
      Date.parse(run.run_started_at) <= now,
    "Native producer workflow identity disagrees.",
  );
  const expectedJobs = prQualificationJobConclusions(context.plan);
  fact(
    jobs?.total_count === Object.keys(expectedJobs).length &&
      jobs.jobs?.length === Object.keys(expectedJobs).length &&
      jobs.jobs.every(
        (job) =>
          job.run_id === context.runId &&
          job.head_sha === pr.head.sha &&
          id(job.run_attempt) &&
          job.run_attempt <= context.runAttempt &&
          hasExpectedUbuntuJobLabel(job) &&
          (job.name === "PR validation"
            ? job.run_attempt === context.runAttempt &&
              ["in_progress", "completed"].includes(job.status) &&
              (job.status !== "completed" || job.conclusion === "success")
            : job.status === "completed" &&
              job.conclusion === expectedJobs[job.name]),
      ),
    "Native producer jobs are incomplete.",
  );
  return assertPrQualificationRecord({
    schemaVersion: 2,
    role: "PR",
    proof: "DIRECT_EXECUTION",
    coverage: "SELECTED_NODE",
    policy: PR_QUALIFICATION_POLICY,
    repository: context.repository,
    repositoryId: context.repositoryId,
    runId: context.runId,
    runAttempt: context.runAttempt,
    pullRequest: event.number,
    recordedAt: new Date(now).toISOString(),
    snapshot,
    environment: context.environment,
    plan: context.plan,
    nativeNode,
    jobs: jobs.jobs.map((job) => ({
      id: job.id,
      name: job.name,
      runId: job.run_id,
      runAttempt: job.run_attempt,
    })),
  });
}
