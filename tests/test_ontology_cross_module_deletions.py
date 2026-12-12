"""SLICE-004: scoped fixes retain survivors of deletions in another module."""

import io
import json
import sys
import tempfile
import unittest
from dataclasses import replace
from pathlib import Path
from unittest.mock import patch

from rdflib import OWL, RDF, BNode, Graph, URIRef

REPOSITORY_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPOSITORY_ROOT / "scripts"))

from ontology_policy import RunPurpose, validate_sources  # noqa: E402
from ontology_policy.changes import rooted_closure  # noqa: E402
from ontology_policy.cli import run_policy_validation  # noqa: E402
from ontology_policy.context import ContextError, build_validation_graph  # noqa: E402
from ontology_policy.modules import OwnedModule  # noqa: E402
from ontology_policy.namespaces import UOC  # noqa: E402
from ontology_policy.policy import load_policy  # noqa: E402
from ontology_policy.reports import extract_results  # noqa: E402
from ontology_policy.snapshots import parse_module_bytes  # noqa: E402

from tests.test_ontology_policy import FIXTURE_AUTHORITIES  # noqa: E402

BASE = "https://example.org/cross-module/"
CORE = BASE + "core/"
EXTENDED = BASE + "extended/"
DELETED = URIRef(CORE + "Deleted")
SURVIVORS = {EXTENDED + name for name in ("Direct", "Nested", "AlsoNested")}
# These independently selected obligations require metadata absent from the
# deliberately bare classes. Their PascalCase names are valid; no modified
# obligation applies because the complete Extended graph is unchanged.
MISSING_CLASS_METADATA = {
    "EP-ENTITY-UUID",
    "EP-ENTITY-CREATOR",
    "EP-ENTITY-CREATED",
    "EP-LABEL",
    "EP-PREFLABEL-LANGUAGE",
    "EP-PREFLABEL-IRI",
    "EP-DEFINITION",
}
EXPECTED_SURVIVORS = {
    (rule, focus) for rule in MISSING_CLASS_METADATA for focus in SURVIVORS
}
PREFIXES = f"""
@prefix core: <{CORE}> .
@prefix ext: <{EXTENDED}> .
@prefix owl: <http://www.w3.org/2002/07/owl#> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix schema: <http://schema.org/> .
"""


def module(name, namespace):
    return OwnedModule(
        iri=URIRef(BASE + "module/" + name),
        label=name,
        ontology_iri=URIRef(namespace),
        owned_namespaces=(namespace,),
        working_path=f"{name}.ttl",
        active_version_iri=None,
        active_artifact_path=None,
    )


CORE_MODULE = module("core", CORE)
EXTENDED_MODULE = module("extended", EXTENDED)


def source(owner, body, locator):
    header = f"""<{owner.ontology_iri}> a owl:Ontology ;
        owl:versionIRI <{owner.ontology_iri}20260101> ;
        owl:versionInfo "2026-01-01" .
"""
    return parse_module_bytes(
        owner, locator, (PREFIXES + header + body).encode(), "turtle"
    )


def corpus():
    retained = "core:Retained a owl:Class .\n"
    current_core = source(CORE_MODULE, retained, "current-core.ttl")
    previous_core = source(
        CORE_MODULE,
        retained + "core:Deleted a owl:Class ; rdfs:subClassOf core:Retained .\n",
        "previous-core.ttl",
    )
    extended = source(
        EXTENDED_MODULE,
        """
ext:Direct a owl:Class ; rdfs:subClassOf core:Deleted .
ext:Nested a owl:Class ; rdfs:subClassOf _:shared .
ext:AlsoNested a owl:Class ; owl:equivalentClass _:shared .
_:shared a owl:Restriction ; owl:onProperty <https://foreign.example/property> ;
    owl:someValuesFrom _:inner .
_:inner owl:unionOf ( core:Deleted core:Retained ) ; ext:cycle _:shared .
ext:Unrelated a owl:Class .
<https://example.org/cross-module/extended-foreign/Support> a owl:Class ;
    rdfs:subClassOf core:Deleted .
""",
        "current-extended.ttl",
    )
    # Different physical bytes and blank-node labels preserve graph identity.
    previous_extended = parse_module_bytes(
        EXTENDED_MODULE,
        "previous-extended.ttl",
        extended.raw.replace(b"_:shared", b"_:renamed") + b"\n# reserialized\n",
        "turtle",
    )
    return [current_core, extended], {
        CORE_MODULE.iri: previous_core,
        EXTENDED_MODULE.iri: previous_extended,
    }


