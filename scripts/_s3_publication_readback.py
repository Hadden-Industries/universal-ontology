"""Verify the managed S3 mirror using the captured supplier's content rules."""

import argparse
import json
import mimetypes
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from email.message import EmailMessage
from email.utils import parsedate_to_datetime
from pathlib import Path


def _aws_json(target, operation, *args):
    command = [
        "aws",
        "s3api",
        operation,
        "--bucket",
        target.bucket,
        "--output",
        "json",
        "--no-cli-pager",
        "--no-cli-auto-prompt",
        *target.cli_args,
        *args,
    ]
    result = subprocess.run(
        command,
        check=False,
        capture_output=True,
        encoding="utf-8",
        stdin=subprocess.DEVNULL,
    )
    if result.returncode:
        raise RuntimeError(f"S3 {operation} failed. {result.stderr.strip()[:500]}")
    return json.loads(result.stdout)


def _timestamp(value):
    try:
        timestamp = datetime.fromisoformat(value)
    except ValueError:
        timestamp = parsedate_to_datetime(value)
    if timestamp.tzinfo is None:
        raise ValueError(f"S3 timestamp has no timezone: {value!r}.")
    return timestamp.astimezone(timezone.utc)


def _inventory(target, exclude, supplier):
    objects = {}
    seen = set()
    prefix = target.prefix_with_slash
    response = _aws_json(target, "list-objects-v2", "--prefix", prefix)
    for item in response.get("Contents", []):
        key = item["Key"]
        if not key.startswith(prefix) or key in seen:
            raise ValueError(f"Unexpected S3 inventory key {key!r}.")
        seen.add(key)
        name = key.removeprefix(prefix)
        if supplier.is_excluded(name, name.rsplit("/", 1)[-1], (exclude,)):
            continue
        if not isinstance(item["ETag"], str) or not item["ETag"]:
            raise ValueError(f"S3 inventory has no ETag for {key!r}.")
        objects[key] = (item["ETag"], item["Size"], _timestamp(item["LastModified"]))
    return objects


def _matches_mime(content_type, path, key, supplier):
    if not isinstance(content_type, str):
        return False
    explicit = supplier.get_content_type(path, object_key=key)
    if explicit is not None:
        return content_type.casefold() == explicit.casefold()
    inferred, _ = mimetypes.guess_file_type(path)
    types = (
        {inferred.casefold()}
        if inferred
        else {"application/octet-stream", "binary/octet-stream"}
    )
    media_type, parameters, _ = content_type.partition(";")
    if media_type.strip().casefold() not in types:
        return False
    if not parameters or not media_type.strip().casefold().startswith("text/"):
        return True
    message = EmailMessage()
    try:
        message["Content-Type"] = content_type
    except ValueError:
        return False
    header = message["Content-Type"]
    return not header.defects and header.params.get("charset", "utf-8").casefold() in {
        "utf8",
        "utf-8",
    }


def _verify_object(target, supplier, key, path, identity):
    etag, size, modified = identity
    headers = _aws_json(
        target,
        "head-object",
        "--key",
        key,
        "--if-match",
        etag,
        "--checksum-mode",
        "ENABLED",
    )
    if (
        (headers["ETag"], headers["ContentLength"]) != (etag, size)
        or _timestamp(headers["LastModified"]).replace(microsecond=0)
        != modified.replace(microsecond=0)
        or path.stat().st_size != size
        or supplier.calculate_crc64nvme(path) != headers.get("ChecksumCRC64NVME")
    ):
        raise ValueError(f"S3 origin bytes or object identity differ for {key!r}.")
    if (
        not _matches_mime(headers.get("ContentType"), path, key, supplier)
        or headers.get("ContentDisposition") != supplier.get_content_disposition(path)
        or (headers.get("ContentEncoding") or "").casefold() not in {"", "identity"}
        or headers.get("CacheControl")
        or headers.get("WebsiteRedirectLocation")
    ):
        raise ValueError(f"S3 origin serving headers differ for {key!r}.")


def verify_mirror(source, names, target, exclude, supplier):
    expected = {target.key_for(name): source / name for name in sorted(names)}
    before = _inventory(target, exclude, supplier)
    if before.keys() != expected.keys():
        missing, extra = (
            expected.keys() - before.keys(),
            before.keys() - expected.keys(),
        )
        raise ValueError(
            f"S3 mirror inventory differs. {len(missing)} missing and {len(extra)} remote-only objects."
        )
    with ThreadPoolExecutor(max_workers=16) as pool:
        pending = [
            pool.submit(_verify_object, target, supplier, key, path, before[key])
            for key, path in expected.items()
        ]
        for read in pending:
            read.result()
    if _inventory(target, exclude, supplier) != before:
        raise ValueError("S3 mirror changed during readback.")
    print(
        f"S3 readback verified {len(expected)} objects by checksum and serving headers."
    )


def main():
    # This file executes beside the captured amazon-aws entry point.
    import upload_to_s3 as supplier

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("--bucket", required=True)
    parser.add_argument("--region", required=True)
    parser.add_argument("--prefix", required=True)
    parser.add_argument("--exclude", required=True)
    args = parser.parse_args()
    try:
        verify_mirror(
            args.source,
            json.load(sys.stdin),
            supplier.S3Target(args.bucket, args.prefix, args.region),
            args.exclude,
            supplier,
        )
    except (OSError, KeyError, TypeError, ValueError, RuntimeError) as error:
        print(f"S3 readback failed. {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
