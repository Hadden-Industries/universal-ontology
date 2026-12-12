"""Cross-engine parity: Apache Jena must agree with pySHACL on rule/focus/path/value/severity.

The second engine is an explicit qualification input. Without
UNIVERSAL_ONTOLOGY_JENA_HOME and UNIVERSAL_ONTOLOGY_JAVA_HOME the tests are
skipped and the skip is a recorded gap, not a pass.
"""

import subprocess
import sys
import unittest
from dataclasses import replace
from pathlib import Path
from unittest.mock import patch

import pyshacl
import yaml
from rdflib import Graph, URIRef

REPOSITORY_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPOSITORY_ROOT / "scripts"))
sys.path.insert(0, str(REPOSITORY_ROOT))

from ontology_policy import RunPurpose, validate_sources  # noqa: E402
from ontology_policy.context import build_validation_graph  # noqa: E402
from ontology_policy.jena import (  # noqa: E402
    JenaRuntime,
    JenaUnavailable,
    comparable,
    validate_with_jena,
)
from ontology_policy.namespaces import UOC  # noqa: E402
from ontology_policy.policy import load_policy  # noqa: E402
from ontology_policy.reports import extract_results  # noqa: E402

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


def deletion_fact_probe():
    """Test-only obligation that exposes deletion facts to each native engine."""
    return Graph().parse(
        data="""
@prefix sh: <http://www.w3.org/ns/shacl#>.
@prefix uoc: <https://haddenindustries.com/ontology/policy/context#>.
@prefix uop: <https://haddenindustries.com/ontology/policy#>.
<urn:test:deletion-fact> a sh:NodeShape; sh:targetSubjectsOf uoc:refersToDeleted;
    uop:requirementId "TEST-DELETION-FACT";
    sh:property <urn:test:deletion-fact-property>.
<urn:test:deletion-fact-property> a sh:PropertyShape;
    sh:path uoc:refersToDeleted; sh:maxCount 0.
""",
        format="turtle",
    )


class CrossModuleDeletionInputSerializationTest(unittest.TestCase):
    def test_deletion_probe_retains_requirement_identity_after_native_report_round_trip(
        self,
    ):
        from tests.test_ontology_cross_module_deletions import (
            SURVIVORS,
            corpus,
            result_pairs,
        )

        sources, comparisons = corpus()
        data, _ = build_validation_graph(sources, RunPurpose.CRITICAL_FIX, comparisons)
        probe = deletion_fact_probe()
        policy = replace(load_policy(), rules=probe)
        conforms, report, _ = pyshacl.validate(
            data, shacl_graph=probe, advanced=True, inference="none"
        )
        self.assertFalse(conforms)
        expected = {("TEST-DELETION-FACT", focus) for focus in SURVIVORS}
        self.assertEqual(result_pairs(extract_results(report, policy)), expected)
        native_report = Graph().parse(
            data=report.serialize(format="turtle"), format="turtle"
        )
        self.assertEqual(result_pairs(extract_results(native_report, policy)), expected)

    def test_jena_receives_exact_independently_expected_referrer_pairs(self):
        from tests.test_ontology_cross_module_deletions import (
            DELETED,
            SURVIVORS,
            corpus,
        )

        sources, comparisons = corpus()
        captured = []

        def capture_native_input(arguments, **_kwargs):
            data = Graph().parse(
                arguments[arguments.index("--data") + 1], format="turtle"
            )
            captured.append(set(data.subject_objects(UOC.refersToDeleted)))
            return subprocess.CompletedProcess(
                arguments,
                0,
                "@prefix sh: <http://www.w3.org/ns/shacl#>. [] a sh:ValidationReport; sh:conforms true.",
                "",
            )

        # Substitute only the unavailable Java process; context construction,
        # Turtle serialization and the exact native input URI remain real.
        with patch(
            "ontology_policy.jena.subprocess.run", side_effect=capture_native_input
        ):
            validate_with_jena(
                sources,
                RunPurpose.CRITICAL_FIX,
                load_policy(),
                JenaRuntime(Path("unused-jena"), Path("unused-java")),
                authorities_directory=FIXTURE_AUTHORITIES,
                comparisons=comparisons,
            )
        self.assertEqual(captured, [{(URIRef(focus), DELETED) for focus in SURVIVORS}])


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

    def test_both_engines_receive_observable_cross_module_deletion_facts(self):
        from tests.test_ontology_cross_module_deletions import (
            DELETED,
            EXPECTED_SURVIVORS,
            SURVIVORS,
            corpus,
            result_pairs,
        )

        sources, comparisons = corpus()
        # A test-only obligation makes deletion facts visible to both engines;
        # production rules need not acquire an artificial assertion obligation.
        probe = deletion_fact_probe()
        policy = replace(self.policy, rules=self.policy.rules + probe)
        native = validate_sources(
            sources,
            RunPurpose.CRITICAL_FIX,
            policy,
            authorities_directory=FIXTURE_AUTHORITIES,
            comparisons=comparisons,
            scope_reference="approved:cross-module-deletion",
        )
        jena = validate_with_jena(
            sources,
            RunPurpose.CRITICAL_FIX,
            policy,
            self.runtime,
            authorities_directory=FIXTURE_AUTHORITIES,
            comparisons=comparisons,
        )
        self.assertEqual(
            comparable(extract_results(native.results_graph, policy)),
            comparable(jena.results),
        )
        probe_pairs = {("TEST-DELETION-FACT", focus) for focus in SURVIVORS}
        self.assertEqual(result_pairs(native.results), EXPECTED_SURVIVORS | probe_pairs)
        self.assertTrue(probe_pairs <= result_pairs(jena.results))
        data, _ = build_validation_graph(sources, RunPurpose.CRITICAL_FIX, comparisons)
        self.assertEqual(
            set(data.subject_objects(UOC.refersToDeleted)),
            {(URIRef(focus), DELETED) for focus in SURVIVORS},
        )
        data.remove((None, UOC.refersToDeleted, None))
        conforms, _, _ = pyshacl.validate(
            data, shacl_graph=probe, advanced=True, inference="none"
        )
        self.assertTrue(
            conforms, "probe must stop firing when deletion facts are removed"
        )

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
