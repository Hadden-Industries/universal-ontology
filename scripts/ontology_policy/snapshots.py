"""Exact module snapshots: bytes, identity and the parsed graph of one owned module."""

from __future__ import annotations

import hashlib
import logging
import subprocess
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path

import rdflib
from rdflib import OWL, RDF, Graph, URIRef

from .modules import OwnedModule, require_active_identity
from .namespaces import REPOSITORY_ROOT


class InputError(Exception):
    """An input cannot be read or parsed; exit status 2, never a policy result."""


# Ill-typed literals are policy results, not parse noise; keep rdflib quiet.
logging.getLogger("rdflib.term").setLevel(logging.CRITICAL)

_FORMATS = {".ttl": "turtle", ".owl": "xml", ".rdf": "xml", ".xml": "xml", ".nt": "nt"}


def detect_format(locator: str, raw: bytes) -> str:
    suffix = Path(locator.split(":", 1)[-1]).suffix.lower()
    if suffix in _FORMATS:
        return _FORMATS[suffix]
    # Inspect the encoding marker only for syntax detection; captured bytes and
    # their reviewed digest retain the original UTF-8 BOM.
    head = raw.removeprefix(b"\xef\xbb\xbf").lstrip()[:200]
    return "xml" if head.startswith(b"<") else "turtle"


@dataclass(frozen=True)
class ModuleSource:
    """One module document with its exact identity."""

    module: OwnedModule
    locator: str
    raw: bytes
    graph: Graph = field(compare=False, hash=False, repr=False)

    @property
    def digest(self) -> str:
        return "sha256:" + hashlib.sha256(self.raw).hexdigest()


def module_ontology_headers(source: ModuleSource) -> tuple[URIRef, ...]:
    """Find headers belonging to this module, with its allowed terminal slash."""
    ontology = str(source.module.ontology_iri).removesuffix("/")
    return tuple(
        header
        for header in source.graph.subjects(RDF.type, OWL.Ontology)
        if isinstance(header, URIRef) and str(header).removesuffix("/") == ontology
    )


def owned_subjects(source: ModuleSource):
    """Owned subjects, the module's own ontology header and its axiom nodes.

    An IRI subject of any triple in this document is owned when it lies in one
    of the module's reviewed namespaces; the asserted type only selects which
    rules apply, so dropping a type can never remove a subject from ownership.
    Axioms are owned when their annotated source is an owned subject; anonymous
    axioms keep their original blank-node identity.
    """
    graph = source.graph
    module = source.module
    owned: set = set()
    for subject in set(graph.subjects()):
        if isinstance(subject, URIRef) and module.owns(subject):
            owned.add(subject)
    for subject in graph.subjects(RDF.type, OWL.Ontology):
        if isinstance(subject, URIRef) and str(subject).rstrip("/") == str(
            module.ontology_iri
        ).rstrip("/"):
            owned.add(subject)
    for axiom in graph.subjects(RDF.type, OWL.Axiom):
        for annotated in graph.objects(axiom, OWL.annotatedSource):
            if annotated in owned or (
                isinstance(annotated, URIRef) and module.owns(annotated)
            ):
                owned.add(axiom)
                break
    return owned


@contextmanager
def lexical_literals():
    """Parse with literal normalisation off and restore the caller's setting afterwards.

    pySHACL flips ``rdflib.NORMALIZE_LITERALS`` back to True after every
    validation, so the package-level default cannot be relied on at parse time.
    ``Z`` versus ``+00:00`` and date-only lexical forms are policy-relevant.
    """
    previous = rdflib.NORMALIZE_LITERALS
    rdflib.NORMALIZE_LITERALS = False
    try:
        yield
    finally:
        rdflib.NORMALIZE_LITERALS = previous


def parse_module_bytes(
    module: OwnedModule, locator: str, raw: bytes, rdf_format: str | None = None
) -> ModuleSource:
    graph = Graph()
    try:
        with lexical_literals():
            graph.parse(data=raw, format=rdf_format or detect_format(locator, raw))
    except Exception as exc:  # rdflib raises a wide variety of parser exceptions
        raise InputError(
            f"{locator}: cannot parse as RDF ({type(exc).__name__}: {exc})"
        ) from exc
    return ModuleSource(module=module, locator=locator, raw=raw, graph=graph)


def read_module_source(
    module: OwnedModule,
    path: Path | str,
    *,
    revision: str | None = None,
    repository: Path | None = None,
) -> ModuleSource:
    """Read exact bytes from the working tree, the index (``revision=""``) or a commit.

    ``revision`` follows ``git show`` syntax: ``""`` reads the staged blob and a
    commit-ish reads that commit's blob. The locator retains the identity used.
    """
    relative = str(path).replace("\\", "/")
    if revision is None:
        file_path = (repository / relative) if repository else Path(relative)
        if not file_path.is_file():
            raise InputError(f"{relative}: not a regular file")
        return parse_module_bytes(module, relative, file_path.read_bytes())
    spec = f"{revision}:{relative}"
    try:
        raw = subprocess.check_output(
            ["git", "show", spec], cwd=repository, stderr=subprocess.PIPE
        )
    except subprocess.CalledProcessError as exc:
        detail = exc.stderr.decode("utf-8", errors="replace").strip()
        raise InputError(f"git object {spec} is unavailable: {detail}") from exc
    return parse_module_bytes(module, spec, raw, detect_format(relative, raw))


def read_activated_module(
    module: OwnedModule,
    repository: Path = REPOSITORY_ROOT,
    *,
    max_bytes: int | None = None,
) -> ModuleSource:
    """Capture reviewed dated bytes once, optionally bounded, and verify before RDF parsing."""
    if max_bytes is not None and (
        isinstance(max_bytes, bool) or not isinstance(max_bytes, int) or max_bytes < 0
    ):
        raise ValueError("max_bytes must be a non-negative integer or None")
    path, version, digest = require_active_identity(module)
    root = repository.resolve()
    if not (root / path).resolve().is_relative_to(root):
        raise InputError(f"Active artifact {path} lies outside the repository.")
    file_path = root / path
    if not file_path.is_file():
        raise InputError(f"{path}: not a regular file")
    with file_path.open("rb") as handle:
        raw = handle.read() if max_bytes is None else handle.read(max_bytes + 1)
    if max_bytes is not None and len(raw) > max_bytes:
        raise InputError(f"{path} exceeds the maximum of {max_bytes} bytes.")
    captured_digest = "sha256:" + hashlib.sha256(raw).hexdigest()
    if captured_digest != digest:
        raise InputError(
            f"{path} no longer matches the activation record ({digest} recorded, {captured_digest} now)."
        )
    source = parse_module_bytes(module, path, raw)
    headers = module_ontology_headers(source)
    if len(headers) != 1 or set(source.graph.objects(headers[0], OWL.versionIRI)) != {
        version
    }:
        raise InputError(
            f"{path} must declare the reviewed ontology header and exact version IRI {version}."
        )
    return source
