"""The publication gate binds the exact active-set bytes and derived outputs to a qualifying receipt."""

import hashlib
import json
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

REPOSITORY_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPOSITORY_ROOT / "scripts"))

from ontology_policy.publication import (  # noqa: E402
    PublicationRefusal,
    check_publication_gate,
    check_repository_publication,
)
from ontology_policy.snapshots import ModuleSource  # noqa: E402
from rdflib import Graph  # noqa: E402

MODULE = "https://haddenindustries.com/ontology/policy/activation/core"


def sha(data: bytes) -> str:
    return "sha256:" + hashlib.sha256(data).hexdigest()


class PublicationGateTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        (self.root / "src" / "universal" / "core").mkdir(parents=True)
        (self.root / "dist" / "universal" / "core").mkdir(parents=True)
        self.source = self.root / "src" / "universal" / "core" / "20260714"
        self.source.write_bytes(b"<rdf/>core-bytes")
        (self.root / "dist" / "universal" / "core" / "20260714").write_bytes(
            b"<rdf/>core-bytes"
        )
        self.reports = self.root / "reports"
        self.reports.mkdir()
        self.receipt = {
            "receiptVersion": 1,
            "purpose": "latest-active",
            "qualifies": True,
            "policyIdentity": "sha256:policy",
            "lockIdentity": "sha256:lock",
            "modules": [
                {
                    "module": MODULE,
                    "locator": "src/universal/core/20260714",
                    "digest": sha(b"<rdf/>core-bytes"),
                }
            ],
            "authorities": [{"name": "iana-media-types", "digest": "sha256:auth"}],
            "comparisons": [],
            "report": "run/report.json",
            "issuedAt": "20260912T000000Z",
        }
        self.active = {MODULE: "src/universal/core/20260714"}
        self.write_receipt()

    def tearDown(self):
        self.temporary.cleanup()

    def write_receipt(self):
        (self.reports / "qualification-receipt.json").write_text(
            json.dumps(self.receipt), encoding="utf-8"
        )

    def gate(self, **overrides):
        arguments = dict(
            report_directory=self.reports,
            active_sources=tuple(
                self.fixture_source(module, path)
                for module, path in self.active.items()
            ),
            policy_identity="sha256:policy",
            authority_identities=(("iana-media-types", "sha256:auth"),),
            lock_identity="sha256:lock",
            dist_directory=self.root / "dist",
        )
        arguments.update(overrides)
        return check_publication_gate(**arguments)

    def fixture_source(self, module, path):
        source = self.root / path
        return ModuleSource(
            SimpleNamespace(iri=module),
            path,
            source.read_bytes() if source.is_file() else b"",
            Graph(),
        )

    def test_a_current_qualifying_receipt_with_matching_bytes_passes(self):
        verdict = self.gate()
        self.assertEqual(verdict.receipt_purpose, "latest-active")
        self.assertEqual(verdict.bound_artifacts, ("src/universal/core/20260714",))

    def test_missing_receipt_is_refused(self):
        (self.reports / "qualification-receipt.json").unlink()
        with self.assertRaisesRegex(PublicationRefusal, "receipt"):
            self.gate()

    def test_changed_source_bytes_since_qualification_are_refused(self):
        self.source.write_bytes(b"<rdf/>edited-after-qualification")
        with self.assertRaisesRegex(PublicationRefusal, "differs"):
            self.gate()

    def test_changed_policy_or_authorities_or_lock_are_refused(self):
        with self.assertRaisesRegex(PublicationRefusal, "policy"):
            self.gate(policy_identity="sha256:newer-policy")
        with self.assertRaisesRegex(PublicationRefusal, "authorit"):
            self.gate(authority_identities=(("iana-media-types", "sha256:other"),))
        with self.assertRaisesRegex(PublicationRefusal, "lock"):
            self.gate(lock_identity="sha256:other-lock")

    def test_non_qualifying_or_diagnostic_receipt_is_refused(self):
        self.receipt["qualifies"] = False
        self.write_receipt()
        with self.assertRaisesRegex(PublicationRefusal, "qualif"):
            self.gate()
        self.receipt["qualifies"] = True
        self.receipt["purpose"] = "draft"
        self.write_receipt()
        with self.assertRaisesRegex(PublicationRefusal, "purpose"):
            self.gate()

    def test_partially_prepared_module_set_is_refused(self):
        self.active[
            "https://haddenindustries.com/ontology/policy/activation/extended"
        ] = "src/universal/extended/20260714"
        with self.assertRaisesRegex(PublicationRefusal, "extended"):
            self.gate()

    def test_receipt_must_cover_the_exact_unique_active_set(self):
        core = self.receipt["modules"][0]
        self.receipt["modules"] = [core, core]
        self.write_receipt()
        with self.assertRaisesRegex(PublicationRefusal, "unique"):
            self.gate()
        self.receipt["modules"] = [core, {**core, "module": MODULE + "-extra"}]
        self.write_receipt()
        with self.assertRaisesRegex(PublicationRefusal, "different active module set"):
            self.gate()

    def test_mismatched_derived_output_is_refused(self):
        (self.root / "dist" / "universal" / "core" / "20260714").write_bytes(
            b"<rdf/>stale-dist"
        )
        with self.assertRaisesRegex(PublicationRefusal, "derived"):
            self.gate()
        (self.root / "dist" / "universal" / "core" / "20260714").unlink()
        with self.assertRaisesRegex(PublicationRefusal, "derived"):
            self.gate()

    def test_repository_gate_uses_the_selected_candidate_and_private_reports(self):
        private_reports = self.root / "private" / "policy"
        private_reports.mkdir(parents=True)
        candidate = self.root / "candidate"
        (self.root / "dist").rename(candidate)
        receipt_path = private_reports / "qualification-receipt.json"
        node = self.root / "pinned-node"
        (self.root / "requirements.lock.txt").write_text("locked", encoding="utf-8")
        self.receipt["lockIdentity"] = sha(b"locked")
        self.write_receipt()
        module = SimpleNamespace(iri=MODULE, active_artifact_path=self.active[MODULE])
        options = dict(
            repository=self.root,
            report_directory=private_reports,
            dist_directory=candidate,
            node_executable=node,
        )
        with (
            patch(
                "ontology_policy.publication.load_policy",
                return_value=SimpleNamespace(identity="sha256:policy"),
            ) as policy,
            patch(
                "ontology_policy.publication.load_owned_modules", return_value=[module]
            ) as modules,
            patch(
                "ontology_policy.publication.read_activated_module",
                return_value=self.fixture_source(MODULE, self.active[MODULE]),
            ) as snapshot,
            patch(
                "ontology_policy.validation.required_authorities",
                return_value=["iana-media-types"],
            ),
            patch(
                "ontology_policy.publication.authority_identities",
                return_value=(("iana-media-types", "sha256:auth"),),
            ) as authorities,
            patch("ontology_policy.publication.subprocess.run") as verifier,
        ):
            with self.assertRaisesRegex(PublicationRefusal, "No qualification receipt"):
                check_repository_publication(**options)
            verifier.assert_not_called()
            receipt_path.write_text(json.dumps(self.receipt), encoding="utf-8")
            verifier.return_value = SimpleNamespace(
                returncode=1, stderr="missing full-ontology-build.json"
            )
            with self.assertRaisesRegex(
                PublicationRefusal, "missing full-ontology-build.json"
            ):
                check_repository_publication(**options)
            verifier.return_value = SimpleNamespace(returncode=0)
            self.assertEqual(
                check_repository_publication(**options).bound_artifacts,
                tuple(self.active.values()),
            )
            policy.assert_called_with(self.root / "policy")
            modules.assert_called_with(self.root / "policy")
            snapshot.assert_called_with(module, self.root)
            authorities.assert_called_with(
                self.root / "policy" / "authorities", ["iana-media-types"]
            )
            self.assertEqual(
                verifier.call_args.args[0],
                [
                    str(node),
                    str(self.root / "scripts/verifyFullOntologyBuild.js"),
                    "--repository",
                    str(self.root),
                    "--output",
                    str(candidate),
                    "--reports",
                    str(private_reports),
                ],
            )


if __name__ == "__main__":
    unittest.main()
