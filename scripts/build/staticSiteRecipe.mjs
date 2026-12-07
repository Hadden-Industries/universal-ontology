import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, posix, resolve } from "node:path";
import process from "node:process";
import { promisify } from "node:util";

const execute = promisify(execFile);
const policyCheck = "ontology-qualification";
const nativeReceipts = [
  "qualification-receipt.json",
  "full-ontology-build.json",
];

export async function readNativeQualificationEvidence(reportDirectory) {
  const receipts = {};
  for (const name of nativeReceipts)
    receipts[name] = await readFile(join(reportDirectory, name), "utf8");
  const { issuedAt, purpose, report } = JSON.parse(
    receipts["qualification-receipt.json"],
  );
  if (
    !/^\d{8}T\d{6}Z$/u.test(issuedAt) ||
    purpose !== "latest-active" ||
    report !== `${issuedAt}-${purpose}/report.json`
  ) {
    throw new Error(
      "The native qualification receipt has an invalid report locator.",
    );
  }
  const graph = posix.join(posix.dirname(report), "results.ttl");
  return {
    receipts,
    reports: {
      [report]: await readFile(join(reportDirectory, report), "utf8"),
      [graph]: await readFile(join(reportDirectory, graph), "utf8"),
    },
  };
}

export function parseNativeQualificationVerdict(output, qualification) {
  const verdict = JSON.parse(output);
  const expectedArtifacts = new Set(
    qualification.modules.map(({ locator }) => locator),
  );
  if (
    verdict?.receipt_purpose !== "latest-active" ||
    !/^sha256:[0-9a-f]{64}$/u.test(verdict.policy_identity) ||
    verdict.policy_identity !== qualification.policyIdentity ||
    !Array.isArray(verdict.bound_artifacts) ||
    expectedArtifacts.size === 0 ||
    verdict.bound_artifacts.length !== expectedArtifacts.size ||
    new Set(verdict.bound_artifacts).size !== expectedArtifacts.size ||
    !verdict.bound_artifacts.every((path) => expectedArtifacts.has(path))
  ) {
    throw new Error(
      "The native publication gate did not return the expected qualification verdict.",
    );
  }
  return verdict;
}

function pinnedPath(profile, id, kind = "file") {
  const tool = profile.inputs.find((entry) => entry.id === id);
  if (!tool || !isAbsolute(tool.path) || (tool.kind ?? "file") !== kind) {
    throw new Error(`The ontology build profile must pin ${id}.`);
  }
  return tool.path;
}

function attemptPaths(job) {
  return {
    reports: join(job.privateRoot, "policy-reports"),
    declarations: join(job.privateRoot, "website-declarations.json"),
  };
}