def result_pairs(results):
    return {(result.requirement_id, result.focus_node) for result in results}


class ScanCountingGraph(Graph):
    """Count complete source scans independently of indexed RDFLib lookups."""

    def __init__(self):
        super().__init__()
        self.full_scans = 0

    def triples(self, pattern):
        if pattern == (None, None, None):
            self.full_scans += 1
        yield from super().triples(pattern)


def count_source_scans(item):
    graph = ScanCountingGraph()
    graph += item.graph
    return replace(item, graph=graph)


class CrossModuleDeletionTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.policy = load_policy()

    def setUp(self):
        self.sources, self.comparisons = corpus()

    def validate(self, purpose=RunPurpose.CRITICAL_FIX, **kwargs):
        return validate_sources(
            self.sources,
            purpose,
            self.policy,
            authorities_directory=FIXTURE_AUTHORITIES,
            comparisons=kwargs.pop("comparisons", self.comparisons),
            **(
                {"scope_reference": "approved:cross-module-deletion"}
                if purpose == RunPurpose.CRITICAL_FIX
                else {}
            ),
            **kwargs,
        )

    def test_reference_asserted_outside_owning_document_keeps_original_owner(self):
        retained = URIRef(CORE + "Retained")
        raw = self.sources[1].raw + b"core:Retained rdfs:subClassOf core:Deleted .\n"
        self.sources[1] = parse_module_bytes(
            EXTENDED_MODULE, "external-reference.ttl", raw, "turtle"
        )
        self.comparisons[EXTENDED_MODULE.iri] = self.sources[1]
        _, context = build_validation_graph(
            self.sources, RunPurpose.CRITICAL_FIX, self.comparisons
        )
        self.assertIn((retained, UOC.ownedBy, CORE_MODULE.iri), context)
        self.assertNotIn((retained, UOC.ownedBy, EXTENDED_MODULE.iri), context)
        self.assertIn((retained, UOC.refersToDeleted, DELETED), context)
        outcome = self.validate()
        self.assertEqual(
            result_pairs(outcome.results),
            EXPECTED_SURVIVORS
            | {(rule, str(retained)) for rule in MISSING_CLASS_METADATA},
        )

    def test_named_axiom_reference_in_another_document_reaches_its_attached_owner(self):
        owner = URIRef(EXTENDED + "Unrelated")
        raw = (
            self.sources[1].raw
            + b"""
ext:FirstAxiom a owl:Axiom ; owl:annotatedSource ext:Unrelated ;
    owl:annotatedProperty rdfs:label ; owl:annotatedTarget "first" .
"""
        )
        self.sources[1] = parse_module_bytes(
            EXTENDED_MODULE, "named-axiom.ttl", raw, "turtle"
        )
        self.comparisons[EXTENDED_MODULE.iri] = self.sources[1]

        def add_reference(item):
            return parse_module_bytes(
                CORE_MODULE,
                item.locator,
                item.raw + b"ext:FirstAxiom rdfs:seeAlso core:Deleted .",
                "turtle",
            )

        self.sources[0] = add_reference(self.sources[0])
        self.comparisons[CORE_MODULE.iri] = add_reference(
            self.comparisons[CORE_MODULE.iri]
        )
        union = Graph()
        for current in self.sources:
            union += current.graph
        self.assertIn(DELETED, set(rooted_closure(union, owner).objects()))
        _, context = build_validation_graph(
            self.sources, RunPurpose.CRITICAL_FIX, self.comparisons
        )
        self.assertIn((owner, UOC.ownedBy, EXTENDED_MODULE.iri), context)
        self.assertIn((owner, UOC.refersToDeleted, DELETED), context)
        outcome = self.validate()
        self.assertEqual(
            {
                rule
                for rule, focus in result_pairs(outcome.results)
                if focus == str(owner)
            },
            MISSING_CLASS_METADATA,
        )

    def test_annotated_source_step_is_terminal_without_losing_direct_reference(self):
        owner = URIRef(EXTENDED + "Unrelated")
        raw = (
            self.sources[1].raw
            + b"""
ext:FirstAxiom a owl:Axiom ; owl:annotatedSource ext:Unrelated ;
    owl:annotatedProperty rdfs:label ; owl:annotatedTarget "first" .
ext:SecondAxiom a owl:Axiom ; owl:annotatedSource ext:FirstAxiom ;
    owl:annotatedProperty rdfs:seeAlso ; owl:annotatedTarget core:Deleted .
"""
        )
        for direct in (False, True):
            with self.subTest(direct=direct):
                content = raw + (
                    b"ext:Unrelated rdfs:seeAlso core:Deleted ." if direct else b""
                )
                current = parse_module_bytes(
                    EXTENDED_MODULE, "nested-axiom.ttl", content, "turtle"
                )
                self.sources[1] = current
                self.comparisons[EXTENDED_MODULE.iri] = current
                closure = rooted_closure(current.graph, owner)
                self.assertEqual(
                    any(obj == DELETED for obj in closure.objects()), direct
                )
                _, context = build_validation_graph(
                    self.sources, RunPurpose.CRITICAL_FIX, self.comparisons
                )
                self.assertIn(
                    (URIRef(EXTENDED + "FirstAxiom"), UOC.refersToDeleted, DELETED),
                    context,
                )
                self.assertEqual(
                    (owner, UOC.refersToDeleted, DELETED) in context, direct
                )
                self.assertEqual(
                    any(
                        focus == str(owner)
                        for _rule, focus in result_pairs(self.validate().results)
                    ),
                    direct,
                )

    def test_cross_document_named_axiom_retains_its_owned_anonymous_terminal_source(
        self,
    ):
        core_body = """
core:Retained a owl:Class .
ext:Outer rdfs:seeAlso core:Deleted .
ext:UnownedOuter rdfs:seeAlso core:Deleted .
_:inner a owl:Axiom ; owl:annotatedSource <https://foreign.example/Subject> ;
    rdfs:seeAlso core:Deleted ; schema:position "unowned Core blank" .
"""
        current_core = source(CORE_MODULE, core_body, "cross-axiom-core.ttl")
        previous_core = source(
            CORE_MODULE, core_body + "core:Deleted a owl:Class .", "previous-core.ttl"
        )
        extended = source(
            EXTENDED_MODULE,
            """
ext:Unrelated a owl:Class .
_:inner a owl:Axiom ; owl:annotatedSource ext:Unrelated ;
    schema:position "owned invalid position" .
ext:Outer a owl:Axiom ; owl:annotatedSource _:inner .
_:unowned a owl:Axiom ; owl:annotatedSource <https://foreign.example/Subject> ;
    schema:position "unowned Extended blank" .
ext:UnownedOuter a owl:Axiom ; owl:annotatedSource _:unowned .
""",
            "cross-axiom-extended.ttl",
        )
        inner = extended.graph.value(URIRef(EXTENDED + "Outer"), OWL.annotatedSource)
        unowned = extended.graph.value(
            URIRef(EXTENDED + "UnownedOuter"), OWL.annotatedSource
        )
        core_blank = next(
            current_core.graph.subjects(
                OWL.annotatedSource, URIRef("https://foreign.example/Subject")
            )
        )
        self.assertIsInstance(inner, BNode)
        self.assertNotEqual(
            core_blank,
            inner,
            "identical local labels in different documents remain independent",
        )
        self.comparisons = {
            CORE_MODULE.iri: previous_core,
            EXTENDED_MODULE.iri: extended,
        }
        for reverse in (False, True):
            with self.subTest(reverse=reverse):
                self.sources = (
                    [extended, current_core] if reverse else [current_core, extended]
                )
                outcome = self.validate()
                self.assertIn(
                    ("EP-AXIOM-POSITION", inner.n3()),
                    result_pairs(extract_results(outcome.results_graph, self.policy)),
                )
                self.assertEqual(outcome.status, 1)
                self.assertEqual(
                    result_pairs(outcome.results), {("EP-AXIOM-POSITION", inner.n3())}
                )
                self.assertFalse(outcome.qualifies)
                _, context = build_validation_graph(
                    self.sources, RunPurpose.CRITICAL_FIX, self.comparisons
                )
                self.assertIn((inner, UOC.ownedBy, EXTENDED_MODULE.iri), context)
                self.assertIn((inner, UOC.refersToDeleted, DELETED), context)
                for unrelated in (core_blank, unowned, URIRef(EXTENDED + "Unrelated")):
                    self.assertNotIn((unrelated, UOC.refersToDeleted, DELETED), context)

    def test_scoped_run_retains_exact_survivors_and_native_report_in_both_module_orders(
        self,
    ):
        for reverse in (False, True):
            with self.subTest(reverse=reverse):
                if reverse:
                    self.sources.reverse()
                data, context = build_validation_graph(
                    self.sources, RunPurpose.CRITICAL_FIX, self.comparisons
                )
                self.assertNotIn((DELETED, RDF.type, OWL.Class), data)
                self.assertIn((URIRef(CORE + "Retained"), RDF.type, OWL.Class), data)
                self.assertEqual(
                    set(context.subjects(UOC.refersToDeleted, DELETED)),
                    {URIRef(focus) for focus in SURVIVORS},
                )
                for focus in SURVIVORS:
                    self.assertEqual(
                        context.value(URIRef(focus), UOC.changeKind), UOC.Unchanged
                    )
                    self.assertEqual(
                        context.value(URIRef(focus), UOC.ownedBy), EXTENDED_MODULE.iri
                    )
                self.assertEqual(
                    context.value(URIRef(CORE + "Retained"), UOC.changeKind),
                    UOC.Unchanged,
                )
                outcome = self.validate()
                self.assertEqual(result_pairs(outcome.results), EXPECTED_SURVIVORS)
                self.assertEqual(outcome.status, 1)
                self.assertFalse(outcome.qualifies)
                self.assertNotIn(
                    "EP-MODIFIED", {r.requirement_id for r in outcome.results}
                )
                # Filtering only affects the summary. Native SHACL evidence
                # still includes unrelated historical defects and the controls.
                native = result_pairs(
                    extract_results(outcome.results_graph, self.policy)
                )
                self.assertIn(("EP-LABEL", EXTENDED + "Unrelated"), native)
                self.assertIn(("EP-LABEL", CORE + "Retained"), native)
                self.assertTrue(EXPECTED_SURVIVORS <= native)

    def test_draft_keeps_static_full_set_results(self):
        outcome = self.validate(RunPurpose.DRAFT)
        expected = {
            (rule, focus)
            for rule in MISSING_CLASS_METADATA
            for focus in SURVIVORS | {EXTENDED + "Unrelated", CORE + "Retained"}
        }
        self.assertEqual(result_pairs(outcome.results), expected)

    def test_attached_anonymous_axiom_keeps_owner_and_original_focus(self):
        owner = URIRef(EXTENDED + "AxiomOwner")
        raw = (
            self.sources[1].raw
            + b"""
ext:AxiomOwner a owl:Class .
_:annotation a owl:Axiom ; owl:annotatedSource ext:AxiomOwner ;
    owl:annotatedTarget core:Deleted ; schema:position "invalid integer" .
"""
        )
        extended = parse_module_bytes(
            EXTENDED_MODULE, "axiom-current.ttl", raw, "turtle"
        )
        previous = parse_module_bytes(
            EXTENDED_MODULE,
            "axiom-previous.ttl",
            raw.replace(b"_:annotation", b"_:previousAnnotation"),
            "turtle",
        )
        self.sources[1] = extended
        self.comparisons[EXTENDED_MODULE.iri] = previous
        axiom = next(extended.graph.subjects(OWL.annotatedSource, owner))
        self.assertIsInstance(axiom, BNode)
        _, context = build_validation_graph(
            self.sources, RunPurpose.CRITICAL_FIX, self.comparisons
        )
        self.assertIn((owner, UOC.refersToDeleted, DELETED), context)
        self.assertIn((axiom, UOC.refersToDeleted, DELETED), context)
        self.assertEqual(context.value(owner, UOC.changeKind), UOC.Unchanged)
        outcome = self.validate()
        self.assertEqual(
            result_pairs(outcome.results),
            EXPECTED_SURVIVORS
            | {(rule, str(owner)) for rule in MISSING_CLASS_METADATA}
            | {("EP-AXIOM-POSITION", axiom.n3())},
        )

    def test_an_affected_header_keeps_its_static_results(self):
        extended = self.sources[1]
        raw = (
            extended.raw + b'ext: rdfs:seeAlso core:Deleted ; rdfs:label "untagged" .\n'
        )
        self.sources[1] = parse_module_bytes(
            EXTENDED_MODULE, "header-current.ttl", raw, "turtle"
        )
        self.comparisons[EXTENDED_MODULE.iri] = parse_module_bytes(
            EXTENDED_MODULE, "header-previous.ttl", raw, "turtle"
        )
        outcome = self.validate()
        self.assertEqual(
            result_pairs(outcome.results),
            EXPECTED_SURVIVORS
            | {
                ("EP-DESCRIPTIVE-LANGUAGE", EXTENDED),
            },
        )

    def test_deleted_predicate_references_stop_at_named_entity_boundaries(self):
        gone = URIRef(CORE + "retiredProperty")
        previous = self.comparisons[CORE_MODULE.iri]
        self.comparisons[CORE_MODULE.iri] = parse_module_bytes(
            CORE_MODULE,
            previous.locator,
            previous.raw + b"core:retiredProperty a owl:ObjectProperty .\n",
            "turtle",
        )
        raw = (
            self.sources[1].raw
            + b"""
ext:Direct core:retiredProperty core:Retained .
ext:Unrelated rdfs:subClassOf ext:Direct .
"""
        )
        self.sources[1] = parse_module_bytes(
            EXTENDED_MODULE, "predicate-current.ttl", raw, "turtle"
        )
        self.comparisons[EXTENDED_MODULE.iri] = parse_module_bytes(
            EXTENDED_MODULE, "predicate-previous.ttl", raw, "turtle"
        )
        _, context = build_validation_graph(
            self.sources, RunPurpose.CRITICAL_FIX, self.comparisons
        )
        self.assertEqual(
            set(context.subjects(UOC.refersToDeleted, gone)),
            {URIRef(EXTENDED + "Direct")},
        )
        self.assertEqual(
            context.value(URIRef(EXTENDED + "Direct"), UOC.changeKind), UOC.Unchanged
        )

    def test_reverse_index_walk_does_not_scan_each_graph_for_every_deletion(self):
        for module_count, deletion_count, referrer_count in (
            (1, 1, 1),
            (1, 16, 1),
            (4, 1, 1),
            (1, 1, 12),
            (4, 16, 12),
        ):
            with self.subTest(
                modules=module_count, deletions=deletion_count, referrers=referrer_count
            ):
                deleted = [
                    URIRef(CORE + f"Deleted{index}") for index in range(deletion_count)
                ]
                current = count_source_scans(
                    source(
                        CORE_MODULE, "core:Retained a owl:Class .", "core-current.ttl"
                    )
                )
                previous = count_source_scans(
                    source(
                        CORE_MODULE,
                        "core:Retained a owl:Class .\n"
                        + "\n".join(f"<{gone}> a owl:Class ." for gone in deleted),
                        "core-previous.ttl",
                    )
                )
                sources = [current]
                comparisons = {CORE_MODULE.iri: previous}
                expected = set()
                for index in range(module_count):
                    namespace = BASE + f"extension-{index}/"
                    owner = module(f"extension-{index}", namespace)
                    body = "\n".join(
                        f"<{namespace}Referrer{number}> a owl:Class ; rdfs:subClassOf _:shared ."
                        for number in range(referrer_count)
                    )
                    body += "\n_:shared a owl:Restriction ; owl:someValuesFrom _:targets .\n"
                    body += (
                        "_:targets owl:unionOf ( "
                        + " ".join(f"<{gone}>" for gone in deleted)
                        + " ) .\n"
                    )
                    item = count_source_scans(
                        source(owner, body, f"extension-{index}.ttl")
                    )
                    sources.append(item)
                    comparisons[owner.iri] = item
                    expected.update(
                        (URIRef(namespace + f"Referrer{number}"), gone)
                        for number in range(referrer_count)
                        for gone in deleted
                    )
                # The same source can be its comparison; count combined work,
                # including classification, ownership and live-union assembly.
                _, context = build_validation_graph(
                    sources, RunPurpose.CRITICAL_FIX, comparisons
                )
                self.assertEqual(
                    set(context.subject_objects(UOC.refersToDeleted)), expected
                )
                for item in [*sources, previous]:
                    self.assertLessEqual(
                        item.graph.full_scans,
                        8,
                        "full graph scans must not grow with deletions or referrers",
                    )

    def test_missing_comparison_never_invents_deletions_or_change_kind(self):
        for missing in (CORE_MODULE, EXTENDED_MODULE):
            with self.subTest(missing=missing.label):
                comparisons = dict(self.comparisons)
                comparisons[missing.iri] = None
                _, context = build_validation_graph(
                    self.sources, RunPurpose.CRITICAL_FIX, comparisons
                )
                outcome = self.validate(comparisons=comparisons)
                if missing == CORE_MODULE:
                    self.assertEqual(
                        set(context.subject_objects(UOC.refersToDeleted)), set()
                    )
                    self.assertEqual(outcome.results, ())
                else:
                    self.assertEqual(result_pairs(outcome.results), EXPECTED_SURVIVORS)
                    self.assertIsNone(
                        context.value(URIRef(EXTENDED + "Direct"), UOC.changeKind)
                    )
                self.assertIn(str(missing.iri), outcome.unevaluated_change_obligations)
                self.assertFalse(outcome.qualifies)

    def test_no_deletion_does_not_expand_scope(self):
        comparisons = {item.module.iri: item for item in self.sources}
        _, context = build_validation_graph(
            self.sources, RunPurpose.CRITICAL_FIX, comparisons
        )
        self.assertEqual(set(context.subject_objects(UOC.refersToDeleted)), set())
        outcome = self.validate(comparisons=comparisons)
        self.assertEqual(outcome.results, ())
        self.assertEqual(outcome.status, 0)
        self.assertFalse(outcome.qualifies)

    def test_required_candidate_comparison_and_approved_fix_scope_remain_required(self):
        comparisons = dict(self.comparisons)
        comparisons[EXTENDED_MODULE.iri] = None
        with self.assertRaisesRegex(ContextError, "comparison snapshot"):
            self.validate(RunPurpose.CANDIDATE, comparisons=comparisons)
        with self.assertRaisesRegex(ContextError, "approved scope reference"):
            validate_sources(
                self.sources,
                RunPurpose.CRITICAL_FIX,
                self.policy,
                authorities_directory=FIXTURE_AUTHORITIES,
                comparisons=self.comparisons,
            )

    def test_cli_summary_and_reports_keep_scoped_failure_without_activation_receipt(
        self,
    ):
        # Isolate only source selection: execute the real CLI validation,
        # filtering, native result presentation and report publication path.
        with tempfile.TemporaryDirectory(
            prefix="uo-cross-deletion-report-"
        ) as temporary:
            stream = io.StringIO()
            with (
                patch(
                    "ontology_policy.cli.assemble_sources", return_value=self.sources
                ),
                patch(
                    "ontology_policy.cli.assemble_comparisons",
                    return_value=self.comparisons,
                ),
            ):
                status = run_policy_validation(
                    RunPurpose.CRITICAL_FIX,
                    [],
                    stream=stream,
                    authorities_directory=FIXTURE_AUTHORITIES,
                    scope_reference="approved:cross-module-deletion",
                    report_directory=Path(temporary),
                )
            self.assertEqual(status, 1, stream.getvalue())
            summaries = list(Path(temporary).rglob("report.json"))
            self.assertEqual(len(summaries), 1)
            summary = json.loads(summaries[0].read_text(encoding="utf-8"))
            self.assertEqual(
                {
                    (item["requirementId"], item["focusNode"])
                    for item in summary["results"]
                },
                EXPECTED_SURVIVORS,
            )
            self.assertFalse(summary["qualifies"])
            self.assertEqual(
                list(Path(temporary).rglob("qualification-receipt.json")), []
            )
            graphs = list(Path(temporary).rglob("results.ttl"))
            self.assertEqual(len(graphs), 1)
            native = extract_results(
                Graph().parse(graphs[0], format="turtle"), self.policy
            )
            self.assertIn(("EP-LABEL", EXTENDED + "Unrelated"), result_pairs(native))
            self.assertIn("21 violation(s)", stream.getvalue())


if __name__ == "__main__":
    unittest.main()
