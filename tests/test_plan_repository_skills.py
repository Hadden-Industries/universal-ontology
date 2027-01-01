import tempfile
import unittest
from pathlib import Path

from scripts.plan_repository_skills import project_brooks_paths


class BrooksPlanTests(unittest.TestCase):
    def test_rewrites_plain_paths_and_commands_before_fingerprinting(self):
        with tempfile.TemporaryDirectory() as root:
            for name in ("brooks-audit", "brooks-review"):
                directory = Path(root) / name
                shared = directory / "references" / "_shared"
                shared.mkdir(parents=True)
                for resource in ("common.md", "reading-plan.md", "checks.mjs"):
                    (shared / resource).touch()
                entry = directory / "SKILL.md"
                original = (
                    b"Use ../_shared/common.md.\r\n"
                    b"Run `cat ../_shared/reading-plan.md`.\r\n"
                    b"See `references/_shared/checks.mjs`."
                )
                entry.write_bytes(original)
                changes = project_brooks_paths(directory)
                self.assertEqual(len(changes), 2)
                self.assertEqual(
                    entry.read_bytes(),
                    original.replace(b"../_shared/", b"references/_shared/"),
                )
                self.assertEqual(project_brooks_paths(directory), [])

    def test_rejects_missing_or_unsupported_paths_without_partial_writes(self):
        with tempfile.TemporaryDirectory() as root:
            directory = Path(root) / "brooks-review"
            directory.mkdir()
            entry = directory / "SKILL.md"
            for source in (b"../_shared/missing.md", b"../_shared/other/file.md"):
                entry.write_bytes(source)
                with self.assertRaises(ValueError):
                    project_brooks_paths(directory)
                self.assertEqual(entry.read_bytes(), source)
            self.assertEqual(project_brooks_paths(Path(root) / "other"), [])
