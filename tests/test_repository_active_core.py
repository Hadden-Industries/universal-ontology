"""Verify that the Node-only launch locator agrees with the policy registry."""

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from rdflib import RDF, RDFS, XSD, Graph, Literal, Namespace, URIRef

REPOSITORY = Path(__file__).resolve().parents[1]
LOCATOR = REPOSITORY / "scripts/build/readRepositoryActiveCore.js"
CORE = "https://haddenindustries.com/ontology/universal/core"
sys.path.insert(0, str(REPOSITORY / "scripts"))

from ontology_policy.modules import PolicyDefinitionError, load_owned_modules  # noqa: E402

UOP = Namespace("https://haddenindustries.com/ontology/policy#")
UOA = Namespace("https://haddenindustries.com/ontology/policy/activation/")
CORE_MODULE = URIRef("urn:fixture:core")
EXTENDED_MODULE = URIRef("urn:fixture:extended")


def registry_fixture() -> Graph:
    """Independent reviewed coordinates; mutations never depend on the live registry's date or formatting."""
    graph = Graph()
    graph.add((UOA.ActiveSet, RDF.type, UOP.ActiveSet))
    for member, family, date in (
        (CORE_MODULE, "core", "20310523"),
        (EXTENDED_MODULE, "extended", "20310522"),
    ):
        ontology = f"https://haddenindustries.com/ontology/universal/{family}/"
        graph.add((UOA.ActiveSet, UOP.module, member))
        graph.add((member, RDF.type, UOP.OwnedModule))
        graph.add((member, RDFS.label, Literal(family)))
        graph.add((member, UOP.ontologyIri, URIRef(ontology)))
        graph.add((member, UOP.ownedNamespace, URIRef(ontology)))
        graph.add(
            (member, UOP.workingPath, Literal(f"{family}/universal-{family}.owl"))
        )
        graph.add(
            (member, UOP.activeArtifactPath, Literal(f"src/universal/{family}/{date}"))
        )
        graph.add(
            (
                member,
                UOP.activeVersionIri,
                URIRef(ontology + date + ("/" if family == "core" else "")),
            )
        )
        graph.add((member, UOP.activeContentDigest, Literal("sha256:" + "a" * 64)))
    return graph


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
                "ontologyIri": str(module.ontology_iri),
            },
        )

    def test_selects_current_core_with_the_policy_authority(self):
        self.assert_same_selection(REPOSITORY)

    def test_typed_registry_text_uses_the_policy_authoritys_literal_normalization(self):
        cases = (
            (
                EXTENDED_MODULE,
                UOP.workingPath,
                " extended/universal-extended.owl ",
                XSD.token,
                True,
            ),
            (
                EXTENDED_MODULE,
                UOP.workingPath,
                "\t extended/universal-extended.owl\r\n",
                XSD.token,
                True,
            ),
            (
                CORE_MODULE,
                UOP.activeArtifactPath,
                " src/universal/core/20310523 ",
                XSD.token,
                True,
            ),
            (
                CORE_MODULE,
                UOP.activeContentDigest,
                " sha256:" + "a" * 64 + " ",
                XSD.token,
                True,
            ),
            (
                EXTENDED_MODULE,
                UOP.workingPath,
                "extended/universal-extended.owl",
                XSD.normalizedString,
                True,
            ),
            (
                EXTENDED_MODULE,
                UOP.workingPath,
                "\t extended/universal-extended.owl\n",
                XSD.normalizedString,
                False,
            ),
            (
                EXTENDED_MODULE,
                UOP.workingPath,
                " extended/universal-extended.owl ",
                XSD.string,
                False,
            ),
            (
                EXTENDED_MODULE,
                UOP.workingPath,
                "\u0085extended/universal-extended.owl\u0085",
                XSD.token,
                True,
            ),
            (
                EXTENDED_MODULE,
                UOP.workingPath,
                "\u001cextended/universal-extended.owl\u001f",
                XSD.token,
                True,
            ),
            (
                EXTENDED_MODULE,
                UOP.workingPath,
                "\ufeffextended/universal-extended.owl\ufeff",
                XSD.token,
                False,
            ),
        )
        for member, predicate, lexical, datatype, accepted in cases:
            with (
                self.subTest(
                    field=str(predicate), lexical=repr(lexical), datatype=str(datatype)
                ),
                tempfile.TemporaryDirectory(
                    prefix="uo-typed-active-core-"
                ) as temporary,
            ):
                root = Path(temporary)
                (root / "policy").mkdir()
                graph = registry_fixture()
                graph.remove((member, predicate, None))
                # Construct authored Turtle directly: RDFLib's Literal constructor
                # already normalizes token text, even with normalize=False.
                turtle = (
                    graph.serialize(format="turtle")
                    + f"\n<{member}> <{predicate}> {json.dumps(lexical, ensure_ascii=False)}^^<{datatype}> .\n"
                )
                (root / "policy/activation.ttl").write_text(turtle, encoding="utf-8")
                if accepted:
                    self.assert_same_selection(root)
                else:
                    with self.assertRaises(PolicyDefinitionError):
                        load_owned_modules(root / "policy")
                    self.assertNotEqual(node_locator(root).returncode, 0)

    def test_active_coordinates_and_refusals_are_consistent(self):
        with tempfile.TemporaryDirectory(prefix="uo-active-core-parity-") as directory:
            fixture = Path(directory)
            policy = fixture / "policy"
            policy.mkdir()
            record = policy / "activation.ttl"
            record.write_text(
                registry_fixture().serialize(format="turtle"), encoding="utf-8"
            )
            self.assert_same_selection(fixture)
            for name, change in (
                (
                    "missing membership",
                    lambda graph: graph.remove(
                        (UOA.ActiveSet, UOP.module, CORE_MODULE)
                    ),
                ),
                (
                    "escaping path",
                    lambda graph: graph.set(
                        (
                            CORE_MODULE,
                            UOP.activeArtifactPath,
                            Literal("src/universal/core/../20310523"),
                        )
                    ),
                ),
                (
                    "dishonest version",
                    lambda graph: graph.set(
                        (CORE_MODULE, UOP.activeVersionIri, URIRef(CORE + "/20310522"))
                    ),
                ),
                (
                    "missing working path",
                    lambda graph: graph.remove((CORE_MODULE, UOP.workingPath, None)),
                ),
                (
                    "repeated working path",
                    lambda graph: graph.set(
                        (
                            EXTENDED_MODULE,
                            UOP.workingPath,
                            Literal("core/universal-core.owl"),
                        )
                    ),
                ),
                (
                    "Core path assigned to Extended",
                    lambda graph: graph.set(
                        (
                            EXTENDED_MODULE,
                            UOP.activeArtifactPath,
                            Literal("src/universal/core/20310523"),
                        )
                    ),
                ),
                (
                    "missing label",
                    lambda graph: graph.remove((EXTENDED_MODULE, RDFS.label, None)),
                ),
                (
                    "literal namespace",
                    lambda graph: graph.set(
                        (EXTENDED_MODULE, UOP.ownedNamespace, Literal("not an IRI"))
                    ),
                ),
                (
                    "missing namespace",
                    lambda graph: graph.remove(
                        (EXTENDED_MODULE, UOP.ownedNamespace, None)
                    ),
                ),
                (
                    "bad non-Core digest",
                    lambda graph: graph.set(
                        (
                            EXTENDED_MODULE,
                            UOP.activeContentDigest,
                            Literal("sha256:" + "A" * 64),
                        )
                    ),
                ),
                (
                    "bad non-Core date",
                    lambda graph: graph.set(
                        (
                            EXTENDED_MODULE,
                            UOP.activeArtifactPath,
                            Literal("src/universal/extended/20310230"),
                        )
                    ),
                ),
            ):
                with self.subTest(mutation=name):
                    malformed = registry_fixture()
                    change(malformed)
                    record.write_text(
                        malformed.serialize(format="turtle"), encoding="utf-8"
                    )
                    with self.assertRaises(PolicyDefinitionError):
                        load_owned_modules(policy)
                    self.assertNotEqual(node_locator(fixture).returncode, 0)
