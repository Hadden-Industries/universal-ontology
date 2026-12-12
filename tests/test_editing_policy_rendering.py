"""Rendering contract: the whole Editing Policy page is a checked projection of the policy graph."""

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from defusedxml import ElementTree

REPOSITORY_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPOSITORY_ROOT / "scripts"))

from ontology_policy.policy import load_policy  # noqa: E402
from ontology_policy.rendering import (  # noqa: E402
    GENERATED_DOCUMENT_PATH,
    render_editing_policy,
)
from render_editing_policy import format_generated_document  # noqa: E402

RENDER_SCRIPT = REPOSITORY_ROOT / "scripts" / "render_editing_policy.py"
PYTHON = sys.executable


class CanonicalFormatterFailureTest(unittest.TestCase):
    def test_excluded_generated_document_preserves_input_bytes(self):
        rendered = "# Policy\n\nFirst sentence. Second sentence.\n"
        authored_path = REPOSITORY_ROOT / "docs" / "policy" / "README.md"
        before = {
            path: path.read_bytes() for path in (authored_path, GENERATED_DOCUMENT_PATH)
        }
        # Prove that policy selection, rather than already-clean input, preserves bytes.
        with patch(
            "render_editing_policy.GENERATED_DOCUMENT_PATH",
            authored_path,
        ):
            self.assertNotEqual(
                format_generated_document(rendered), rendered.encode("utf-8")
            )
        self.assertEqual(format_generated_document(rendered), rendered.encode("utf-8"))
        self.assertEqual({path: path.read_bytes() for path in before}, before)

    def test_native_quality_refusal_is_reported_without_publishing_or_changing_a_file(
        self,
    ):
        path = REPOSITORY_ROOT / "docs" / "policy" / "README.md"
        before = path.read_bytes()
        with patch("render_editing_policy.GENERATED_DOCUMENT_PATH", path):
            with self.assertRaisesRegex(RuntimeError, "canonical Markdown quality"):
                format_generated_document("# Policy\n\n![](missing-image.png)\n")
        self.assertEqual(path.read_bytes(), before)

    def test_native_process_failure_preserves_its_diagnostic_before_decoding_stdout(
        self,
    ):
        with patch(
            "render_editing_policy.subprocess.run",
            return_value=subprocess.CompletedProcess(
                [], 2, stdout="", stderr="Native formatter refused the request"
            ),
        ):
            with self.assertRaisesRegex(RuntimeError, "Native formatter refused"):
                format_generated_document("# Policy\n")

    def test_consumer_rejects_unsuccessful_or_writing_native_replies(self):
        mutations = (
            {"exitCode": 1},
            {"operation": "check"},
            {"operationStatus": "failed"},
            {"writtenPaths": ["docs/policy/Editing-Policy.generated.md"]},
            {"errors": [{"message": "native refusal"}]},
            {"document": None},
        )
        for mutation in mutations:
            with self.subTest(mutation=mutation):

                def refused_reply(*args, input, **kwargs):
                    request = json.loads(input)
                    report = {
                        "exitCode": 0,
                        "operation": "format",
                        "operationStatus": "completed",
                        "writtenPaths": [],
                        "errors": [],
                        "document": request,
                    }
                    report.update(mutation)
                    return subprocess.CompletedProcess(
                        args, 0, stdout=json.dumps(report), stderr=""
                    )

                with patch(
                    "render_editing_policy.subprocess.run", side_effect=refused_reply
                ):
                    with self.assertRaisesRegex(
                        RuntimeError, "canonical Markdown quality"
                    ):
                        format_generated_document("# Policy\n")

    def test_non_object_native_report_is_an_operation_failure(self):
        with patch(
            "render_editing_policy.subprocess.run",
            return_value=subprocess.CompletedProcess([], 0, stdout="[]", stderr=""),
        ):
            with self.assertRaisesRegex(RuntimeError, "canonical Markdown quality"):
                format_generated_document("# Policy\n")

    def test_logical_reply_cannot_change_request_or_document_identity(self):
        for field in ("requestId", "path"):
            with self.subTest(field=field):

                def mismatched_reply(*args, input, **kwargs):
                    request = json.loads(input)
                    request[field] += "-wrong"
                    return subprocess.CompletedProcess(
                        args,
                        0,
                        stdout=json.dumps(
                            {
                                "exitCode": 0,
                                "operation": "format",
                                "operationStatus": "completed",
                                "writtenPaths": [],
                                "errors": [],
                                "document": request,
                            }
                        ),
                        stderr="",
                    )

                with patch(
                    "render_editing_policy.subprocess.run", side_effect=mismatched_reply
                ):
                    with self.assertRaisesRegex(
                        RuntimeError, "canonical Markdown quality"
                    ):
                        format_generated_document("# Policy\n")


def run_renderer(*arguments, cwd=REPOSITORY_ROOT):
    return subprocess.run(
        [PYTHON, "-B", str(RENDER_SCRIPT), *arguments],
        cwd=cwd,
        capture_output=True,
        text=True,
        encoding="utf-8",
    )


