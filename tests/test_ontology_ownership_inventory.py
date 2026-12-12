"""Exercise the real ownership bridge with the repository's Python environment."""

import ast
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPOSITORY_ROOT = Path(__file__).resolve().parents[1]
OWNERSHIP_BRIDGE = (
    REPOSITORY_ROOT / "scripts" / "build" / "readOntologyOwnershipInventory.js"
)


class OntologyOwnershipInventoryTests(unittest.TestCase):
    def test_change_and_context_dependencies_have_no_local_import_cycle(self):
        directory = REPOSITORY_ROOT / "scripts" / "ontology_policy"
        for module, prohibited in (
            ("changes", {"context"}),
            ("snapshots", {"changes", "context"}),
        ):
            tree = ast.parse((directory / f"{module}.py").read_text(encoding="utf-8"))
            imports = {
                node.module
                for node in ast.walk(tree)
                if isinstance(node, ast.ImportFrom) and node.level == 1
            }
            self.assertFalse(imports & prohibited, (module, imports & prohibited))

    def test_registry_and_change_imports_are_independent_in_fresh_interpreters(self):
        for order in (
            ("modules", "changes", "context"),
            ("context", "changes", "modules"),
        ):
            with self.subTest(order=order):
                script = f"""
import importlib
import sys
for name in {order!r}:
    importlib.import_module('ontology_policy.' + name)
    if name == 'modules':
        assert 'ontology_policy.validation' not in sys.modules
    if name == 'changes' and 'context' not in {order!r}[:{order.index("changes")}]:
        assert 'ontology_policy.context' not in sys.modules
assert not any(name == 'pyshacl' or name.startswith('pyshacl.') for name in sys.modules)
assert not any('ontology_policy.' + name in sys.modules for name in
               ('validation', 'reports', 'rendering', 'documentation_extract'))
"""
                result = subprocess.run(
                    [sys.executable, "-B", "-c", script],
                    cwd=REPOSITORY_ROOT / "scripts",
                    capture_output=True,
                    text=True,
                    timeout=30,
                )
                self.assertEqual(result.returncode, 0, result.stderr)

    def test_real_bridge_does_not_import_validation_or_documentation(self):
        # A child-only import guard exercises the actual Node -> Python process.
        # A fresh interpreter cannot hide forbidden imports in sys.modules.
        guard = """
import sys
from pathlib import Path
Path('../ownership-guard-ran').touch()
class RegistryOnlyImports:
    def find_spec(self, fullname, path=None, target=None):
        if fullname == 'pyshacl' or fullname.startswith('pyshacl.') or fullname in (
            'ontology_policy.validation', 'ontology_policy.reports',
            'ontology_policy.rendering', 'ontology_policy.documentation_extract'
        ):
            raise RuntimeError('Ownership bridge imported ' + fullname)
sys.meta_path.insert(0, RegistryOnlyImports())
"""
        script = """
            const { readOntologyOwnershipInventory } = await import(process.argv[1]);
            const repository = process.argv[2];
            const fixture = process.argv[3];
            const guard = process.argv[4];
            const { cp, mkdir, writeFile, readFile, symlink, access, appendFile } =
                await import('node:fs/promises');
            const { join, dirname } = await import('node:path');
            const assert = (await import('node:assert/strict')).default;
            const module = join(fixture, 'scripts', 'ontology_policy', 'modules.py');
            await cp(join(repository, 'scripts', 'ontology_policy'),
                     dirname(module), {recursive: true});
            await cp(join(repository, 'scripts', 'ontology_run_purpose.py'),
                     join(fixture, 'scripts', 'ontology_run_purpose.py'));
            const packageInit = join(dirname(module), '__init__.py');
            await writeFile(packageInit, guard + await readFile(packageInit, 'utf8'));
            await mkdir(join(fixture, 'policy'));
            await cp(join(repository, 'policy', 'activation.ttl'), join(fixture, 'policy', 'activation.ttl'));
            for (const member of [
                'universal/core/20260912',
                'universal/extended/20260912',
                'universal/reference-data/20260912',
                'iso/31073/ed-1/20260912',
                'iso-iec/11179/-3/ed-4/20260912',
            ]) {
                const target = join(fixture, 'src', member);
                await mkdir(dirname(target), {recursive: true});
                await cp(join(repository, 'src', member), target);
            }
            await symlink(join(repository, '.venv'), join(fixture, '.venv'),
                          process.platform === 'win32' ? 'junction' : 'dir');
            const inventory = await readOntologyOwnershipInventory(fixture);
            await inventory.assertUnchanged();
            await access(join(fixture, 'ownership-guard-ran'));
            await appendFile(module, '\\nimport ontology_policy.validation\\n');
            await assert.rejects(readOntologyOwnershipInventory(fixture),
                                 /Ownership bridge imported ontology_policy.validation/);
            process.stdout.write(JSON.stringify(inventory.modules));
        """
        with tempfile.TemporaryDirectory(prefix="uo-registry-imports-") as directory:
            result = subprocess.run(
                [
                    "node",
                    "--input-type=module",
                    "--eval",
                    script,
                    OWNERSHIP_BRIDGE.as_uri(),
                    str(REPOSITORY_ROOT),
                    directory,
                    guard,
                ],
                cwd=directory,
                capture_output=True,
                text=True,
                encoding="utf-8",
                timeout=40,
            )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(json.loads(result.stdout)), 5)

    def test_reads_owned_modules_without_pythonpath_from_an_unrelated_directory(self):
        environment = {
            key: value
            for key, value in os.environ.items()
            if key.upper() != "PYTHONPATH"
        }
        script = """
            const { readOntologyOwnershipInventory } = await import(process.argv[1]);
            const inventory = await readOntologyOwnershipInventory(process.argv[2]);
            await inventory.assertUnchanged();
            process.stdout.write(JSON.stringify(inventory.modules));
        """
        with tempfile.TemporaryDirectory(prefix="uo-ownership-bridge-") as directory:
            result = subprocess.run(
                [
                    "node",
                    "--input-type=module",
                    "--eval",
                    script,
                    OWNERSHIP_BRIDGE.as_uri(),
                    str(REPOSITORY_ROOT),
                ],
                cwd=directory,
                env=environment,
                capture_output=True,
                text=True,
                encoding="utf-8",
                timeout=40,
            )

        self.assertEqual(result.returncode, 0, result.stderr)
        modules = json.loads(result.stdout)
        base = "https://haddenindustries.com/ontology/"
        # Reviewed activation facts: the expected projection is independent of
        # the Python loader and includes every field consumed by the catalog.
        expected = [
            (
                "universal/core/",
                ["universal/core/"],
                "core/universal-core.owl",
                "src/universal/core/20260912",
                "214f21e9116c0515bd52e5e8e893c83fcf93eb4ce586a49dbd8afc8a05e2c190",
            ),
            (
                "universal/extended/",
                ["universal/extended/"],
                "extended/universal-extended.owl",
                "src/universal/extended/20260912",
                "92ad97ccb1acf4f2413dc3f1100433adbaa965ce98821f863de9df22eced7f24",
            ),
            (
                "iso/31073/ed-1/",
                ["iso/31073/ed-1/"],
                "iso-31073/iso-31073.owl",
                "src/iso/31073/ed-1/20260912",
                "bca8f977bd70ef6e9bedfc15ada68c52276b6a65a00712329fb977783a621319",
            ),
            (
                "iso-iec/11179/-3/ed-4/",
                ["iso-iec/11179/-3/ed-4/"],
                "iso-iec11179-3/iso-iec11179-3.owl",
                "src/iso-iec/11179/-3/ed-4/20260912",
                "b621c3d545343cbfab9e8c41cf296046df32722204b8ff76251b7b5a6f3a2e74",
            ),
            (
                "universal/reference-data/",
                ["dataset/", "distribution/", "universal/reference-data/"],
                "reference-data/reference-data.owl",
                "src/universal/reference-data/20260912",
                "1354d260a8bf33d0e67b6145b45438be719203f71e0280d61fc498b697860260",
            ),
        ]
        self.assertEqual(
            modules,
            [
                {
                    "ontologyIri": base + ontology,
                    "ownedNamespaces": [base + namespace for namespace in namespaces],
                    "workingPath": working,
                    "activeArtifactPath": artifact,
                    "activeContentDigest": "sha256:" + digest,
                }
                for ontology, namespaces, working, artifact, digest in expected
            ],
        )

    def test_rejects_registry_input_changed_before_finalization(self):
        # The fixture has its own registry and Python sources. The venv is only
        # linked for execution; no real policy file or environment is changed.
        script = """
            import { cp, mkdir, mkdtemp, rm, symlink, appendFile } from 'node:fs/promises';
            import { join } from 'node:path';
            import { tmpdir } from 'node:os';
            import assert from 'node:assert/strict';
            const { readOntologyOwnershipInventory } = await import(process.argv[1]);
            const repository = process.argv[2];
            const fixture = await mkdtemp(join(tmpdir(), 'uo-ownership-mutation-'));
            try {
                await mkdir(join(fixture, 'policy'));
                await mkdir(join(fixture, 'scripts'));
                await cp(join(repository, 'scripts', 'ontology_policy'),
                         join(fixture, 'scripts', 'ontology_policy'), {recursive: true});
                await cp(join(repository, 'scripts', 'ontology_run_purpose.py'),
                         join(fixture, 'scripts', 'ontology_run_purpose.py'));
                await cp(join(repository, 'policy', 'activation.ttl'),
                         join(fixture, 'policy', 'activation.ttl'));
                for (const member of [
                    'universal/core/20260912',
                    'universal/extended/20260912',
                    'universal/reference-data/20260912',
                    'iso/31073/ed-1/20260912',
                    'iso-iec/11179/-3/ed-4/20260912',
                ]) {
                    const target = join(fixture, 'src', member);
                    await mkdir(join(target, '..'), {recursive: true});
                    await cp(join(repository, 'src', member), target);
                }
                await symlink(join(repository, '.venv'), join(fixture, '.venv'),
                              process.platform === 'win32' ? 'junction' : 'dir');
                for (const relative of ['policy/activation.ttl', 'scripts/ontology_policy/modules.py']) {
                    const inventory = await readOntologyOwnershipInventory(fixture);
                    assert.equal(inventory.modules.length, 5);
                    await inventory.assertUnchanged();
                    await appendFile(join(fixture, relative), '\\n# captured input changed\\n');
                    await assert.rejects(inventory.assertUnchanged(),
                                         /Ownership policy changed during generation/);
                }
                const active = await readOntologyOwnershipInventory(fixture);
                await appendFile(join(fixture, 'src/universal/core/20260912'), '\\n');
                await assert.rejects(active.assertUnchanged(),
                                     /Active artifact changed during generation/);
                await assert.rejects(readOntologyOwnershipInventory(fixture),
                                     /no longer matches the activation record/);
            } finally {
                await rm(fixture, {recursive: true, force: true});
            }
        """
        result = subprocess.run(
            [
                "node",
                "--input-type=module",
                "--eval",
                script,
                OWNERSHIP_BRIDGE.as_uri(),
                str(REPOSITORY_ROOT),
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=60,
        )
        self.assertEqual(result.returncode, 0, result.stderr)


if __name__ == "__main__":
    unittest.main()