function environment(job, node) {
  const env = {
    PATH: dirname(node),
    TMP: job.privateRoot,
    TEMP: job.privateRoot,
    TMPDIR: job.privateRoot,
    TZ: "UTC",
    LC_ALL: "C",
  };
  for (const name of ["SystemRoot", "SystemDrive", "ComSpec", "ProgramData"]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  return env;
}

async function runTool(job, node, operation, executable, args) {
  try {
    const execution = execute(executable, args, {
      cwd: job.sourceRoot,
      env: environment(job, node),
      signal: job.signal,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
    });
    execution.child.stdin.end();
    const { stdout } = await execution;
    return stdout;
  } catch (error) {
    throw new Error(
      `${operation} failed: ${error.stderr?.trim() || error.stdout?.trim() || error.message}`,
      { cause: error },
    );
  }
}

export function createDriver(request, tools) {
  if (request.siteId !== "universal-ontology") {
    throw new Error(
      "The ontology build driver requires the universal-ontology site registration.",
    );
  }
  const { profile } = request;
  const node = pinnedPath(profile, "node");
  const npm = pinnedPath(profile, "npm-cli");
  const npmInstallation = pinnedPath(profile, "npm-installation", "directory");
  const python = pinnedPath(profile, "python");
  const pythonInstallation = pinnedPath(
    profile,
    "python-installation",
    "directory",
  );
  const pythonRuntime = pinnedPath(profile, "python-runtime", "directory");
  const venvLauncher =
    process.platform === "win32"
      ? ["Scripts", "python.exe"]
      : ["bin", "python"];
  if (
    resolve(npm) !== resolve(npmInstallation, "bin", "npm-cli.js") ||
    basename(pythonInstallation) !== ".venv" ||
    resolve(python) !== resolve(pythonInstallation, ...venvLauncher)
  ) {
    throw new Error(
      "The npm and Python launchers must belong to the approved installations.",
    );
  }

  const runNode = (job, operation, args) =>
    runTool(job, node, operation, node, args);
  const runPython = (job, operation, args) =>
    runTool(job, node, operation, python, [
      "-E",
      "-s",
      "-B",
      "-X",
      "utf8",
      ...args,
    ]);
  return {
    async runRecipe(job) {
      const { reports, declarations } = attemptPaths(job);
      await mkdir(reports);
      const userConfig = join(job.privateRoot, "empty-user.npmrc");
      const globalConfig = join(job.privateRoot, "empty-global.npmrc");
      await writeFile(userConfig, "", { flag: "wx" });
      await writeFile(globalConfig, "", { flag: "wx" });
      const npmConfiguration = [
        "--userconfig",
        userConfig,
        "--globalconfig",
        globalConfig,
        "--cache",
        join(job.privateRoot, "npm-cache"),
      ];
      await runNode(job, "Checking exact ontology website tool versions", [
        join(job.sourceRoot, "scripts/build/checkWebsiteToolchain.js"),
        npm,
        ...npmConfiguration,
      ]);
      await runNode(job, "Installing locked ontology website dependencies", [
        npm,
        "ci",
        "--include=dev",
        "--ignore-scripts",
        "--engine-strict",
        "--no-audit",
        "--no-fund",
        ...npmConfiguration,
      ]);
      const compileRequest = join(
        job.privateRoot,
        "website-build-request.json",
      );
      await writeFile(
        compileRequest,
        JSON.stringify({
          repositoryDirectory: job.sourceRoot,
          outputDirectory: job.publicRoot,
          reportDirectory: reports,
          declarationsPath: declarations,
          python: {
            executable: python,
            installation: pythonInstallation,
            runtime: pythonRuntime,
          },
        }),
        { flag: "wx" },
      );
      await runNode(job, "Building the captured ontology website", [
        join(job.sourceRoot, "scripts/build/buildWebsiteCandidate.js"),
        compileRequest,
      ]);
      await runPython(job, "Qualifying the captured active ontology set", [
        join(job.sourceRoot, "scripts/validate_ontologies.py"),
        "--purpose",
        "latest-active",
        "--report-directory",
        reports,
      ]);
      return JSON.parse(await readFile(declarations, "utf8"));
    },
    async qualify(job) {
      const { reports, declarations } = attemptPaths(job);
      const expected = new Map(
        JSON.parse(await readFile(declarations, "utf8")).map(
          ({ path, sha256 }) => [path, sha256],
        ),
      );
      if (
        job.files.length !== expected.size ||
        job.files.some(({ path, sha256 }) => expected.get(path) !== sha256)
      ) {
        throw new Error("The candidate differs from the native website build.");
      }
      const output = await runPython(
        job,
        "Checking native ontology publication evidence",
        [
          join(job.sourceRoot, "scripts/check_website_publication.py"),
          "--repository",
          job.sourceRoot,
          "--output",
          job.publicRoot,
          "--reports",
          reports,
          "--node",
          node,
        ],
      );
      const nativeEvidence = await readNativeQualificationEvidence(reports);
      const verdict = parseNativeQualificationVerdict(
        output,
        JSON.parse(nativeEvidence.receipts["qualification-receipt.json"]),
      );
      const receiptPath = join(job.privateRoot, "ontology-qualification.json");
      await writeFile(
        receiptPath,
        JSON.stringify({
          schemaVersion: 1,
          sourceCommit: job.source.commit,
          releaseManifestSha256: job.manifestSha256,
          verdict,
          ...nativeEvidence,
        }) + "\n",
        { flag: "wx" },
      );
      return [
        {
          name: policyCheck,
          status: "passed",
          releaseManifestSha256: job.manifestSha256,
          receiptPath,
        },
      ];
    },
    attest: tools.attest,
  };
}
