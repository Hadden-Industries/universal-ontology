"""Verify the current publication CLI with real native full-ontology evidence."""

import hashlib
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPOSITORY = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPOSITORY / "scripts"))

from ontology_policy.authorities import authority_identities  # noqa: E402
from ontology_policy.policy import load_policy  # noqa: E402
from ontology_policy.reports import lock_identity  # noqa: E402
from ontology_policy.validation import required_authorities  # noqa: E402

PUBLIC = "https://haddenindustries.com/ontology/"
MODULE = "https://haddenindustries.com/ontology/policy/activation/core"
ACTIVE = "universal/core/20260912"
DEPENDENCY = "iso/example/20260912"


def ontology(path: str, imports: str = "") -> bytes:
    family = path.rsplit("/", 1)[0]
    return f"""<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"
        xmlns:owl="http://www.w3.org/2002/07/owl#">
      <owl:Ontology rdf:about="{PUBLIC}{family}/">
        <owl:versionIRI rdf:resource="{PUBLIC}{path}"/>
        {imports}
      </owl:Ontology>
      <owl:Class rdf:about="{PUBLIC}{path}#Class"/>
    </rdf:RDF>""".encode()


def put(path: Path, content: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(content)


class WebsitePublicationCliTest(unittest.TestCase):
    def test_native_gate_refuses_corrupt_forbidden_and_stale_outputs(self):
        node = shutil.which("node")
        self.assertIsNotNone(node, "Website publication tests require Node.")
        runtime = REPOSITORY / ".sdlc/runtime"
        runtime.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(
            prefix="website-publication-cli-", dir=runtime
        ) as directory:
            fixture = Path(directory).resolve()
            source = fixture / "source"
            output = fixture / "candidate" / "dist"
            reports = fixture / "private" / "reports"
            shutil.copytree(
                REPOSITORY / "scripts",
                source / "scripts",
                ignore=shutil.ignore_patterns("__pycache__"),
            )
            shutil.copytree(REPOSITORY / "policy", source / "policy")
            for name in (
                "package.json",
                "package-lock.json",
                "requirements.lock.txt",
                "vite.config.mjs",
                "docs/import-closure/contract.v1.json",
                "src/ontologyCsv.js",
                "src/ontologyViewModel.js",
            ):
                put(source / name, (REPOSITORY / name).read_bytes())

            active = ontology(
                ACTIVE, f'<owl:imports rdf:resource="{PUBLIC}{DEPENDENCY}"/>'
            )
            for root in (source / "src", output):
                put(root / ACTIVE, active)
                put(root / DEPENDENCY, ontology(DEPENDENCY))
            policy_directory = source / "policy"
            (policy_directory / "activation.ttl").write_text(
                f"""
                @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
                @prefix uop: <https://haddenindustries.com/ontology/policy#> .
                @prefix uoa: <https://haddenindustries.com/ontology/policy/activation/> .
                uoa:ActiveSet a uop:ActiveSet ; uop:module <{MODULE}> .
                <{MODULE}> a uop:OwnedModule ;
                    rdfs:label "Fixture module" ;
                    uop:ontologyIri <{PUBLIC}universal/core/> ;
                    uop:ownedNamespace <{PUBLIC}universal/core/> ;
                    uop:workingPath "core/universal-core.owl" ;
                    uop:activeArtifactPath "src/{ACTIVE}" ;
                    uop:activeVersionIri <{PUBLIC}{ACTIVE}> ;
                    uop:activeContentDigest "sha256:{hashlib.sha256(active).hexdigest()}" .
                """,
                encoding="utf-8",
            )
            policy = load_policy(policy_directory)
            qualification = {
                "receiptVersion": 1,
                "purpose": "latest-active",
                "qualifies": True,
                "policyIdentity": policy.identity,
                "lockIdentity": lock_identity(source),
                "modules": [
                    {
                        "module": MODULE,
                        "locator": f"src/{ACTIVE}",
                        "digest": "sha256:" + hashlib.sha256(active).hexdigest(),
                    }
                ],
                "authorities": [
                    {"name": name, "digest": digest}
                    for name, digest in authority_identities(
                        policy_directory / "authorities", required_authorities(policy)
                    )
                ],
            }
            put(
                reports / "qualification-receipt.json",
                json.dumps(qualification).encode("utf-8"),
            )

            generator = source / "generate-test-candidate.mjs"
            generator.write_text(
                """
                import { createFullVersions } from "./scripts/createFullVersions.js";
                const [repositoryDirectory, outputDirectory, reportDirectory] = process.argv.slice(2);
                await createFullVersions({ repositoryDirectory, outputDirectory, reportDirectory });
                """,
                encoding="utf-8",
            )
            generated = subprocess.run(
                [
                    node,
                    str(generator),
                    str(source),
                    str(output),
                    str(reports),
                ],
                cwd=source,
                capture_output=True,
                text=True,
                encoding="utf-8",
                timeout=60,
                check=False,
            )
            self.assertEqual(generated.returncode, 0, generated.stderr)

            def gate():
                return subprocess.run(
                    [
                        sys.executable,
                        "-B",
                        "-X",
                        "utf8",
                        str(source / "scripts/check_website_publication.py"),
                        "--repository",
                        str(source),
                        "--output",
                        str(output),
                        "--reports",
                        str(reports),
                        "--node",
                        node,
                    ],
                    cwd=source,
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    timeout=60,
                    check=False,
                )

            passed = gate()
            self.assertEqual(passed.returncode, 0, passed.stderr)
            self.assertEqual(
                json.loads(passed.stdout),
                {
                    "receipt_purpose": "latest-active",
                    "bound_artifacts": [f"src/{ACTIVE}"],
                    "policy_identity": policy.identity,
                },
            )

            manifest = source / "package.json"
            changed_selector = json.loads(manifest.read_text(encoding="utf-8"))
            changed_selector["devDependencies"]["owlapi"] = (
                "git+https://github.com/Hadden-Industries/owlapi.git#" + "0" * 40
            )
            forbidden = output / f"{DEPENDENCY}-full"
            for path, invalid, diagnostic in (
                (
                    output / f"{ACTIVE}-full.jsonld",
                    b"corrupt",
                    f"Full ontology output changed: {ACTIVE}-full.jsonld",
                ),
                (
                    forbidden,
                    b"unknown stale output",
                    f"Forbidden no-import full ontology output: {forbidden}",
                ),
                (
                    manifest,
                    json.dumps(changed_selector).encode("utf-8"),
                    "Full ontology producer changed",
                ),
            ):
                with self.subTest(path=path):
                    original = path.read_bytes() if path.exists() else None
                    path.write_bytes(invalid)
                    try:
                        refused = gate()
                        self.assertNotEqual(refused.returncode, 0, refused.stdout)
                        self.assertEqual(refused.stdout, "")
                        self.assertIn("Full ontology build refused:", refused.stderr)
                        self.assertIn(diagnostic, refused.stderr)
                    finally:
                        if original is None:
                            path.unlink()
                        else:
                            path.write_bytes(original)
