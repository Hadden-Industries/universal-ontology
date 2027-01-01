"""Prepare repository-specific skill paths before the bundled planner fingerprints its candidates."""

import os
import re
import sys
from pathlib import Path

_SHARED = re.compile(rb"(?<![\w./-])\.\./_shared/([\w-]+\.(?:md|mjs))\b")


def project_brooks_paths(directory: Path) -> list[dict[str, str]]:
    """Cover plain prose and command arguments outside the native link grammar."""
    if directory.name not in {"brooks-review", "brooks-audit"}:
        return []
    entry = directory / "SKILL.md"
    original = entry.read_bytes()
    changes = []

    def replace(match):
        relative = b"references/_shared/" + match[1]
        changes.append(
            {
                "kind": "rewrite-reference",
                "file": "SKILL.md",
                "from": match[0].decode(),
                "to": relative.decode(),
            }
        )
        return relative

    updated = _SHARED.sub(replace, original)
    if b"../_shared/" in updated:
        raise ValueError(f"Unrecognized shared path in {entry}")
    for path in re.findall(rb"references/_shared/[\w-]+\.(?:md|mjs)\b", updated):
        target = directory / path.decode()
        if not target.is_file() or not target.resolve().is_relative_to(
            directory.resolve()
        ):
            raise ValueError(f"Missing local Brooks resource: {target}")
    if updated != original:
        entry.write_bytes(updated)
    return changes


def main():
    sys.path.insert(
        0, str(Path(__file__).resolve().parents[1] / "tools" / "repository-skills.pyz")
    )
    from repository_skill_reconciliation import cli, remote_sources

    normalize = remote_sources.normalize_shared_resources

    def normalize_candidate(output, source, root):
        changes = normalize(output, source, root)
        return changes + project_brooks_paths(output)

    remote_sources.normalize_shared_resources = normalize_candidate
    if os.name == "nt":
        # The Skills CLI resolves a relative "nul" against its working directory.
        # Keep Git configuration isolated with an absolute, empty per-run file.
        environment = remote_sources._environment

        def windows_environment(workspace):
            settings = environment(workspace)
            empty = workspace / "empty.gitconfig"
            empty.touch(exist_ok=False)
            settings["GIT_CONFIG_GLOBAL"] = str(empty.resolve())
            return settings

        remote_sources._environment = windows_environment
    return cli.main(["plan", *sys.argv[1:]])


if __name__ == "__main__":
    raise SystemExit(main())
