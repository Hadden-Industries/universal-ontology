#!/usr/bin/env python3
"""
Python runner to upload compiled static web assets to AWS S3.

Publication is gated: the exact active ontology artifacts must carry a current
qualification receipt from the SHACL editing policy, and their derived dist/
copies must match those bytes, or nothing is uploaded.
"""

import argparse
import fnmatch
import hashlib
import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
from collections.abc import Iterator
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from ontology_policy.publication import (  # noqa: E402
    PublicationRefusal,
    check_repository_publication,
)

SCRIPT_DIRECTORY = Path(__file__).resolve().parent
HELPER_RELATIVE_PATH = Path("amazon-aws/scripts/upload_to_s3.py")
HELPER_REVISION = "de83e0c8fb1cf27a3e1571c572cf8ffd99a44958"
HELPER_INPUTS = {
    "scripts/upload_to_s3.py": (
        "b425d745a6ada4c169b896c436c3cfcd2e38cdb6a5dff2034fc730062cd2e3d1",
        131_339,
    ),
    "scripts/_python_runtime.py": (
        "2b10076ec64442d7332e546a3ce0f689347c379e259af46f25a3e6821ed7cef5",
        830,
    ),
    ".python-version": (
        "7ee65e010e44e76368fd206dc1a9b566673af376bfbde1ebd9dc6a8454313f7e",
        10,
    ),
}
READBACK_SCRIPT = "_s3_publication_readback.py"
BUCKET = "haddenindustries-com-static-assets"
REGION = "eu-west-1"
PREFIX = "ontology"
EXCLUDED = "external/*.url"
DISTRIBUTION = "E5R9EPFOCX1JR"
TARGET = {"bucket": BUCKET, "prefix": PREFIX, "uri": f"s3://{BUCKET}/{PREFIX}"}


def _helper_candidates(repository_root: Path) -> Iterator[Path]:
    """Find the supplier beside either the current or the main checkout."""
    adjacent = repository_root.parent / HELPER_RELATIVE_PATH
    yield adjacent
    try:
        common = subprocess.run(
            ["git", "-C", str(repository_root), "rev-parse", "--git-common-dir"],
            capture_output=True,
            text=True,
            check=True,
            encoding="utf-8",
        ).stdout.strip()
        main_repository = (repository_root / common).resolve().parent
    except OSError, subprocess.CalledProcessError:
        return
    fallback = main_repository.parent / HELPER_RELATIVE_PATH
    if fallback != adjacent:
        yield fallback


def locate_helper_script(repository_root: Path = SCRIPT_DIRECTORY.parent) -> Path:
    for candidate in _helper_candidates(repository_root):
        if candidate.is_file() or (candidate.parent.parent / ".git").exists():
            return candidate
    return repository_root.parent / HELPER_RELATIVE_PATH


HELPER_SCRIPT_PATH = locate_helper_script()


def _read_helper_file(path: Path, limit: int) -> bytes:
    try:
        if path.resolve() != path or not path.is_file():
            return b""
        with path.open("rb") as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
                return b""
            return stream.read(limit + 1)
    except OSError:
        return b""


def _matches_supplier(inputs: dict[str, bytes]) -> bool:
    return all(
        len(inputs[name]) <= limit
        and hashlib.sha256(inputs[name].replace(b"\r\n", b"\n")).hexdigest() == digest
        for name, (digest, limit) in HELPER_INPUTS.items()
    )


def _pinned_helper_inputs(checkout: Path) -> dict[str, bytes]:
    command = ["git", "--no-replace-objects", "--no-lazy-fetch", "-C", str(checkout)]
    try:
        toplevel = subprocess.check_output(
            [*command, "rev-parse", "--show-toplevel"], encoding="utf-8"
        ).strip()
        if Path(toplevel).resolve() != checkout:
            raise PublicationRefusal(f"Expected an amazon-aws checkout at {checkout}")
        return {
            name: subprocess.check_output(
                [*command, "cat-file", "blob", f"{HELPER_REVISION}:{name}"]
            )
            for name in HELPER_INPUTS
        }
    except (OSError, subprocess.CalledProcessError) as error:
        raise PublicationRefusal(
            f"Cannot read pinned amazon-aws helper {HELPER_REVISION} from {checkout}."
        ) from error


def snapshot_helper(upload_script: Path, destination: Path) -> Path:
    """Execute only verified helper and runtime files captured in private custody."""
    checkout = upload_script.parent.parent.resolve()
    inputs = {
        name: _read_helper_file(checkout / name, limit)
        for name, (_, limit) in HELPER_INPUTS.items()
    }
    if not _matches_supplier(inputs):
        inputs = _pinned_helper_inputs(checkout)
        if not _matches_supplier(inputs):
            raise PublicationRefusal(
                f"Supplier bytes differ from assessed amazon-aws {HELPER_REVISION}."
            )
    for name, data in inputs.items():
        path = destination / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
    return destination / "scripts/upload_to_s3.py"


