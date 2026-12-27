from __future__ import annotations

import shutil
from typing import Any

import httpx
from fastapi import HTTPException

from config import (
    ENABLE_LOCAL_FFMPEG,
    EXTERNAL_MEDIA_WORKER_SECRET,
    EXTERNAL_MEDIA_WORKER_URL,
)

VIDEO_OUTPUTS = ["mp4", "webm"]
AUDIO_OUTPUTS = ["mp3", "wav", "m4a", "ogg"]


def is_media_engine_available() -> tuple[bool, str]:
    if EXTERNAL_MEDIA_WORKER_URL:
        return True, "external-worker"
    if ENABLE_LOCAL_FFMPEG and shutil.which("ffmpeg"):
        return True, "local-ffmpeg"
    return False, "unavailable"


async def process_external_media(
    *,
    operation: str,
    source_url: str,
    filename: str,
    source_ext: str,
    target_format: str,
    preset: str = "balanced",
    settings: dict[str, Any] | None = None,
) -> tuple[bytes, str, dict[str, Any]]:
    available, mode = is_media_engine_available()
    if not available or mode != "external-worker":
        raise HTTPException(
            status_code=501,
            detail=(
                "Audio and video conversion/compression requires configuring EXTERNAL_MEDIA_WORKER_URL "
                "(Vercel serverless functions do not run FFmpeg media transcoding)."
            ),
        )

    headers = {"Content-Type": "application/json"}
    if EXTERNAL_MEDIA_WORKER_SECRET:
        headers["Authorization"] = f"Bearer {EXTERNAL_MEDIA_WORKER_SECRET}"

    payload = {
        "operation": operation,
        "sourceUrl": source_url,
        "filename": filename,
        "sourceFormat": source_ext,
        "targetFormat": target_format,
        "preset": preset,
        "settings": settings or {},
    }

    try:
        async with httpx.AsyncClient(timeout=240.0) as client:
            response = await client.post(f"{EXTERNAL_MEDIA_WORKER_URL}/process", json=payload, headers=headers)
        if response.status_code >= 400:
            detail = "External media worker failed to process this file."
            try:
                err_json = response.json()
                if isinstance(err_json, dict) and err_json.get("detail"):
                    detail = str(err_json["detail"])
            except Exception:
                pass
            raise HTTPException(status_code=response.status_code, detail=detail)

        content_type = response.headers.get("content-type", "application/octet-stream")
        return response.content, content_type, {"workerMode": mode}
    except httpx.TimeoutException:
        raise HTTPException(status_code=504, detail="Media conversion timed out at the external worker.") from None
    except httpx.HTTPError:
        raise HTTPException(status_code=502, detail="Could not reach the configured external media worker.") from None
