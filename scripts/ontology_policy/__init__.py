"""Editing-policy validation for the Universal Ontology.

Canonical SHACL under ``policy/`` owns every editing obligation, value constraint
and severity. This package supplies only trusted facts (run purpose, module
identities, ownership, change kinds), executes the native engine and presents
results. Nothing here decides whether a value is acceptable.
"""

from ontology_run_purpose import RunPurpose

from .modules import OwnedModule, load_owned_modules
from .snapshots import ModuleSource, read_module_source

__all__ = [
    "ModuleSource",
    "OwnedModule",
    "RunPurpose",
    "ValidationOutcome",
    "load_owned_modules",
    "read_module_source",
    "validate_sources",
]


def __getattr__(name: str):
    """Load the public validation API only when a consumer requests it.

    Registry consumers need RDF ownership facts without initializing the SHACL
    engine or report stack. Existing validation imports retain their public API.
    """
    if name in {"ValidationOutcome", "validate_sources"}:
        from . import validation

        return getattr(validation, name)
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
