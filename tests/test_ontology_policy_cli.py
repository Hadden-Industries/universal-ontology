"""The retained operational command routes --purpose runs to the SHACL policy with the documented status contract."""

import dataclasses
import hashlib
import io
import subprocess
import sys
import unittest
from contextlib import redirect_stderr
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from rdflib import Graph
from rdflib.compare import isomorphic

REPOSITORY_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPOSITORY_ROOT / "scripts"))

from ontology_policy.cli import (  # noqa: E402
    SelectedSource,
    assemble_comparisons,
    assemble_sources,
    draft_passes,
    module_for_path,
    run_policy_validation,
)
from ontology_policy.context import ContextError, require_coherent_import_pins  # noqa: E402
from ontology_policy.modules import PolicyDefinitionError, load_owned_modules  # noqa: E402
from ontology_policy.snapshots import parse_module_bytes, read_activated_module  # noqa: E402
from ontology_run_purpose import RunPurpose  # noqa: E402

COMMAND = [
    sys.executable,
    "-B",
    str(REPOSITORY_ROOT / "scripts" / "validate_ontologies.py"),
]
FIXTURE_AUTHORITIES = str(
    REPOSITORY_ROOT
    / "tests"
    / "fixtures"
    / "ontology-policy"
    / "authorities"
    / "derived"
)


def run_command(*arguments, cwd=REPOSITORY_ROOT):
    return subprocess.run(
        [*COMMAND, *arguments],
        cwd=cwd,
        capture_output=True,
        text=True,
        encoding="utf-8",
        stdin=subprocess.DEVNULL,
    )