def select_helper(upload_script: Path, destination: Path) -> tuple[Path, str]:
    """Prefer the selected checkout, with a fallback if its assessed bytes are absent."""
    try:
        return snapshot_helper(upload_script, destination), helper_interpreter(
            upload_script
        )
    except PublicationRefusal:
        for alternate in _helper_candidates(SCRIPT_DIRECTORY.parent):
            if alternate != upload_script and (
                alternate.is_file() or (alternate.parent.parent / ".git").exists()
            ):
                return snapshot_helper(alternate, destination), helper_interpreter(
                    alternate
                )
        raise


def _raise_walk_error(error: OSError) -> None:
    raise error


def _tree_identity(root: Path) -> dict[str, str]:
    """Capture all upload bytes, refusing links before copying or invoking the helper."""
    if root.is_symlink() or root.is_junction():
        raise PublicationRefusal(f"Linked upload root: {root}")
    identity = {}
    for directory, subdirectories, files in root.walk(on_error=_raise_walk_error):
        for name in subdirectories + files:
            path = directory / name
            if path.is_symlink() or path.is_junction():
                raise PublicationRefusal(f"Linked upload candidate: {path}")
        for name in files:
            path = directory / name
            if not stat.S_ISREG(path.lstat().st_mode):
                raise PublicationRefusal(f"Non-regular upload candidate: {path}")
            with path.open("rb") as stream:
                identity[path.relative_to(root).as_posix()] = hashlib.file_digest(
                    stream, "sha256"
                ).hexdigest()
    return identity


def prepare_publication_candidate(
    repository: Path,
) -> tuple[Path, Path, dict[str, str]]:
    """Snapshot the complete built tree and reject mutation during preparation; never regenerate."""
    live = repository / "dist"
    before = _tree_identity(live)
    parent = repository / ".sdlc/runtime/policy-reports/publication-candidates"
    for component in (parent, *parent.parents):
        if component.is_symlink() or component.is_junction():
            raise PublicationRefusal(
                f"Linked publication snapshot directory: {component}"
            )
        if component == repository:
            break
    parent.mkdir(parents=True, exist_ok=True)
    owned = Path(tempfile.mkdtemp(prefix="website-", dir=parent))
    candidate = owned / "dist"
    # Failed candidates remain available for diagnosis; they are never passed to the upload helper.
    shutil.copytree(live, candidate, symlinks=True)
    if before != _tree_identity(live) or before != _tree_identity(candidate):
        raise PublicationRefusal(
            "Website output changed while preparing the upload snapshot."
        )
    check_repository_publication(repository=repository, dist_directory=candidate)
    return owned, candidate, before


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    """Parse repository-specific deployment options."""
    parser = argparse.ArgumentParser(
        description="Deploy compiled ontology website assets to AWS S3."
    )
    parser.add_argument(
        "--force",
        action="store_true",
        help=(
            "Upload every local file regardless of its remote checksum. "
            "Does not enable complete remote deletion or relax deletion safeguards."
        ),
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Inspect the qualified mirror plan without changing S3 or CloudFront.",
    )
    return parser.parse_args(argv)


def helper_interpreter(upload_script: Path) -> str:
    """The interpreter that carries the helper's own dependencies (awscrt).

    The amazon-aws repository keeps them in its ``.venv``; this repository's
    environment is hash-locked to the ontology toolchain and deliberately does
    not carry them. Fall back to the current interpreter when that venv is absent.
    """
    repository = upload_script.parent.parent.resolve()
    for candidate in (
        repository / ".venv" / "Scripts" / "python.exe",
        repository / ".venv" / "bin" / "python",
    ):
        if candidate.is_file():
            return str(candidate)
    return sys.executable


def build_upload_command(
    upload_script: Path,
    local_directory: Path,
    *,
    force: bool,
    interpreter: str | None = None,
    dry_run: bool = False,
) -> list[str]:
    """Build the underlying amazon-aws upload-helper command."""
    command = [
        interpreter or sys.executable,
        "-B",
        "-E",
        str(upload_script),
        str(local_directory),
        "--region",
        REGION,
        "--bucket",
        BUCKET,
        "--prefix",
        PREFIX,
        "--exclude",
        EXCLUDED,
        "--delete",
        "--json",
        "--invalidate-cloudfront",
        "--cloudfront-distribution-id",
        DISTRIBUTION,
    ]

    if force:
        command.extend(["--compare-mode", "force"])
    if dry_run:
        command.append("--dry-run")

    return command


