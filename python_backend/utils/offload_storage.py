"""Strict allowlist validation for temporary Firebase and Cloudflare R2 URLs."""

import os
from urllib.parse import parse_qs, urlsplit


def is_allowed_offload_url(value: str) -> bool:
    if not isinstance(value, str) or not value:
        return False

    try:
        parsed = urlsplit(value)
    except ValueError:
        return False

    if parsed.scheme != "https" or not parsed.hostname:
        return False

    if parsed.hostname in {"firebasestorage.googleapis.com", "storage.googleapis.com"}:
        return True

    account_id = os.getenv("R2_ACCOUNT_ID", "").strip()
    bucket = os.getenv("R2_BUCKET", "").strip()
    expected_host = f"{account_id}.r2.cloudflarestorage.com" if account_id else ""
    if not expected_host or parsed.hostname != expected_host or not bucket:
        return False

    path_parts = [part for part in parsed.path.split("/") if part]
    query = parse_qs(parsed.query)
    return (
        len(path_parts) >= 2
        and path_parts[0] == bucket
        and bool(query.get("X-Amz-Signature"))
        and bool(query.get("X-Amz-Credential"))
    )
