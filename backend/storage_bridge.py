from __future__ import annotations

import os
from typing import Any, Literal

import httpx
from fastapi import HTTPException
from vercel import blob as vercel_blob


def _has_python_blob_credentials() -> bool:
    if os.environ.get("BLOB_READ_WRITE_TOKEN") or os.environ.get("VERCEL_BLOB_READ_WRITE_TOKEN"):
        return True
    if os.environ.get("BLOB_STORE_ID") and os.environ.get("VERCEL_OIDC_TOKEN"):
        return True
    return False


async def fetch_source_bytes(
    *,
    storage_mode: str,
    source_pathname: str,
    source_url: str | None,
    blob_access: Literal["public", "private"],
    max_bytes: int,
    internal_auth_header: str | None = None,
) -> bytes:
    if source_url:
        headers: dict[str, str] = {}
        if internal_auth_header and storage_mode == "local-dev":
            headers["X-Internal-Auth"] = internal_auth_header
        try:
            async with httpx.AsyncClient(timeout=60.0, follow_redirects=False) as client:
                async with client.stream("GET", source_url, headers=headers) as resp:
                    if resp.status_code == 404:
                        raise HTTPException(status_code=404, detail="Temporary uploaded file expired or was already removed.")
                    if resp.status_code >= 400:
                        raise HTTPException(status_code=502, detail="Could not retrieve the uploaded temporary file.")
                    content_length = resp.headers.get("content-length")
                    if content_length and content_length.isdigit() and int(content_length) > max_bytes:
                        raise HTTPException(status_code=413, detail=f"File exceeds the {max_bytes // (1024 * 1024)} MB limit.")
                    chunks: list[bytes] = []
                    total = 0
                    async for chunk in resp.aiter_bytes():
                        total += len(chunk)
                        if total > max_bytes:
                            raise HTTPException(status_code=413, detail=f"File exceeds the {max_bytes // (1024 * 1024)} MB limit.")
                        chunks.append(chunk)
                    return b"".join(chunks)
        except HTTPException:
            raise
        except httpx.TimeoutException:
            raise HTTPException(status_code=504, detail="Timed out reading the temporary file.") from None
        except httpx.HTTPError:
            raise HTTPException(status_code=502, detail="Failed to download the temporary file for processing.") from None

    if storage_mode == "vercel-blob" and _has_python_blob_credentials():
        try:
            result = await vercel_blob.get_blob(source_pathname, access=blob_access)
            if len(result.body) > max_bytes:
                raise HTTPException(status_code=413, detail=f"File exceeds the {max_bytes // (1024 * 1024)} MB limit.")
            return result.body
        except HTTPException:
            raise
        except vercel_blob.BlobNotFoundError:
            raise HTTPException(status_code=404, detail="Temporary uploaded file expired or was already removed.") from None
        except Exception:
            raise HTTPException(status_code=502, detail="Could not read temporary file from Vercel Blob.") from None

    raise HTTPException(status_code=400, detail="No valid temporary file source reference was provided.")


async def write_output_bytes(
    *,
    storage_mode: str,
    output_pathname: str,
    content: bytes,
    content_type: str,
    blob_access: Literal["public", "private"],
    output_put_url: str | None = None,
    internal_auth_header: str | None = None,
) -> dict[str, Any]:
    if storage_mode == "vercel-blob" and _has_python_blob_credentials():
        try:
            uploaded = await vercel_blob.put_blob(
                output_pathname,
                content,
                access=blob_access,
                content_type=content_type,
                add_random_suffix=True,
                cache_control_max_age=900,
            )
            return {
                "pathname": uploaded.pathname,
                "url": uploaded.url,
                "contentType": uploaded.content_type or content_type,
                "sizeBytes": len(content),
            }
        except Exception:
            if not output_put_url:
                raise HTTPException(status_code=502, detail="Could not write converted output to Vercel Blob.") from None

    if output_put_url:
        headers = {"Content-Type": content_type}
        if storage_mode == "local-dev" and internal_auth_header:
            headers["X-Internal-Auth"] = internal_auth_header
        elif storage_mode == "vercel-blob":
            headers["x-content-type"] = content_type
            headers["x-vercel-blob-access"] = blob_access
            headers["x-api-version"] = "13"
            store_id = os.environ.get("BLOB_STORE_ID", "").strip()
            if store_id:
                headers["x-vercel-blob-store-id"] = store_id
        try:
            async with httpx.AsyncClient(timeout=60.0) as client:
                resp = await client.put(output_put_url, content=content, headers=headers)
            if resp.status_code >= 400:
                raise HTTPException(status_code=502, detail="Failed to store converted output in temporary storage.")
            data = resp.json()
            return {
                "pathname": data.get("pathname", output_pathname),
                "url": data.get("url", ""),
                "contentType": data.get("contentType", content_type),
                "sizeBytes": len(content),
            }
        except HTTPException:
            raise
        except Exception:
            raise HTTPException(status_code=502, detail="Could not upload converted output to temporary storage.") from None

    raise HTTPException(status_code=500, detail="Temporary output destination is not configured.")


async def delete_temp_blob(
    *,
    storage_mode: str,
    pathname: str,
    delete_url: str | None = None,
    internal_auth_header: str | None = None,
) -> None:
    try:
        if delete_url:
            headers: dict[str, str] = {}
            if internal_auth_header and storage_mode == "local-dev":
                headers["X-Internal-Auth"] = internal_auth_header
            async with httpx.AsyncClient(timeout=15.0) as client:
                await client.delete(delete_url, headers=headers)
            return
        if storage_mode == "vercel-blob" and _has_python_blob_credentials():
            await vercel_blob.delete_blob(pathname)
    except Exception:
        # Best effort in backend; Next.js gateway also deletes in finally + cron TTL sweep cleans leftovers.
        pass
