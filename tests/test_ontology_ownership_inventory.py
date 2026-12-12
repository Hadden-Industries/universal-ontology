"""Exercise the real ownership bridge with the repository's Python environment."""

import ast
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPOSITORY_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPOSITORY_ROOT / "scripts"))
OWNERSHIP_BRIDGE = (
    REPOSITORY_ROOT / "scripts" / "build" / "readOntologyOwnershipInventory.js"
)


class OntologyOwnershipInventoryTests(unittest.TestCase):
    def test_initial_active_capture_stops_at_generation_bound_before_parsing(self):
        from ontology_policy.modules import load_owned_modules
        from rdflib import RDF, RDFS, Graph, Literal, Namespace, URIRef

        core = next(
            module
            for module in load_owned_modules()
            if str(module.ontology_iri).removesuffix("/").endswith("/universal/core")
        )
        uop = Namespace("https://haddenindustries.com/ontology/policy#")
        uoa = Namespace("https://haddenindustries.com/ontology/policy/activation/")
        graph = Graph()
        for triple in (
            (uoa.ActiveSet, RDF.type, uop.ActiveSet),
            (uoa.ActiveSet, uop.module, core.iri),
            (core.iri, RDF.type, uop.OwnedModule),
            (core.iri, RDFS.label, Literal("Core")),
            (core.iri, uop.ontologyIri, core.ontology_iri),
            (core.iri, uop.workingPath, Literal(core.working_path)),
            (core.iri, uop.activeVersionIri, core.active_version_iri),
            (core.iri, uop.activeArtifactPath, Literal(core.active_artifact_path)),
            (core.iri, uop.activeContentDigest, Literal(core.active_content_digest)),
        ):
            graph.add(triple)
        for namespace in core.owned_namespaces:
            graph.add((core.iri, uop.ownedNamespace, URIRef(namespace)))
        with tempfile.TemporaryDirectory(prefix="uo-initial-capture-") as temporary:
            root = Path(temporary)
            shutil.copytree(
                REPOSITORY_ROOT / "scripts/ontology_policy",
                root / "scripts/ontology_policy",
                ignore=shutil.ignore_patterns("__pycache__"),
            )
            shutil.copy2(
                REPOSITORY_ROOT / "scripts/ontology_run_purpose.py",
                root / "scripts/ontology_run_purpose.py",
            )
            (root / "policy").mkdir()
            (root / "policy/activation.ttl").write_text(
                graph.serialize(format="turtle"), encoding="utf-8"
            )
            active = root / core.active_artifact_path
            active.parent.mkdir(parents=True)
            shutil.copy2(REPOSITORY_ROOT / core.active_artifact_path, active)
            # Observe the real Python capture; replace no parsing or admission decision.
            observer = """
import json as _probe_json
_probe_root = Path(__file__).resolve().parents[2]
_probe_open = Path.open
_probe_parse = parse_module_bytes
class _CaptureReader:
    def __init__(self, stream): self.stream = stream
    def __enter__(self): return self
    def __exit__(self, *error): self.stream.close()
    def read(self, size=-1):
        raw = self.stream.read(size)
        with _probe_open(_probe_root / 'read-log.jsonl', 'a', encoding='utf-8') as log:
            log.write(_probe_json.dumps({'requested':size,'observed':len(raw)}) + '\\n')
        return raw
def _observe_capture(path, mode='r', *args, **kwargs):
    stream = _probe_open(path, mode, *args, **kwargs)
    return _CaptureReader(stream) if mode == 'rb' and '/src/universal/core/' in path.as_posix() else stream
def parse_module_bytes(*args, **kwargs):
    (_probe_root / 'parser-called').write_text('yes')
    return _probe_parse(*args, **kwargs)
Path.open = _observe_capture
"""
            with (root / "scripts/ontology_policy/snapshots.py").open(
                "a", encoding="utf-8"
            ) as handle:
                handle.write(observer)
            script = """
const fs = await import('node:fs/promises');
const { join } = await import('node:path');
const assert = (await import('node:assert/strict')).default;
const { readOntologyOwnershipInventory } = await import(process.argv[1]);
const [repository,fixture,activePath] = process.argv.slice(2);
await fs.symlink(join(repository,'.venv'),join(fixture,'.venv'),process.platform==='win32'?'junction':'dir');
const normal = await readOntologyOwnershipInventory(fixture);
assert.equal(normal.modules.length,1);
await normal.assertUnchanged();
assert.equal(await fs.readFile(join(fixture,'parser-called'),'utf8'),'yes');
await fs.unlink(join(fixture,'parser-called'));
await fs.writeFile(join(fixture,'read-log.jsonl'),'');
const maximum = 8*1024*1024;
await fs.truncate(join(fixture,activePath),maximum+4096);
let failure;
try { await readOntologyOwnershipInventory(fixture); } catch(error) { failure=error; }
assert(failure);
const reads=(await fs.readFile(join(fixture,'read-log.jsonl'),'utf8')).trim().split('\\n').map(line=>JSON.parse(line));
assert.deepEqual(reads,[{requested:maximum+1,observed:maximum+1}]);
await assert.rejects(fs.stat(join(fixture,'parser-called')),error=>error.code==='ENOENT');
assert.match(String(failure),/exceeds the maximum of 8388608 bytes/);
"""
            result = subprocess.run(
                [
                    "node",
                    "--input-type=module",
                    "--eval",
                    script,
                    OWNERSHIP_BRIDGE.as_uri(),
                    str(REPOSITORY_ROOT),
                    str(root),
                    core.active_artifact_path,
                ],
                capture_output=True,
                text=True,
                encoding="utf-8",
                timeout=40,
            )
            self.assertEqual(result.returncode, 0, result.stderr)

    def test_active_rechecks_are_bounded_and_preserve_the_public_projection(self):
        # This real Node -> Python integration belongs to the Node-backed
        # Python family, whose CI job provisions the repository environment.
        script = """
            import fileSystem from 'node:fs';
            import { syncBuiltinESMExports } from 'node:module';
            import { cp, mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
            import { dirname, join } from 'node:path';
            import assert from 'node:assert/strict';
            const repository = process.argv[2];
            const root = process.argv[3];
            let observedPath;
            let observedBytes = 0;
            const originalReadStream = fileSystem.createReadStream;
            fileSystem.createReadStream = (path, options) => {
                const stream = originalReadStream(path, options);
                if (path !== observedPath) return stream;
                return { async *[Symbol.asyncIterator]() {
                    for await (const chunk of stream) {
                        observedBytes += chunk.byteLength;
                        yield chunk;
                    }
                }};
            };
            syncBuiltinESMExports();
            const { readOntologyOwnershipInventory } = await import(process.argv[1]);
            await mkdir(join(root, 'scripts'));
            await mkdir(join(root, 'policy'));
            await cp(join(repository, 'scripts/ontology_policy'),
                     join(root, 'scripts/ontology_policy'), {recursive: true});
            await cp(join(repository, 'scripts/ontology_run_purpose.py'),
                     join(root, 'scripts/ontology_run_purpose.py'));
            await cp(join(repository, 'policy/activation.ttl'), join(root, 'policy/activation.ttl'));
            for (const relativePath of [
                'src/universal/core/20260912', 'src/universal/extended/20260912',
                'src/universal/reference-data/20260912', 'src/iso/31073/ed-1/20260912',
                'src/iso-iec/11179/-3/ed-4/20260912',
            ]) {
                await mkdir(dirname(join(root, relativePath)), {recursive: true});
                await cp(join(repository, relativePath), join(root, relativePath));
            }
            await symlink(join(repository, '.venv'), join(root, '.venv'),
                          process.platform === 'win32' ? 'junction' : 'dir');
            const inventory = await readOntologyOwnershipInventory(root);
            await inventory.assertUnchanged();
            const active = inventory.modules.find(module => module.workingPath === 'core/universal-core.owl');
            assert.ok(active);
            assert.deepEqual(Object.keys(active).sort(), [
                'activeArtifactPath', 'activeContentDigest', 'ontologyIri', 'ownedNamespaces', 'workingPath',
            ]);
            observedPath = join(root, active.activeArtifactPath);
            const captured = await readFile(observedPath);
            assert.ok(captured.byteLength < 32 * 1024 * 1024);
            await writeFile(observedPath, Buffer.alloc(32 * 1024 * 1024, 0x20));
            assert.equal((await stat(observedPath)).size, 32 * 1024 * 1024);
            await assert.rejects(inventory.assertUnchanged(), /Active artifact changed during generation/);
            assert.ok(observedBytes <= captured.byteLength + 1,
                      `Consumed ${observedBytes} bytes; captured bound is ${captured.byteLength + 1}`);
            await writeFile(observedPath, captured.subarray(0, -1));
            await assert.rejects(inventory.assertUnchanged(), /Active artifact changed during generation/);
            const sameLengthMutation = Buffer.from(captured);
            sameLengthMutation[0] = (sameLengthMutation[0] + 1) % 256;
            await writeFile(observedPath, sameLengthMutation);
            await assert.rejects(inventory.assertUnchanged(), /Active artifact changed during generation/);
        """
        with tempfile.TemporaryDirectory(prefix="uo-bounded-ownership-") as directory:
            result = subprocess.run(
                [
                    "node",
                    "--input-type=module",
                    "--eval",
                    script,
                    OWNERSHIP_BRIDGE.as_uri(),
                    str(REPOSITORY_ROOT),
                    directory,
                ],
                capture_output=True,
                text=True,
                encoding="utf-8",
                timeout=40,
            )
        self.assertEqual(result.returncode, 0, result.stderr)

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