def run_upload(command: list[str], keys: set[str], *, dry_run: bool) -> dict:
    """Require the helper to account for the sealed candidate and exact target."""
    process = subprocess.run(
        command, check=False, stdout=subprocess.PIPE, encoding="utf-8"
    )
    try:
        report = json.loads(process.stdout)
        if (
            report["schema_version"] != 1
            or report["destination"] != TARGET
            or report["dry_run"] is not dry_run
        ):
            raise ValueError(
                "S3 helper reported an unexpected deployment target or mode."
            )
        result = report["result"]
        if process.returncode:
            if result is not None and not dry_run:
                counts = result["counts"]
                print(
                    f"S3 acknowledged {counts['uploaded']} uploads and "
                    f"{counts['deleted']} deletions before the failure.",
                    file=sys.stderr,
                )
            raise subprocess.CalledProcessError(process.returncode, command)
        if report["status"] != "success":
            raise ValueError("S3 helper did not report a successful run.")
        actions = {"skipped", "would_upload" if dry_run else "uploaded"}
        transfers = result["transfers"]
        if (
            len(transfers) != len(keys)
            or {item["key"] for item in transfers} != keys
            or any(item["action"] not in actions for item in transfers)
        ):
            raise ValueError(
                "S3 helper did not account for the complete publication candidate."
            )
        return result
    except (KeyError, TypeError, ValueError) as error:
        if process.returncode:
            print(f"S3 helper outcome unavailable. {error}", file=sys.stderr)
            raise subprocess.CalledProcessError(process.returncode, command) from error
        raise ValueError(f"S3 helper outcome could not be verified. {error}") from error


def run_readback(
    readback: Path, local_directory: Path, interpreter: str, keys: set[str]
) -> None:
    names = sorted(key.removeprefix(f"{PREFIX}/") for key in keys)
    subprocess.run(
        [
            interpreter,
            "-B",
            "-E",
            str(readback),
            str(local_directory),
            "--bucket",
            BUCKET,
            "--region",
            REGION,
            "--prefix",
            PREFIX,
            "--exclude",
            EXCLUDED,
        ],
        input=json.dumps(names),
        encoding="utf-8",
        check=True,
    )


def main(argv: list[str] | None = None) -> None:
    args = parse_args(argv)

    upload_script = HELPER_SCRIPT_PATH
    if (
        not upload_script.is_file()
        and not (upload_script.parent.parent / ".git").exists()
    ):
        print(f"[ERROR] Helper script not found at '{upload_script}'", file=sys.stderr)
        sys.exit(1)

    try:
        verdict = check_repository_publication(repository=SCRIPT_DIRECTORY.parent)
    except PublicationRefusal as refusal:
        print(f"PUBLICATION_REFUSED: {refusal}", file=sys.stderr)
        sys.exit(2)
    print(
        f"Publication gate: {verdict.receipt_purpose} qualification covers {len(verdict.bound_artifacts)} active artifact(s); policy {verdict.policy_identity}."
    )

    try:
        owned, local_directory, candidate_identity = prepare_publication_candidate(
            SCRIPT_DIRECTORY.parent
        )
    except (PublicationRefusal, OSError) as refusal:
        print(f"PUBLICATION_REFUSED: {refusal}", file=sys.stderr)
        sys.exit(2)
    try:
        helper, interpreter = select_helper(upload_script, owned / "helper")
        readback = helper.with_name(READBACK_SCRIPT)
        if not args.dry_run:
            shutil.copyfile(SCRIPT_DIRECTORY / READBACK_SCRIPT, readback)
        # Recheck the isolated candidate immediately before starting the external helper.
        check_repository_publication(
            repository=SCRIPT_DIRECTORY.parent, dist_directory=local_directory
        )
        if _tree_identity(local_directory) != candidate_identity:
            raise PublicationRefusal(
                "The sealed upload snapshot changed before upload."
            )
        keys = {
            f"{PREFIX}/{name}"
            for name in candidate_identity
            if not fnmatch.fnmatch(name, EXCLUDED)
        }
        print(f"Using pinned amazon-aws helper {HELPER_REVISION}.", flush=True)
        command = build_upload_command(
            helper,
            local_directory,
            force=args.force,
            interpreter=interpreter,
            dry_run=args.dry_run,
        )
        result = run_upload(command, keys, dry_run=args.dry_run)
        if args.dry_run:
            counts = result["counts"]
            print(
                f"Preview complete. {counts['would_upload']} uploads and "
                f"{counts['would_delete']} deletions proposed."
            )
        else:
            invalidation = result["cloudfront"]
            if (
                invalidation["requested"] is not True
                or invalidation["status"]
                not in {
                    "completed",
                    "not_required",
                }
                or (
                    invalidation["status"] == "completed"
                    and invalidation["distribution_id"] != DISTRIBUTION
                )
            ):
                raise ValueError("Current-run CloudFront invalidation is unresolved.")
            if _tree_identity(local_directory) != candidate_identity:
                raise PublicationRefusal(
                    "The sealed upload snapshot changed during upload."
                )
            run_readback(readback, local_directory, interpreter, keys)
            print(f"SUCCESS: S3 mirror verified {len(keys)} files.")
    except PublicationRefusal as refusal:
        print(f"PUBLICATION_REFUSED: {refusal}", file=sys.stderr)
        print(f"Candidate retained at {owned}", file=sys.stderr)
        sys.exit(2)
    except subprocess.CalledProcessError as error:
        print(f"Candidate retained at {owned}", file=sys.stderr)
        sys.exit(error.returncode)
    except (OSError, KeyError, TypeError, ValueError) as error:
        print(f"Publication verification failed. {error}", file=sys.stderr)
        print(f"Candidate retained at {owned}", file=sys.stderr)
        sys.exit(1)

    shutil.rmtree(owned)


if __name__ == "__main__":
    main()
