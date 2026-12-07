"""Verify the native ontology publication receipts for an isolated website."""

import argparse
import json
from dataclasses import asdict
from pathlib import Path

from ontology_policy.publication import check_repository_publication


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repository", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--reports", type=Path, required=True)
    parser.add_argument("--node", type=Path, required=True)
    args = parser.parse_args()
    verdict = check_repository_publication(
        repository=args.repository,
        dist_directory=args.output,
        report_directory=args.reports,
        node_executable=args.node,
    )
    print(json.dumps(asdict(verdict)))


if __name__ == "__main__":
    main()
