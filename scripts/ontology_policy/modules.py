"""Reviewed owned modules and their latest active versions (policy/activation.ttl)."""

from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import date
from pathlib import Path

from rdflib import RDF, RDFS, Graph, Literal, URIRef

from .namespaces import ACTIVATION_FILENAME, POLICY_DIRECTORY, UOA, UOP

PUBLIC_ONTOLOGY_ROOT = "https://haddenindustries.com/ontology/"


class PolicyDefinitionError(Exception):
    """The policy or activation graph is unusable; exit status 2, never a policy result."""


@dataclass(frozen=True)
class OwnedModule:
    iri: URIRef
    label: str
    ontology_iri: URIRef
    owned_namespaces: tuple[str, ...]
    working_path: str
    active_version_iri: URIRef | None
    active_artifact_path: str | None
    active_content_digest: str | None = (
        None  # sha256 of the activated artifact bytes, recorded at activation
    )
    iso_naming: bool = False

    def owns(self, subject: URIRef) -> bool:
        text = str(subject)
        return any(text.startswith(namespace) for namespace in self.owned_namespaces)


def require_active_identity(module: OwnedModule) -> tuple[str, URIRef, str]:
    """Return one reviewed dated locator, authored version IRI and byte digest."""
    path = module.active_artifact_path
    version = module.active_version_iri
    digest = module.active_content_digest
    if not path or not isinstance(version, URIRef) or not digest:
        raise PolicyDefinitionError(f"{module.iri} has an incomplete active identity.")
    if not re.fullmatch(r"src/(?:[A-Za-z0-9_-]+/)+[0-9]{8}", path):
        raise PolicyDefinitionError(f"{module.iri} has an invalid active path: {path}.")
    family, version_date = path[4:].rsplit("/", 1)
    try:
        date.fromisoformat(version_date)
    except ValueError as error:
        raise PolicyDefinitionError(
            f"{module.iri} has an invalid active date."
        ) from error
    if (
        str(module.ontology_iri).removesuffix("/") != PUBLIC_ONTOLOGY_ROOT + family
        or str(version).removesuffix("/") != PUBLIC_ONTOLOGY_ROOT + path[4:]
    ):
        raise PolicyDefinitionError(
            f"{module.iri} active path, version and ontology IRI disagree."
        )
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", digest):
        raise PolicyDefinitionError(f"{module.iri} has an invalid active digest.")
    return path, version, digest


def _single(graph: Graph, subject: URIRef, predicate: URIRef, *, required: bool = True):
    values = list(graph.objects(subject, predicate))
    if len(values) > 1:
        raise PolicyDefinitionError(
            f"{subject} has {len(values)} values for {predicate}; expected one."
        )
    if not values:
        if required:
            raise PolicyDefinitionError(f"{subject} lacks {predicate}.")
        return None
    return values[0]


def load_owned_modules(
    policy_directory: Path = POLICY_DIRECTORY,
) -> tuple[OwnedModule, ...]:
    """Read the reviewed module registry; every module must be fully described."""
    graph = Graph().parse(policy_directory / ACTIVATION_FILENAME, format="turtle")
    members = set(graph.objects(UOA.ActiveSet, UOP.module))
    owned = set(graph.subjects(RDF.type, UOP.OwnedModule))
    if (
        (UOA.ActiveSet, RDF.type, UOP.ActiveSet) not in graph
        or not members
        or members != owned
    ):
        missing = sorted(str(iri) for iri in owned - members)
        unknown = sorted(str(iri) for iri in members - owned)
        raise PolicyDefinitionError(
            f"Current ActiveSet must account for every owned module (missing: {missing}, unknown: {unknown})."
        )
    modules = []
    for module_iri in sorted(members, key=str):
        namespace_terms = list(graph.objects(module_iri, UOP.ownedNamespace))
        if not namespace_terms or any(
            not isinstance(iri, URIRef) for iri in namespace_terms
        ):
            raise PolicyDefinitionError(f"{module_iri} declares no owned namespace.")
        ontology_iri = _single(graph, module_iri, UOP.ontologyIri)
        active_version = _single(graph, module_iri, UOP.activeVersionIri)
        active_path = _single(graph, module_iri, UOP.activeArtifactPath)
        active_digest = _single(graph, module_iri, UOP.activeContentDigest)
        working_path = _single(graph, module_iri, UOP.workingPath)
        label = _single(graph, module_iri, RDFS.label)
        if (
            not isinstance(module_iri, URIRef)
            or not isinstance(ontology_iri, URIRef)
            or not isinstance(active_version, URIRef)
            or not all(
                isinstance(value, Literal)
                for value in (active_path, active_digest, label, working_path)
            )
            or not re.fullmatch(
                r"(?:[A-Za-z0-9_-]+/)+[A-Za-z0-9_.-]+\.owl", str(working_path)
            )
        ):
            raise PolicyDefinitionError(f"{module_iri} has invalid registry terms.")
        module = OwnedModule(
            iri=module_iri,
            label=str(label),
            ontology_iri=ontology_iri,
            owned_namespaces=tuple(sorted(map(str, namespace_terms))),
            working_path=str(working_path),
            active_version_iri=active_version,
            active_artifact_path=str(active_path),
            active_content_digest=str(active_digest),
            iso_naming=bool(
                _single(graph, module_iri, UOP.isoNaming, required=False) or False
            ),
        )
        require_active_identity(module)
        modules.append(module)
    for field in ("active_artifact_path", "working_path"):
        if len({getattr(module, field) for module in modules}) != len(modules):
            raise PolicyDefinitionError(f"Current ActiveSet repeats a {field} binding.")
    if len({str(module.ontology_iri).removesuffix("/") for module in modules}) != len(
        modules
    ):
        raise PolicyDefinitionError("Current ActiveSet repeats an ontology IRI.")
    return tuple(modules)


def module_for_working_path(
    modules: tuple[OwnedModule, ...], path: str
) -> OwnedModule | None:
    normalized = path.replace("\\", "/")
    for module in modules:
        if (
            module.working_path == normalized
            or module.active_artifact_path == normalized
        ):
            return module
    return None