class SourceAssemblyTest(unittest.TestCase):
    def setUp(self):
        self.modules = load_owned_modules()

    def malformed_import_source(self):
        extended = next(
            module for module in self.modules if module.label == "Universal Extended"
        )
        raw = f"""@prefix owl: <http://www.w3.org/2002/07/owl#> .
<{extended.ontology_iri}> a owl:Ontology ; owl:imports <https://[bad]/a> .
""".encode()
        return parse_module_bytes(extended, "malformed-import.ttl", raw, "turtle")

    def test_malformed_import_url_is_a_context_error_with_source_and_target(self):
        source = self.malformed_import_source()
        with self.assertRaises(ContextError) as raised:
            require_coherent_import_pins([source])
        self.assertIn("malformed-import.ttl", str(raised.exception))
        self.assertIn("https://[bad]/a", str(raised.exception))

    def test_malformed_import_url_keeps_cli_error_status_two(self):
        source = self.malformed_import_source()
        errors = io.StringIO()
        with (
            TemporaryDirectory() as scratch,
            redirect_stderr(errors),
            patch("ontology_policy.cli.assemble_sources", return_value=[source]),
            patch("ontology_policy.cli.assemble_comparisons", return_value={}),
        ):
            status = run_policy_validation(
                RunPurpose.LATEST_ACTIVE,
                [],
                stream=io.StringIO(),
                report_directory=Path(scratch),
            )
            self.assertEqual(list(Path(scratch).iterdir()), [])
        self.assertEqual(status, 2)
        self.assertIn("ContextError", errors.getvalue())
        self.assertIn("malformed-import.ttl", errors.getvalue())
        self.assertIn("https://[bad]/a", errors.getvalue())

    def test_working_and_dated_paths_map_to_their_module_but_full_artifacts_do_not(
        self,
    ):
        core = module_for_path(self.modules, "core/universal-core.owl")
        self.assertEqual(core.label, "Universal Core")
        self.assertEqual(
            module_for_path(self.modules, "src/universal/core/20260912").label,
            "Universal Core",
        )
        self.assertEqual(
            module_for_path(self.modules, "src/iso-iec/11179/-3/ed-4/20260912").label,
            "ISO/IEC 11179-3 (edition 4)",
        )
        self.assertIsNone(
            module_for_path(self.modules, "src/universal/core/20260912-full")
        )
        self.assertIsNone(module_for_path(self.modules, "docs/README.md"))

    def test_latest_active_uses_exactly_the_recorded_active_artifacts(self):
        sources = assemble_sources(
            RunPurpose.LATEST_ACTIVE,
            [SelectedSource("extended/universal-extended.owl", None)],
            self.modules,
            REPOSITORY_ROOT,
        )
        locators = sorted(source.locator for source in sources)
        self.assertEqual(
            locators, sorted(module.active_artifact_path for module in self.modules)
        )

    def test_candidate_replaces_only_the_selected_module_and_keeps_the_rest_active(
        self,
    ):
        sources = assemble_sources(
            RunPurpose.CANDIDATE,
            [SelectedSource("extended/universal-extended.owl", None)],
            self.modules,
            REPOSITORY_ROOT,
        )
        by_label = {source.module.label: source.locator for source in sources}
        self.assertEqual(
            by_label["Universal Extended"], "extended/universal-extended.owl"
        )
        self.assertEqual(by_label["Universal Core"], "src/universal/core/20260912")
        self.assertEqual(len(sources), len(self.modules))

    def test_comparisons_come_from_the_active_artifact_or_the_base_commit_and_never_for_latest_active(
        self,
    ):
        selected = [SelectedSource("extended/universal-extended.owl", None)]
        comparisons = assemble_comparisons(
            RunPurpose.CANDIDATE, selected, self.modules, REPOSITORY_ROOT
        )
        by_label = {module.label: comparisons[module.iri] for module in self.modules}
        self.assertEqual(
            by_label["Universal Extended"].locator, "src/universal/extended/20260912"
        )
        self.assertEqual(
            by_label["Universal Core"].locator, "src/universal/core/20260912"
        )
        self.assertTrue(
            all(
                value is None
                for value in assemble_comparisons(
                    RunPurpose.LATEST_ACTIVE, selected, self.modules, REPOSITORY_ROOT
                ).values()
            )
        )
        based = assemble_comparisons(
            RunPurpose.DRAFT,
            [SelectedSource("extended/universal-extended.owl", None, "HEAD")],
            self.modules,
            REPOSITORY_ROOT,
        )
        self.assertTrue(
            by_label["Universal Extended"].locator
            != based[
                [m for m in self.modules if m.label == "Universal Extended"][0].iri
            ].locator
        )
        self.assertTrue(
            based[
                [m for m in self.modules if m.label == "Universal Extended"][0].iri
            ].locator.startswith("HEAD:")
        )

    def test_an_active_artifact_whose_bytes_drift_from_the_activation_digest_is_refused(
        self,
    ):
        core = [m for m in self.modules if m.label == "Universal Core"][0]
        self.assertTrue(
            core.active_content_digest
            and core.active_content_digest.startswith("sha256:")
        )
        drifted = tuple(
            dataclasses.replace(m, active_content_digest="sha256:" + "0" * 64)
            if m is core
            else m
            for m in self.modules
        )
        with self.assertRaisesRegex(
            ContextError, "no longer matches the activation record"
        ):
            assemble_sources(RunPurpose.LATEST_ACTIVE, [], drifted, REPOSITORY_ROOT)

    def test_active_sources_require_the_recorded_version_and_digest(self):
        source = self.modules[0]
        for invalid in (
            dataclasses.replace(source, active_content_digest=None),
            dataclasses.replace(
                source,
                active_version_iri=source.active_version_iri.replace(
                    "20260912", "20260714"
                ),
            ),
        ):
            with self.subTest(invalid=invalid):
                with self.assertRaises((ContextError, PolicyDefinitionError)):
                    assemble_sources(
                        RunPurpose.LATEST_ACTIVE, [], (invalid,), REPOSITORY_ROOT
                    )

    def test_active_registry_requires_complete_members_and_path_identity(self):
        current = (REPOSITORY_ROOT / "policy/activation.ttl").read_text(
            encoding="utf-8"
        )
        alternatives = {
            "missing member": current.replace(
                "uop:module uoa:core , ", "uop:module ", 1
            ),
            "unaccounted member": current.replace(
                "uop:module uoa:core , ", "uop:module uoa:unknown , uoa:core , ", 1
            ),
            "wrong family path": current.replace(
                '"src/universal/core/20260912"', '"src/universal/extended/20260912"', 1
            ),
            "wrong version": current.replace("core/20260912> ;", "core/20260714> ;", 1),
        }
        with TemporaryDirectory() as scratch:
            path = Path(scratch)
            for name, text in alternatives.items():
                with self.subTest(name=name):
                    self.assertNotEqual(text, current)
                    (path / "activation.ttl").write_text(text, encoding="utf-8")
                    with self.assertRaises(PolicyDefinitionError):
                        load_owned_modules(path)

    def test_import_pins_distinguish_owned_ontology_identity_from_similar_prefixes(
        self,
    ):
        core = self.modules[0]
        extended = next(
            module for module in self.modules if module.label == "Universal Extended"
        )
        core_source = read_activated_module(core, REPOSITORY_ROOT)
        for target, accepted in (
            (str(core.active_version_iri), True),
            (
                "https://haddenindustries.com/ontology/universal/core-other/20260714",
                True,
            ),
            (str(core.ontology_iri), False),
            (str(core.ontology_iri) + "20260714", False),
            (str(core.ontology_iri) + "20260714?format=application/rdf+xml", False),
            (str(core.ontology_iri) + "20260714#rdf/xml", False),
            (str(core.ontology_iri) + "/20260714", False),
            (str(core.ontology_iri) + "20260714//", False),
            (str(core.active_version_iri) + "//", False),
            (str(core.ontology_iri) + "nested/20260714", False),
            (
                "https://haddenindustries.com/ontology/universal/core-other//20260714",
                True,
            ),
        ):
            content = f"""
                <{extended.ontology_iri}> a <http://www.w3.org/2002/07/owl#Ontology> ;
                    <http://www.w3.org/2002/07/owl#imports> <{target}> .
            """
            dependant = parse_module_bytes(extended, "fixture.ttl", content.encode())
            with self.subTest(target=target):
                if accepted:
                    require_coherent_import_pins([core_source, dependant])
                else:
                    with self.assertRaisesRegex(ContextError, "does not match"):
                        require_coherent_import_pins([core_source, dependant])
        literal_import = f"""
            <{extended.ontology_iri}> a <http://www.w3.org/2002/07/owl#Ontology> ;
                <http://www.w3.org/2002/07/owl#imports> "{core.ontology_iri}20260714" .
        """
        dependant = parse_module_bytes(extended, "fixture.ttl", literal_import.encode())
        with self.assertRaisesRegex(ContextError, "IRI"):
            require_coherent_import_pins([core_source, dependant])

    def test_real_extensionless_bom_artifact_keeps_its_reviewed_bytes_and_xml_graph(
        self,
    ):
        core = next(
            module
            for module in self.modules
            if str(module.ontology_iri).removesuffix("/").endswith("/universal/core")
        )
        bom = b"\xef\xbb\xbf"
        payload = (
            (REPOSITORY_ROOT / core.active_artifact_path).read_bytes().removeprefix(bom)
        )
        for existing_bom in (False, True):
            with self.subTest(existing_bom=existing_bom):
                original = bom + payload if existing_bom else payload
                raw = original if original.startswith(bom) else bom + original
                self.assertTrue(raw.startswith(bom))
                self.assertFalse(
                    raw.startswith(bom + bom),
                    "valid XML has one initial encoding marker",
                )
                if existing_bom:
                    self.assertEqual(
                        raw, original, "preserve existing reviewed BOM bytes"
                    )
                with patch("rdflib.NORMALIZE_LITERALS", False):
                    explicit = Graph().parse(data=raw, format="xml")
                self.assertGreater(len(explicit), 0)
                digest = "sha256:" + hashlib.sha256(raw).hexdigest()
                selected = dataclasses.replace(core, active_content_digest=digest)
                with TemporaryDirectory() as temporary:
                    root = Path(temporary)
                    path = root / core.active_artifact_path
                    path.parent.mkdir(parents=True)
                    path.write_bytes(raw)
                    captured = read_activated_module(selected, root, max_bytes=len(raw))
                self.assertEqual(captured.raw, raw)
                self.assertEqual(captured.digest, digest)
                self.assertTrue(isomorphic(captured.graph, explicit))

    def test_correct_dated_path_and_digest_do_not_hide_wrong_authored_version(self):
        core = self.modules[0]
        path = core.active_artifact_path
        edited = (
            (REPOSITORY_ROOT / path)
            .read_bytes()
            .replace(
                str(core.active_version_iri).encode(),
                b"https://haddenindustries.com/ontology/universal/core/20260714",
            )
        )
        matching_digest = "sha256:" + hashlib.sha256(edited).hexdigest()
        with TemporaryDirectory() as scratch:
            root = Path(scratch)
            source = root / path
            source.parent.mkdir(parents=True)
            source.write_bytes(edited)
            with self.assertRaisesRegex(ContextError, "exact version IRI"):
                assemble_sources(
                    RunPurpose.LATEST_ACTIVE,
                    [],
                    (dataclasses.replace(core, active_content_digest=matching_digest),),
                    root,
                )

    def test_draft_passes_merge_identical_documents_and_split_differing_ones(self):
        """A range that touches a working file and its promoted artifact validates each distinct document once."""
        import tempfile

        working = SelectedSource("core/universal-core.owl", None)
        promoted = SelectedSource("src/universal/core/20260912", None)
        extended = SelectedSource("extended/universal-extended.owl", None)
        self.assertEqual(
            draft_passes([working, promoted, extended], self.modules, REPOSITORY_ROOT),
            [[working, extended]],
        )
        with tempfile.TemporaryDirectory() as scratch:
            root = Path(scratch)
            for path in ("core/universal-core.owl", "extended/universal-extended.owl"):
                (root / path).parent.mkdir(parents=True, exist_ok=True)
                (root / path).write_bytes((REPOSITORY_ROOT / path).read_bytes())
            other = root / "src/universal/core/20260913"
            other.parent.mkdir(parents=True)
            other.write_bytes(
                (REPOSITORY_ROOT / "core/universal-core.owl")
                .read_bytes()
                .replace(b"2026-09-12", b"2026-09-13", 1)
            )
            differing = SelectedSource("src/universal/core/20260913", None)
            passes = draft_passes([working, differing, extended], self.modules, root)
        self.assertEqual(passes, [[working, extended], [differing, extended]])
        with self.assertRaisesRegex(ContextError, "Two selected inputs"):
            assemble_sources(
                RunPurpose.CANDIDATE, [working, promoted], self.modules, REPOSITORY_ROOT
            )

    def test_an_input_outside_the_reviewed_modules_is_a_context_error(self):
        with self.assertRaises(ContextError):
            assemble_sources(
                RunPurpose.DRAFT,
                [
                    SelectedSource(
                        "tests/fixtures/ontology-policy/entity-created/created.ttl",
                        None,
                    )
                ],
                self.modules,
                REPOSITORY_ROOT,
            )

    def test_two_inputs_for_one_module_are_a_context_error(self):
        with self.assertRaises(ContextError):
            assemble_sources(
                RunPurpose.DRAFT,
                [
                    SelectedSource("core/universal-core.owl", None),
                    SelectedSource("src/universal/core/20260912", None),
                ],
                self.modules,
                REPOSITORY_ROOT,
            )


