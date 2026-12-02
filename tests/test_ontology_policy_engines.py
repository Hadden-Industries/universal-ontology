"""Cross-engine parity: Apache Jena must agree with pySHACL on rule/focus/path/value/severity.

The second engine is an explicit qualification input. Without
UNIVERSAL_ONTOLOGY_JENA_HOME and UNIVERSAL_ONTOLOGY_JAVA_HOME the tests are
skipped and the skip is a recorded gap, not a pass.
"""

import subprocess
import sys
import unittest
from pathlib import Path

import yaml

REPOSITORY_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPOSITORY_ROOT / "scripts"))
sys.path.insert(0, str(REPOSITORY_ROOT))

from ontology_policy import RunPurpose, validate_sources  # noqa: E402
from ontology_policy.jena import (  # noqa: E402
    JenaRuntime,
    JenaUnavailable,
    comparable,
    validate_with_jena,
)
from ontology_policy.policy import load_policy  # noqa: E402

from tests.test_ontology_policy import (  # noqa: E402
    FIXTURE_AUTHORITIES,
    assert_matches_expected,
    expected,
    fixture_source,
)


def jena_runtime_or_skip(test: unittest.TestCase) -> JenaRuntime:
    try:
        return JenaRuntime.from_environment()
    except JenaUnavailable as exc:
        test.skipTest(f"second engine not provisioned: {exc}")


class CreatedTimestampCrossEngineTest(unittest.TestCase):
    def setUp(self):
        self.runtime = jena_runtime_or_skip(self)
        self.policy = load_policy()

    def test_jena_reproduces_the_independent_expectation(self):
        source = fixture_source("entity-created/created.ttl")
        outcome = validate_with_jena(
            [source],
            RunPurpose.DRAFT,
            self.policy,
            self.runtime,
            authorities_directory=FIXTURE_AUTHORITIES,
        )
        assert_matches_expected(
            self, outcome, expected("entity-created/created.expected.json")
        )

    def test_both_engines_agree_on_rule_focus_path_value_and_severity(self):
        import json

        from tests.test_ontology_policy import FIXTURES, module_from_expectation

        fixtures = ["entity-created/created.owl"]
        fixtures += [
            p.relative_to(FIXTURES).as_posix().replace(".expected.json", ".ttl")
            for p in sorted(FIXTURES.rglob("*.expected.json"))
        ]
        for relative in fixtures:
            with self.subTest(fixture=relative):
                expectation_path = FIXTURES / relative.replace(
                    ".ttl", ".expected.json"
                ).replace(".owl", ".expected.json")
                module = module_from_expectation(
                    json.loads(expectation_path.read_text(encoding="utf-8"))
                )
                source = fixture_source(relative, module)
                pyshacl_outcome = validate_sources(
                    [source],
                    RunPurpose.DRAFT,
                    self.policy,
                    authorities_directory=FIXTURE_AUTHORITIES,
                )
                jena_outcome = validate_with_jena(
                    [source],
                    RunPurpose.DRAFT,
                    self.policy,
                    self.runtime,
                    authorities_directory=FIXTURE_AUTHORITIES,
                )
                self.assertEqual(
                    comparable(pyshacl_outcome.results),
                    comparable(jena_outcome.results),
                )
                self.assertEqual(pyshacl_outcome.conforms, jena_outcome.conforms)
                # Anonymous focus nodes must not be lost: compare their multiplicity per rule.
                for rule in {r.requirement_id for r in pyshacl_outcome.results}:
                    self.assertEqual(
                        sum(
                            1
                            for r in pyshacl_outcome.results
                            if r.requirement_id == rule
                            and r.focus_node.startswith("_:")
                        ),
                        sum(
                            1
                            for r in jena_outcome.results
                            if r.requirement_id == rule
                            and r.focus_node.startswith("_:")
                        ),
                        rule,
                    )

    def test_both_engines_agree_on_the_conditional_modified_obligation(self):
        from tests.test_ontology_entity_changes import ConditionalModifiedTest, graph
        from tests.test_ontology_policy import FIXTURE_MODULE

        current = graph(ConditionalModifiedTest.CURRENT, "current.ttl")
        previous = graph(ConditionalModifiedTest.PREVIOUS, "previous.ttl")
        comparisons = {FIXTURE_MODULE.iri: previous}
        pyshacl_outcome = validate_sources(
            [current],
            RunPurpose.DRAFT,
            self.policy,
            authorities_directory=FIXTURE_AUTHORITIES,
            comparisons=comparisons,
        )
        jena_outcome = validate_with_jena(
            [current],
            RunPurpose.DRAFT,
            self.policy,
            self.runtime,
            authorities_directory=FIXTURE_AUTHORITIES,
            comparisons=comparisons,
        )
        self.assertEqual(
            comparable(pyshacl_outcome.results), comparable(jena_outcome.results)
        )
        self.assertIn("EP-MODIFIED", {r.requirement_id for r in jena_outcome.results})

    def test_runtime_identity_is_the_qualified_jena_and_jdk(self):
        identity = self.runtime.identity()
        workflow = REPOSITORY_ROOT / ".github/workflows/ontology-validation.yml"
        jena_version = yaml.safe_load(workflow.read_text(encoding="utf-8"))["env"][
            "JENA_VERSION"
        ]
        java_version = (
            (REPOSITORY_ROOT / ".java-version").read_text(encoding="utf-8").strip()
        )
        settings = subprocess.run(
            [str(self.runtime.java), "-XshowSettings:properties", "-version"],
            capture_output=True,
            check=True,
        )
        # The property dump can contain paths and names in a local code page.
        runtime_version = next(
            (
                line.partition(b"=")[2].strip().decode("ascii")
                for line in settings.stderr.splitlines()
                if line.lstrip().startswith(b"java.runtime.version =")
            ),
            "",
        )
        self.assertEqual(identity["jena"], jena_version)
        self.assertEqual(runtime_version.removesuffix("-LTS"), java_version)


if __name__ == "__main__":
    unittest.main()
