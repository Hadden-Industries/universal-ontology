"""The independent UML reader binds each process to the locked lxml version."""

import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from lxml import etree

READER = (
    Path(__file__).resolve().parents[1] / "scripts/uml/qualification/read_uml_core.py"
)


class UmlCoreReaderTest(unittest.TestCase):
    def test_refuses_a_mismatched_import_before_opening_metamodels(self):
        with tempfile.TemporaryDirectory() as directory:
            dependencies = Path(directory)
            different_version = "0.0.0"
            self.assertNotEqual(etree.__version__, different_version)
            completed = subprocess.run(
                [
                    sys.executable,
                    "-B",
                    "-I",
                    str(READER),
                    "--dependencies",
                    str(dependencies),
                    "--xmi",
                    str(dependencies / "unopened.xmi"),
                    "--expected-lxml-version",
                    different_version,
                ],
                capture_output=True,
                check=False,
            )
            self.assertNotEqual(completed.returncode, 0)
            self.assertIn(
                f"lxml.etree imported version {etree.__version__}, "
                f"expected {different_version} from the lock.".encode("ascii"),
                completed.stderr,
            )
            self.assertFalse((dependencies / "metamodels").exists())