class CommandContractTest(unittest.TestCase):
    def test_latest_active_purpose_runs_the_complete_active_set_through_the_normal_command(
        self,
    ):
        completed = run_command(
            "--purpose", "latest-active", "--authorities", FIXTURE_AUTHORITIES
        )
        self.assertIn(completed.returncode, (0, 1), completed.stderr)
        self.assertIn("authority iana-media-types sha256:", completed.stdout)
        self.assertIn("Run purpose: latest-active", completed.stdout)
        self.assertIn("src/universal/core/20260912 sha256:", completed.stdout)
        self.assertIn("Targeted owned entities: ", completed.stdout)
        self.assertNotIn("universalontologytest", completed.stdout + completed.stderr)

    def test_missing_authority_snapshots_are_an_execution_error(self):
        completed = run_command(
            "--purpose",
            "latest-active",
            "--authorities",
            str(REPOSITORY_ROOT / "does-not-exist"),
        )
        self.assertEqual(completed.returncode, 2)
        self.assertIn("AuthorityError", completed.stderr)

    def test_draft_purpose_with_an_unowned_explicit_file_exits_2(self):
        completed = run_command(
            "--purpose",
            "draft",
            "tests/fixtures/ontology-policy/entity-created/created.ttl",
        )
        self.assertEqual(completed.returncode, 2)
        self.assertIn("POLICY_VALIDATION_ERROR", completed.stderr)

    def test_purpose_and_plan_remain_compatible_with_pre_install_selection(self):
        completed = run_command("--purpose", "draft", "--all-current", "--plan")
        self.assertEqual(completed.returncode, 0, completed.stderr)
        self.assertIn("validation_required=true", completed.stdout)

    def test_draft_run_reports_change_obligations_and_comparisons(self):
        # The working files are the coherent 20260912 replacement set: each
        # re-pinned owl:imports needs its dependency in the same run (DEC-030),
        # so the draft selects all five current sources rather than one file.
        completed = run_command(
            "--purpose", "draft", "--authorities", FIXTURE_AUTHORITIES, "--all-current"
        )
        self.assertIn(completed.returncode, (0, 1), completed.stderr)
        self.assertIn(
            "comparison https://haddenindustries.com/ontology/policy/activation/extended: src/universal/extended/20260912 sha256:",
            completed.stdout,
        )
        self.assertIn("(diagnostic purpose)", completed.stdout)

    def test_pre_install_planning_needs_no_rdf_dependencies(self):
        """--plan runs before dependencies are installed in CI; the SHACL package must load lazily."""
        import ast

        tree = ast.parse(
            (REPOSITORY_ROOT / "scripts" / "validate_ontologies.py").read_text(
                encoding="utf-8"
            )
        )
        top_level = {
            name.split(".")[0]
            for node in tree.body
            if isinstance(node, (ast.Import, ast.ImportFrom))
            for name in (
                [alias.name for alias in node.names]
                if isinstance(node, ast.Import)
                else [node.module or ""]
            )
        }
        self.assertNotIn("ontology_policy", top_level)
        self.assertNotIn("rdflib", top_level)
        self.assertNotIn("pyshacl", top_level)
        completed = subprocess.run(
            [
                sys.executable,
                "-B",
                "-I",
                str(REPOSITORY_ROOT / "scripts" / "validate_ontologies.py"),
                "--all-current",
                "--plan",
            ],
            cwd=REPOSITORY_ROOT,
            capture_output=True,
            text=True,
            stdin=subprocess.DEVNULL,
            env={
                "PATH": "",
                "SYSTEMROOT": __import__("os").environ.get("SYSTEMROOT", ""),
            },
        )
        self.assertEqual(completed.returncode, 0, completed.stderr)
        self.assertIn("validation_required=true", completed.stdout)

    def test_legacy_path_is_unchanged_without_a_purpose(self):
        completed = run_command("--all-current", "--plan")
        self.assertEqual(completed.returncode, 0)
        self.assertIn("validator_changed=true", completed.stdout)


if __name__ == "__main__":
    unittest.main()
