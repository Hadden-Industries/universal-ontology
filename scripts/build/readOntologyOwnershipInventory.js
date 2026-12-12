import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { MAX_ONTOLOGY_GENERATION_SOURCE_BYTE_LENGTH } from "./ontologySourceLimits.js";

const ownershipInputs = [
  "policy/activation.ttl",
  "scripts/ontology_run_purpose.py",
  "scripts/ontology_policy/__init__.py",
  "scripts/ontology_policy/modules.py",
  "scripts/ontology_policy/namespaces.py",
  "scripts/ontology_policy/snapshots.py",
];

async function assertActiveArtifactsUnchanged(repositoryRoot, modules) {
  for (const [module, activeContentByteLength] of modules) {
    const { activeArtifactPath, activeContentDigest } = module;
    const hash = createHash("sha256");
    let byteLength = 0;
    // The inclusive end reads at most one byte beyond the captured snapshot,
    // detecting growth without hashing an unbounded replacement or append.
    for await (const chunk of createReadStream(
      join(repositoryRoot, activeArtifactPath),
      { start: 0, end: activeContentByteLength },
    )) {
      byteLength += chunk.byteLength;
      hash.update(chunk);
    }
    if (
      byteLength !== activeContentByteLength ||
      `sha256:${hash.digest("hex")}` !== activeContentDigest
    )
      throw new Error(
        `Active artifact changed during generation: ${activeArtifactPath}`,
      );
  }
}

async function ownershipIdentity(repositoryRoot) {
  const hash = createHash("sha256");
  for (const relativePath of ownershipInputs) {
    hash.update(relativePath).update("\0");
    hash.update(
      createHash("sha256")
        .update(await readFile(join(repositoryRoot, relativePath)))
        .digest(),
    );
  }
  return hash.digest("hex");
}

/** Reuse the policy owner's module registry through the existing repository venv. */
export async function readOntologyOwnershipInventory(repositoryRoot) {
  const sha256 = await ownershipIdentity(repositoryRoot);
  const python = join(
    repositoryRoot,
    ".venv",
    ...(process.platform === "win32"
      ? ["Scripts", "python.exe"]
      : ["bin", "python"]),
  );
  const script = [
    "import json, sys",
    "sys.path.insert(0, '.')",
    "from ontology_policy.modules import load_owned_modules",
    "from ontology_policy.snapshots import read_activated_module",
    "inventory = []",
    "for module in load_owned_modules():",
    "    active = read_activated_module(module, max_bytes=int(sys.argv[1]))",
    "    inventory.append([dict(ontologyIri=str(module.ontology_iri), ownedNamespaces=list(module.owned_namespaces), workingPath=module.working_path, activeArtifactPath=active.locator, activeContentDigest=active.digest), len(active.raw)])",
    "print(json.dumps(inventory))",
  ].join("\n");
  const { stdout } = await promisify(execFile)(
    python,
    [
      "-I",
      "-B",
      "-X",
      "utf8",
      "-c",
      script,
      String(MAX_ONTOLOGY_GENERATION_SOURCE_BYTE_LENGTH),
    ],
    {
      // Match the import root used by the repository's Python script entry points.
      cwd: join(repositoryRoot, "scripts"),
      windowsHide: true,
      timeout: 30000,
      maxBuffer: 65536,
    },
  );
  // Capture length is private recheck evidence, not a catalog projection field.
  const capturedModules = JSON.parse(stdout);
  const modules = Object.freeze(
    capturedModules.map(([module]) =>
      Object.freeze({
        ...module,
        ownedNamespaces: Object.freeze(module.ownedNamespaces),
      }),
    ),
  );
  const inventory = {
    sha256,
    modules,
    async assertUnchanged() {
      if ((await ownershipIdentity(repositoryRoot)) !== sha256)
        throw new Error("Ownership policy changed during generation.");
      await assertActiveArtifactsUnchanged(repositoryRoot, capturedModules);
    },
  };
  await inventory.assertUnchanged();
  return Object.freeze(inventory);
}
