"""Publication gate: only a qualified, unchanged active set may be uploaded.

The signed website recipe uses this gate before sealing a candidate.
It refuses a missing, non-qualifying or diagnostic
receipt; any active artifact whose bytes differ from the qualified digest; a
policy, authority or lock identity that changed since qualification; a module
set that is only partly covered; and a derived `dist/` copy that differs from
the exact source bytes. It never repairs anything.
"""

from __future__ import annotations

import json
import shutil
import subprocess
from dataclasses import dataclass
from pathlib import Path

from .authorities import authority_identities
from .modules import PolicyDefinitionError, load_owned_modules
from .namespaces import REPOSITORY_ROOT
from .policy import load_policy
from .reports import RECEIPT_FILENAME, lock_identity
from .snapshots import InputError, ModuleSource, read_activated_module


class PublicationRefusal(Exception):
    """The publication boundary refused the candidate; nothing is uploaded."""


@dataclass(frozen=True)
class GateVerdict:
    receipt_purpose: str
    bound_artifacts: tuple[str, ...]
    policy_identity: str


def check_publication_gate(
    *,
    report_directory: Path,
    active_sources: tuple[ModuleSource, ...],
    policy_identity: str,
    authority_identities: tuple,
    lock_identity: str,
    dist_directory: Path,
) -> GateVerdict:
    receipt_path = report_directory / RECEIPT_FILENAME
    if not receipt_path.is_file():
        raise PublicationRefusal(
            f"No qualification receipt at {receipt_path}; run the latest-active or candidate qualification first."
        )
    receipt = json.loads(receipt_path.read_text(encoding="utf-8"))
    if receipt.get("receiptVersion") != 1:
        raise PublicationRefusal("Unsupported qualification receipt version.")
    if receipt.get("qualifies") is not True:
        raise PublicationRefusal("The receipt does not qualify activation.")
    if receipt.get("purpose") not in ("latest-active", "candidate"):
        raise PublicationRefusal(
            f"The receipt purpose {receipt.get('purpose')!r} is diagnostic; a qualification purpose is required."
        )
    if receipt.get("policyIdentity") != policy_identity:
        raise PublicationRefusal(
            "The policy changed since qualification; re-qualify before publishing."
        )
    recorded_authorities = {
        (a["name"], a["digest"]) for a in receipt.get("authorities", [])
    }
    if recorded_authorities != set(authority_identities):
        raise PublicationRefusal(
            "The authority snapshots changed since qualification; re-qualify before publishing."
        )
    if receipt.get("lockIdentity") != lock_identity:
        raise PublicationRefusal(
            "The dependency lock changed since qualification; re-qualify before publishing."
        )
    recorded_modules = receipt.get("modules", [])
    qualified = {m["module"]: m for m in recorded_modules}
    active = {str(source.module.iri): source for source in active_sources}
    if (
        not active
        or len(active) != len(active_sources)
        or len(qualified) != len(recorded_modules)
    ):
        raise PublicationRefusal(
            "Activation and qualification require unique, nonempty module sets."
        )
    bound = []
    for module_iri, source in sorted(active.items()):
        artifact = source.locator
        entry = qualified.get(module_iri)
        if entry is None:
            raise PublicationRefusal(
                f"Module {module_iri} is not covered by the receipt; the module set is only partly prepared."
            )
        if entry["locator"] != artifact:
            raise PublicationRefusal(
                f"Module {module_iri} was qualified as {entry['locator']} but the active artifact is {artifact}."
            )
        current = source.digest
        if current != entry["digest"]:
            raise PublicationRefusal(
                f"{artifact} differs from the qualified bytes ({entry['digest']} recorded, {current} now)."
            )
        derived = (
            dist_directory / artifact.split("/", 1)[1]
            if artifact.startswith("src/")
            else dist_directory / artifact
        )
        if not derived.is_file() or derived.read_bytes() != source.raw:
            raise PublicationRefusal(
                f"The derived output {derived} does not match the qualified source bytes of {artifact}; rebuild before publishing."
            )
        bound.append(artifact)
    if qualified.keys() != active.keys():
        raise PublicationRefusal(
            "The qualification receipt covers a different active module set."
        )
    return GateVerdict(receipt["purpose"], tuple(bound), policy_identity)


def check_repository_publication(
    repository: Path = REPOSITORY_ROOT,
    report_directory: Path | None = None,
    authorities_directory: Path | None = None,
    dist_directory: Path | None = None,
    node_executable: Path | None = None,
) -> GateVerdict:
    """Gate the real repository: recorded active artifacts, current policy, authorities and lock."""
    policy_directory = repository / "policy"
    policy = load_policy(policy_directory)
    if report_directory is None:
        report_directory = repository / ".sdlc/runtime/policy-reports"
    if authorities_directory is None:
        authorities_directory = policy_directory / "authorities"
    from .validation import required_authorities

    required = required_authorities(policy)
    try:
        active = tuple(
            read_activated_module(module, repository)
            for module in load_owned_modules(policy_directory)
        )
    except (InputError, PolicyDefinitionError) as error:
        raise PublicationRefusal(
            f"Active ontology identity refused: {error}"
        ) from error
    candidate = dist_directory if dist_directory is not None else repository / "dist"
    verdict = check_publication_gate(
        report_directory=report_directory,
        active_sources=active,
        policy_identity=policy.identity,
        authority_identities=authority_identities(authorities_directory, required)
        if required
        else (),
        lock_identity=lock_identity(repository),
        dist_directory=candidate,
    )
    node = str(node_executable) if node_executable is not None else shutil.which("node")
    if node is None:
        raise PublicationRefusal(
            "Node.js is required to verify full ontology build evidence."
        )
    try:
        result = subprocess.run(
            [
                node,
                str(repository / "scripts/verifyFullOntologyBuild.js"),
                "--repository",
                str(repository),
                "--output",
                str(candidate),
                "--reports",
                str(report_directory),
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=120,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        raise PublicationRefusal(
            f"Full ontology build verification unavailable: {error}"
        ) from error
    if result.returncode:
        raise PublicationRefusal(
            f"Full ontology build refused: {result.stderr.strip()}"
        )
    return verdict
