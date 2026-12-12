import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const ownershipInputs = [
  "policy/activation.ttl",
  "scripts/ontology_run_purpose.py",
  "scripts/ontology_policy/__init__.py",
  "scripts/ontology_policy/modules.py",
  "scripts/ontology_policy/namespaces.py",
  "scripts/ontology_policy/snapshots.py",
];

async function assertActiveArtifactsUnchanged(repositoryRoot, modules) {
  for (const { activeArtifactPath, activeContentDigest } of modules) {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(
      join(repositoryRoot, activeArtifactPath),
    ))
      hash.update(chunk);
    if (`sha256:${hash.digest("hex")}` !== activeContentDigest)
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
    "    active = read_activated_module(module)",
    "    inventory.append(dict(ontologyIri=str(module.ontology_iri), ownedNamespaces=list(module.owned_namespaces), workingPath=module.working_path, activeArtifactPath=active.locator, activeContentDigest=active.digest))",
    "print(json.dumps(inventory))",
  ].join("\n");
  const { stdout } = await promisify(execFile)(
    python,
    ["-I", "-B", "-X", "utf8", "-c", script],
    {
      // Match the import root used by the repository's Python script entry points.
      cwd: join(repositoryRoot, "scripts"),
      windowsHide: true,
      timeout: 30000,
      maxBuffer: 65536,
    },
  );
  const modules = Object.freeze(
    JSON.parse(stdout).map((module) =>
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
      await assertActiveArtifactsUnchanged(repositoryRoot, modules);
    },
  };
  await inventory.assertUnchanged();
  return Object.freeze(inventory);
}
