from __future__ import annotations

import os
from typing import Literal


def _int_env(name: str, default: int) -> int:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        parsed = int(raw)
        return parsed if parsed > 0 else default
    except ValueError:
        return default


# Direct multipart request/response limits (Vercel Serverless Function cap is 4.5 MB)
DIRECT_MAX_UPLOAD_BYTES = _int_env("DIRECT_MAX_UPLOAD_BYTES", 4 * 1024 * 1024)
DIRECT_MAX_OUTPUT_BYTES = _int_env("DIRECT_MAX_OUTPUT_BYTES", 4 * 1024 * 1024)

# Blob-backed pipeline limits (bypasses 4.5 MB request/response limit via Vercel Blob)
BLOB_MAX_UPLOAD_BYTES = _int_env("MAX_UPLOAD_MB", 25) * 1024 * 1024
BLOB_MAX_OUTPUT_BYTES = _int_env("MAX_OUTPUT_MB", 50) * 1024 * 1024

MAX_IMAGE_PIXELS = _int_env("MAX_IMAGE_PIXELS", 40_000_000)
MAX_PDF_IMAGE_PAGES = _int_env("MAX_PDF_IMAGE_PAGES", 25)
MAX_PDF_ZIP_UNCOMPRESSED_BYTES = _int_env("MAX_PDF_ZIP_UNCOMPRESSED_BYTES", 100 * 1024 * 1024)

EXTERNAL_MEDIA_WORKER_URL = os.environ.get("EXTERNAL_MEDIA_WORKER_URL", "").strip().rstrip("/")
EXTERNAL_MEDIA_WORKER_SECRET = os.environ.get("EXTERNAL_MEDIA_WORKER_SECRET", "").strip()
ENABLE_LOCAL_FFMPEG = os.environ.get("ENABLE_LOCAL_FFMPEG", "").strip() == "1"


def get_blob_access() -> Literal["public", "private"]:
    raw = os.environ.get("VERCEL_BLOB_ACCESS", "private").strip().lower()
    return "public" if raw == "public" else "private"


def get_internal_secret() -> str:
    for key in ("INTERNAL_API_SECRET", "SESSION_SECRET", "BLOB_READ_WRITE_TOKEN", "CRON_SECRET"):
        val = os.environ.get(key, "").strip()
        if val:
            return val
    if os.environ.get("VERCEL") == "1" or os.environ.get("NODE_ENV") == "production":
        return ""
    return "fc-local-dev-internal-secret"