class RenderedPolicyContentTest(unittest.TestCase):
    def setUp(self):
        self.policy = load_policy()
        self.text = render_editing_policy(self.policy)

    def test_reading_paths_and_stable_id_only_anchors(self):
        """Titles may change without changing links from contributor guidance."""
        self.assertIn("## Contributor guide\n", self.text)
        self.assertIn("## Technical reference\n", self.text)
        self.assertIn("### EP-DISTRIBUTION-MEDIA\n", self.text)
        self.assertIn("Contributor summary — non-normative", self.text)

    def test_every_requirement_id_appears_exactly_once_as_a_heading(self):
        for requirement_id in self.policy.requirement_ids().values():
            self.assertEqual(
                self.text.count(f"### {requirement_id}\n"), 1, requirement_id
            )

    def test_creation_timestamp_rule_renders_its_facts_and_prose(self):
        section = self.text.split("### EP-ENTITY-CREATED\n")[1].split("\n### ")[0]
        self.assertIn("MUST", section)
        self.assertIn("`dcterms:created`", section)
        self.assertIn("exactly one value", section)
        self.assertIn("`xsd:dateTime`", section)
        self.assertIn("lexical `Z` designator", section)
        self.assertIn("Wiki W05", section)

    def test_human_clause_is_rendered_with_a_review_obligation_not_a_check(self):
        section = self.text.split("### EP-HUMAN-CONCEPT-REUSE\n")[1].split("\n### ")[0]
        self.assertIn("human review", section.lower())
        self.assertNotIn("Executable constraints", section)

    def test_output_is_byte_stable_lf_utf8_and_carries_policy_identity_without_timestamps(
        self,
    ):
        again = render_editing_policy(self.policy)
        self.assertEqual(self.text, again)
        self.assertNotIn("\r", self.text)
        self.assertIn(self.policy.identity, self.text)
        self.assertNotRegex(self.text, r"(?i)generated (on|at)")
        self.assertNotIn("Editing-Policy.generated.md", self.text)
        self.assertTrue(self.text.endswith("\n"))

    def test_markdown_special_characters_in_policy_text_are_rendered_safely(self):
        from ontology_policy.rendering import markdown_inline

        self.assertEqual(markdown_inline("a | b"), "a \\| b")
        self.assertEqual(markdown_inline("<b>bold</b>"), "\\<b\\>bold\\</b\\>")
        self.assertEqual(markdown_inline("x `y` z"), "x \\`y\\` z")

    def test_code_spans_fence_embedded_backticks_per_commonmark(self):
        """Expectations follow CommonMark 0.31.2 section 6.1 (code spans)."""
        from ontology_policy.rendering import code

        cases = {
            "simple": "`simple`",
            "foo`bar": "``foo`bar``",
            "a``b": "```a``b```",
            "`start": "`` `start ``",
            "end`": "`` end` ``",
            " spaced ": "`  spaced  `",
            "  ": "`  `",
        }
        for text, rendered in cases.items():
            with self.subTest(text=text):
                self.assertEqual(code(text), rendered)


