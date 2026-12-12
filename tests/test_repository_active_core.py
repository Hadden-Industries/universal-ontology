"""Verify that the Node-only launch locator agrees with the policy registry."""

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPOSITORY = Path(__file__).resolve().parents[1]
LOCATOR = REPOSITORY / "scripts/build/readRepositoryActiveCore.js"
CORE = "https://haddenindustries.com/ontology/universal/core"
sys.path.insert(0, str(REPOSITORY / "scripts"))

from ontology_policy.modules import PolicyDefinitionError, load_owned_modules  # noqa: E402


def node_locator(repository: Path) -> subprocess.CompletedProcess:
    return subprocess.run(
        [
            "node",
            "--input-type=module",
            "--eval",
            """
const { readRepositoryActiveCore } = await import(process.argv[1]);
process.stdout.write(JSON.stringify(await readRepositoryActiveCore(process.argv[2])));
""",
            LOCATOR.as_uri(),
            str(repository),
        ],
        cwd=REPOSITORY,
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=30,
    )


class ActiveCoreParityTest(unittest.TestCase):
    def assert_same_selection(self, root: Path) -> None:
        module = next(
            module
            for module in load_owned_modules(root / "policy")
            if str(module.ontology_iri).removesuffix("/") == CORE
        )
        observed = node_locator(root)
        self.assertEqual(observed.returncode, 0, observed.stderr)
        self.assertEqual(
            json.loads(observed.stdout),
            {
                "relativePath": module.active_artifact_path,
                "activeVersionIri": str(module.active_version_iri),
                "digest": module.active_content_digest,
            },
        )

    def test_selects_current_core_with_the_policy_authority(self):
        self.assert_same_selection(REPOSITORY)

    def test_active_coordinates_and_refusals_are_consistent(self):
        activation = (REPOSITORY / "policy/activation.ttl").read_text(encoding="utf-8")
        advanced = activation.replace(
            "<" + CORE + "/20260912>", "<" + CORE + "/20260913/>"
        ).replace('"src/universal/core/20260912"', '"src/universal/core/20260913"')
        with tempfile.TemporaryDirectory(prefix="uo-active-core-parity-") as directory:
            fixture = Path(directory)
            policy = fixture / "policy"
            policy.mkdir()
            record = policy / "activation.ttl"
            record.write_text(advanced, encoding="utf-8")
            self.assert_same_selection(fixture)
            for malformed in (
                advanced.replace("uop:module uoa:core , ", "uop:module ", 1),
                advanced.replace(
                    '"src/universal/core/20260913"', '"src/universal/core/../20260913"'
                ),
                advanced.replace(CORE + "/20260913/", CORE + "/20260912"),
            ):
                with self.subTest(malformed=malformed[:50]):
                    self.assertNotEqual(malformed, advanced)
                    record.write_text(malformed, encoding="utf-8")
                    with self.assertRaises(PolicyDefinitionError):
                        load_owned_modules(policy)
                    self.assertNotEqual(node_locator(fixture).returncode, 0)
