"""Trusted validation context: run purpose, module identities and ownership facts.

The context is RDF in the reserved ``uoc:`` namespace. Authored ontology data
that uses that namespace is rejected as impersonation before any rule runs.
"""

from __future__ import annotations

from urllib.parse import urlsplit, urlunsplit

from ontology_run_purpose import RunPurpose
from rdflib import OWL, RDF, BNode, Graph, Literal, URIRef

from .changes import ChangeKind, classify_changes, deleted_subject_referrers
from .namespaces import UOC, UOP
from .snapshots import ModuleSource, module_ontology_headers, owned_subjects

ENTITY_KINDS = (
    OWL.Class,
    OWL.NamedIndividual,
    OWL.ObjectProperty,
    OWL.DatatypeProperty,
)


class ContextError(Exception):
    """Required facts are missing, contradictory or impersonated; exit status 2."""


RESERVED_NAMESPACES = (
    str(UOC),
    str(UOP),
    "https://haddenindustries.com/ontology/policy/authority/",
)


def reject_context_impersonation(source: ModuleSource) -> None:
    """Authored data may not carry context facts, policy vocabulary or authority membership."""
    for subject, predicate, obj in source.graph:
        for term in (subject, predicate, obj):
            if isinstance(term, URIRef) and str(term).startswith(RESERVED_NAMESPACES):
                raise ContextError(
                    f"{source.locator}: authored data uses a reserved policy namespace ({term}); "
                    "context and authority facts are supplied by the runner only."
                )


def module_version_iri(source: ModuleSource):
    """Return the version IRI only when the module declares a unique identity."""
    headers = module_ontology_headers(source)
    if len(headers) != 1:
        return None
    versions = list(source.graph.objects(headers[0], OWL.versionIRI))
    return (
        versions[0] if len(versions) == 1 and isinstance(versions[0], URIRef) else None
    )


def require_coherent_import_pins(sources: list[ModuleSource]) -> None:
    """Every owl:imports of an owned module must name the version of that module in this set.

    Foreign imports (SKOS, OWL-Time, ...) are outside the check. A stale or newer
    pin is a context error, never a silent substitution.
    """
    versions = {
        str(source.module.ontology_iri).removesuffix("/"): module_version_iri(source)
        for source in sources
    }
    families = sorted(versions, key=len, reverse=True)
    for source in sources:
        for header in source.graph.subjects(RDF.type, OWL.Ontology):
            for target in source.graph.objects(header, OWL.imports):
                if not isinstance(target, URIRef):
                    raise ContextError(
                        f"{source.locator}: owl:imports requires an IRI target."
                    )
                try:
                    parts = urlsplit(str(target))
                except ValueError as error:
                    raise ContextError(
                        f"{source.locator}: owl:imports {target} is not a valid IRI target."
                    ) from error
                iri = urlunsplit(
                    (parts.scheme, parts.netloc, parts.path.removesuffix("/"), "", "")
                )
                # Recognize the reviewed family boundary before matching its
                # exact pin. Empty or extra path segments remain owned imports;
                # an adjacent name such as core-other remains a foreign family.
                ontology = next(
                    (
                        family
                        for family in families
                        if iri == family or iri.startswith(family + "/")
                    ),
                    None,
                )
                if ontology is not None and (
                    iri == ontology or target != versions[ontology]
                ):
                    raise ContextError(
                        f"{source.locator}: owl:imports {target} does not match the version in this set "
                        f"({versions[ontology]}); use the exact dated import pin."
                    )


def build_validation_graph(
    sources: list[ModuleSource], purpose: RunPurpose, comparisons: dict | None = None
) -> tuple[Graph, Graph]:
    """Assemble the engine input: the union of all module graphs plus the context graph.

    The union is what the engine evaluates, so targets can combine ownership facts
    with asserted types. Blank nodes keep their in-process identity, so anonymous
    axioms are reachable from the context facts that name them. ``comparisons``
    maps a module IRI to the previous ``ModuleSource`` (or ``None`` when no
    comparison exists); change kinds are asserted only where a comparison is
    available, so an absent comparison is visible, never invented.
    """
    comparisons = comparisons or {}
    if not sources:
        raise ContextError(
            "No module sources were supplied; a nonempty corpus is required."
        )
    seen = set()
    for source in sources:
        reject_context_impersonation(source)
        if source.module.iri in seen:
            raise ContextError(
                f"Module {source.module.iri} appears more than once in one run."
            )
        seen.add(source.module.iri)

    require_coherent_import_pins(sources)

    context = Graph()
    run = UOC.run
    context.add((UOC.context, UOC.run, run))
    context.add((run, RDF.type, UOC.Run))
    context.add((run, UOC.purpose, purpose.iri))
    deleted = set()
    owned_by_module = {}
    for source in sources:
        module = source.module
        context.add((run, UOC.module, module.iri))
        context.add((module.iri, RDF.type, UOC.Module))
        context.add((module.iri, UOC.ontologyIri, module.ontology_iri))
        for namespace in module.owned_namespaces:
            context.add((module.iri, UOC.ownedNamespace, URIRef(namespace)))
        if module.iso_naming:
            context.add((module.iri, UOC.isoNaming, Literal(True)))
        context.add((module.iri, UOC.sourceDigest, Literal(source.digest)))
        context.add((module.iri, UOC.sourceLocator, Literal(source.locator)))
        owned_by_module[module.iri] = owned_subjects(source)
        for subject in owned_by_module[module.iri]:
            context.add((subject, UOC.ownedBy, module.iri))
        previous = comparisons.get(module.iri)
        if previous is None:
            context.add((module.iri, UOC.comparison, UOC.Unavailable))
            continue
        context.add((module.iri, UOC.comparison, UOC.Available))
        context.add(
            (
                module.iri,
                UOC.comparedWith,
                Literal(f"{previous.locator} {previous.digest}"),
            )
        )
        for subject, kind in classify_changes(source, previous).items():
            if kind == ChangeKind.DELETED:
                deleted.add(subject)
                context.add((module.iri, UOC.deletedSubject, subject))
            else:
                context.add(
                    (
                        subject,
                        UOC.changeKind,
                        {
                            ChangeKind.ADDED: UOC.Added,
                            ChangeKind.CHANGED: UOC.Changed,
                            ChangeKind.UNCHANGED: UOC.Unchanged,
                        }[kind],
                    )
                )

    # A survivor may precede the module that deletes its target. Resolve only
    # after classifying the complete set, against current source graphs alone.
    # Named ownership survives assertions made in another module's document;
    # blank-node ownership must retain its source-local provenance.
    named_owned = {
        subject
        for subject in context.subjects(UOC.ownedBy, None)
        if isinstance(subject, URIRef)
    }
    named_axiom_sources: dict[URIRef, set[URIRef | BNode]] = {}
    for source in sources:
        local_owned = owned_by_module[source.module.iri]
        for axiom, annotated_source in source.graph.subject_objects(
            OWL.annotatedSource
        ):
            # Only the named axiom crosses document boundaries. Anonymous
            # sources retain the identity and ownership of this attachment's
            # document; unrelated anonymous IDs never acquire global ownership.
            if isinstance(axiom, URIRef) and (
                annotated_source in named_owned
                or isinstance(annotated_source, BNode)
                and annotated_source in local_owned
            ):
                named_axiom_sources.setdefault(axiom, set()).add(annotated_source)
    for source in sources:
        for referrer, gone in deleted_subject_referrers(
            source, deleted, named_owned, named_axiom_sources
        ):
            context.add((referrer, UOC.refersToDeleted, gone))

    union = Graph()
    for source in sources:
        union += source.graph
    union += context
    return union, context