class RendererCommandTest(unittest.TestCase):
    def test_complete_bundle_is_deterministic_and_check_rejects_a_changed_asset(self):
        with tempfile.TemporaryDirectory() as temporary:
            first, second = Path(temporary) / "first", Path(temporary) / "second"
            for directory in (first, second):
                result = run_renderer("--output-dir", str(directory))
                self.assertEqual(result.returncode, 0, result.stderr)

            def files(directory):
                return {
                    path.relative_to(directory).as_posix(): path.read_bytes()
                    for path in directory.rglob("*")
                    if path.is_file()
                }

            a, b = files(first), files(second)
            self.assertEqual(set(a), set(b))
            self.assertEqual(
                json.loads(a["Editing-Policy.manifest.json"])["inputs"],
                json.loads(b["Editing-Policy.manifest.json"])["inputs"],
                "Two-run determinism requires frozen source inputs",
            )
            differences = [path for path in sorted(a) if a[path] != b[path]]
            self.assertEqual(
                differences, [], "Generated bytes differ for the listed output paths"
            )
            toolchain = json.loads(a["Editing-Policy.toolchain.json"])
            self.assertFalse(
                toolchain["nodeVersion"].startswith("v"),
                "nodeVersion must not have a leading 'v'",
            )
            self.assertRegex(
                toolchain["nodeVersion"],
                r"^[1-9]\d*\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$",
            )
            self.assertEqual(
                len(list((first / "assets/editing-policy").glob("*.svg"))), 14
            )
            self.assertEqual(
                len(list((first / "assets/editing-policy").glob("*.png"))), 14
            )
            for name, raw in a.items():
                if name.endswith(".svg"):
                    with self.subTest(accessible_svg=name):
                        document = ElementTree.fromstring(raw)
                        labels = document.findall(".//{http://www.w3.org/2000/svg}text")
                        self.assertGreaterEqual(len(labels), 2)
                        self.assertTrue(
                            all("".join(label.itertext()).strip() for label in labels)
                        )
                        self.assertIn(b"data:font/woff2;base64,", raw)
            asset = first / "assets/editing-policy/entity-anatomy-light.svg"
            asset.write_bytes(b"changed asset")
            result = run_renderer("--check", "--output-dir", str(first))
            self.assertEqual(result.returncode, 1, result.stderr)
            self.assertIn("entity-anatomy-light.svg", result.stderr)
            self.assertEqual(
                asset.read_bytes(), b"changed asset", "Check mode must not repair drift"
            )

    def test_check_mode_passes_for_the_committed_document_and_writes_nothing(self):
        before = GENERATED_DOCUMENT_PATH.read_bytes()
        completed = run_renderer("--check")
        details = completed.stdout + completed.stderr
        if completed.returncode == 1:
            # Keep a platform mismatch actionable without dumping embedded fonts
            # or changing any committed output. Only the failed case rerenders.
            from ontology_policy.documentation_outputs import documentation_outputs

            policy = load_policy()
            expected = documentation_outputs(
                policy, format_generated_document(render_editing_policy(policy))
            )
            for name in sorted(expected):
                if not name.endswith("-light.svg"):
                    continue
                path = GENERATED_DOCUMENT_PATH.parent / name
                if path.is_symlink() or path.is_junction() or not path.is_file():
                    details += f"\n{name}: missing or non-regular asset\n"
                    continue
                actual = path.read_bytes()
                generated = expected[name]
                if actual == generated:
                    continue
                offset = next(
                    (i for i, (a, b) in enumerate(zip(actual, generated)) if a != b),
                    min(len(actual), len(generated)),
                )
                start = max(0, offset - 60)
                details += (
                    f"\n{name}, first differing byte {offset}:"
                    f"\ncommitted: {actual[start : offset + 100]!r}"
                    f"\ngenerated: {generated[start : offset + 100]!r}\n"
                )
        self.assertEqual(completed.returncode, 0, details)
        self.assertEqual(GENERATED_DOCUMENT_PATH.read_bytes(), before)

    def test_check_mode_fails_for_a_hand_edited_document(self):
        with tempfile.TemporaryDirectory() as temporary:
            stale = Path(temporary) / "Editing-Policy.generated.md"
            stale.write_bytes(
                GENERATED_DOCUMENT_PATH.read_bytes().replace(
                    b"exactly one", b"at least one", 1
                )
            )
            completed = run_renderer("--check", "--output", str(stale))
            self.assertEqual(completed.returncode, 1)
            self.assertIn("stale", completed.stdout + completed.stderr)

    def test_check_mode_fails_when_policy_metadata_changes_but_the_document_does_not(
        self,
    ):
        with tempfile.TemporaryDirectory() as temporary:
            policy_directory = Path(temporary) / "policy"
            policy_directory.mkdir()
            for path in (REPOSITORY_ROOT / "policy").glob("*.ttl"):
                text = path.read_text(encoding="utf-8")
                if path.name == "entity-policy.ttl":
                    text = text.replace(
                        'sh:name "Creation timestamp"@en',
                        'sh:name "Creation time stamp"@en',
                    )
                (policy_directory / path.name).write_text(text, encoding="utf-8")
            completed = run_renderer(
                "--check", "--policy-directory", str(policy_directory)
            )
            self.assertEqual(completed.returncode, 2)
            self.assertIn("summary review is stale", completed.stderr)

    def test_generate_mode_writes_the_document_deterministically(self):
        with tempfile.TemporaryDirectory() as temporary:
            output = Path(temporary) / "out.md"
            first = run_renderer("--output", str(output))
            self.assertEqual(first.returncode, 0, first.stderr)
            produced = output.read_bytes()
            second = run_renderer("--output", str(output))
            self.assertEqual(second.returncode, 0)
            self.assertEqual(output.read_bytes(), produced)
            self.assertEqual(produced, GENERATED_DOCUMENT_PATH.read_bytes())

    def test_a_broken_policy_is_a_definition_error_with_status_2(self):
        with tempfile.TemporaryDirectory() as temporary:
            policy_directory = Path(temporary) / "policy"
            policy_directory.mkdir()
            for path in (REPOSITORY_ROOT / "policy").glob("*.ttl"):
                text = path.read_text(encoding="utf-8")
                if path.name == "entity-policy.ttl":
                    text = text.replace(
                        'uop:requirementId "EP-ENTITY-CREATED"',
                        'uop:requirementId "EP-HUMAN-CONCEPT-REUSE"',
                    )
                (policy_directory / path.name).write_text(text, encoding="utf-8")
            completed = run_renderer(
                "--check", "--policy-directory", str(policy_directory)
            )
            self.assertEqual(completed.returncode, 2)


if __name__ == "__main__":
    unittest.main()
