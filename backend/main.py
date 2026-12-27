from __future__ import annotations

import hmac
import json
import os
import re
from pathlib import Path
from typing import Annotated, Any, Literal

from fastapi import FastAPI, File, Form, Header, HTTPException, Request, UploadFile
from fastapi.responses import Response
from pydantic import BaseModel, Field

from config import (
    BLOB_MAX_OUTPUT_BYTES,
    BLOB_MAX_UPLOAD_BYTES,
    DIRECT_MAX_OUTPUT_BYTES,
    DIRECT_MAX_UPLOAD_BYTES,
    MAX_IMAGE_PIXELS,
    MAX_PDF_IMAGE_PAGES,
    get_blob_access,
    get_internal_secret,
)
from engines.document_engine import convert_document
from engines.image_engine import compress_image, convert_image
from engines.media_engine import (
    AUDIO_OUTPUTS,
    VIDEO_OUTPUTS,
    is_media_engine_available,
    process_external_media,
)
from engines.pdf_engine import compress_pdf, convert_pdf
from rate_limit import api_limiter
from storage_bridge import delete_temp_blob, fetch_source_bytes, write_output_bytes
from validators import (
    AUDIO_FORMATS,
    IMAGE_FORMATS,
    IMAGE_OUTPUTS,
    LABELS,
    MIME_TYPES,
    TEXT_FORMATS,
    VIDEO_FORMATS,
    canonical_ext,
    detect_and_validate_signature,
    inspect_bytes,
    sanitize_filename,
)

app = FastAPI(title="Format Controller API", docs_url=None, redoc_url=None)


def _client_key(request: Request) -> str:
    forwarded = request.headers.get("x-forwarded-for", "")
    ip = forwarded.split(",")[0].strip() if forwarded else (request.client.host if request.client else "unknown")
    return ip or "unknown"


def _enforce_rate_limit(request: Request) -> None:
    allowed, retry_after = api_limiter.allow(_client_key(request))
    if not allowed:
        raise HTTPException(
            status_code=429,
            detail="Too many requests. Please wait a moment before trying again.",
            headers={"Retry-After": str(retry_after)},
        )


def _verify_internal_auth(provided: str | None) -> str:
    expected = get_internal_secret()
    if not expected:
        raise HTTPException(
            status_code=503,
            detail="Server internal auth secret is not configured (set SESSION_SECRET or INTERNAL_API_SECRET).",
        )
    if not provided or not hmac.compare_digest(provided, expected):
        raise HTTPException(status_code=401, detail="Unauthorized internal request.")
    return expected


def outputs_for(ext: str, *, mode: str = "convert") -> list[str]:
    normalized = ext.lower().strip().lstrip(".")
    if mode == "compress":
        if normalized in IMAGE_FORMATS:
            canon = canonical_ext(normalized)
            opts = [canon if canon in ("png", "jpg", "webp") else "webp"]
            for alt in ("webp", "jpg", "png"):
                if alt not in opts:
                    opts.append(alt)
            return opts
        if normalized == "pdf":
            return ["pdf"]
        if normalized in VIDEO_FORMATS:
            available, _ = is_media_engine_available()
            return [normalized] if available else []
        return []

    if normalized in IMAGE_FORMATS:
        return [item for item in ("png", "jpg", "webp") if IMAGE_FORMATS[normalized] != IMAGE_OUTPUTS[item]]
    if normalized == "pdf":
        return ["png", "jpg", "txt"]
    if normalized in {"md", "markdown"}:
        return ["html", "pdf", "txt"]
    if normalized == "txt":
        return ["html", "pdf"]
    if normalized in {"html", "htm"}:
        return ["pdf", "txt"]
    if normalized in VIDEO_FORMATS:
        available, _ = is_media_engine_available()
        return [item for item in VIDEO_OUTPUTS if item != normalized] if available else []
    if normalized in AUDIO_FORMATS:
        available, _ = is_media_engine_available()
        return [item for item in AUDIO_OUTPUTS if item != normalized] if available else []
    return []


def _execute_operation(
    *,
    raw: bytes,
    filename: str,
    operation: str,
    target_format: str,
    preset: str = "balanced",
    settings: dict[str, Any] | None = None,
) -> tuple[bytes, str, str, str, dict[str, Any]]:
    source_ext = detect_and_validate_signature(raw, filename)
    target = target_format.lower().strip().lstrip(".")

    if operation == "compress":
        if source_ext in IMAGE_FORMATS:
            content, out_ext, meta = compress_image(raw, source_ext, preset=preset, settings=settings)
            return content, MIME_TYPES[out_ext], out_ext, source_ext, meta
        if canonical_ext(source_ext) == "pdf":
            content, meta = compress_pdf(raw, preset=preset, settings=settings)
            return content, MIME_TYPES["pdf"], "pdf", source_ext, meta
        raise HTTPException(status_code=415, detail="Compression is supported for images and PDF documents.")

    # Convert mode
    allowed = outputs_for(source_ext, mode="convert")
    # Also allow same-format image processing if explicit resize/quality settings were provided
    if source_ext in IMAGE_FORMATS and settings and target == canonical_ext(source_ext):
        allowed = list(dict.fromkeys([*allowed, target]))
    if target not in allowed:
        raise HTTPException(status_code=400, detail="That output format is not available for this file.")

    if source_ext in IMAGE_FORMATS:
        content, meta = convert_image(raw, target, settings=settings)
        out_ext = "jpg" if target == "jpeg" else target
        return content, MIME_TYPES[out_ext], out_ext, source_ext, meta

    if canonical_ext(source_ext) == "pdf":
        content, meta = convert_pdf(raw, target, settings=settings)
        is_zip = target in ("png", "jpg") and len(content) > 1 and content[:2] == b"PK"
        content_type = "application/zip" if is_zip else MIME_TYPES[target]
        out_ext = "zip" if is_zip else ("jpg" if target == "jpeg" else target)
        return content, content_type, out_ext, source_ext, meta

    if source_ext in TEXT_FORMATS:
        content, meta = convert_document(raw, filename, target, settings=settings)
        return content, MIME_TYPES[target], target, source_ext, meta

    raise HTTPException(status_code=415, detail="This file type is not supported by the Vercel converter.")


@app.get("/health")
@app.get("/api/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/capabilities")
@app.get("/api/capabilities")
def capabilities() -> dict[str, Any]:
    media_available, media_mode = is_media_engine_available()
    return {
        "limits": {
            "directMaxUploadBytes": DIRECT_MAX_UPLOAD_BYTES,
            "directMaxOutputBytes": DIRECT_MAX_OUTPUT_BYTES,
            "blobMaxUploadBytes": BLOB_MAX_UPLOAD_BYTES,
            "blobMaxOutputBytes": BLOB_MAX_OUTPUT_BYTES,
            "maxImagePixels": MAX_IMAGE_PIXELS,
            "maxPdfImagePages": MAX_PDF_IMAGE_PAGES,
        },
        "serverlessEngines": {
            "image": True,
            "pdf": True,
            "document": True,
        },
        "mediaEngine": {
            "available": media_available,
            "mode": media_mode,
            "videoFormats": sorted(VIDEO_FORMATS) if media_available else [],
            "audioFormats": sorted(AUDIO_FORMATS) if media_available else [],
            "previewOnlyFormats": sorted([*VIDEO_FORMATS, *AUDIO_FORMATS]) if not media_available else [],
        },
        "compressionSupported": ["png", "jpg", "jpeg", "webp", "bmp", "tif", "tiff", "pdf"]
        + (sorted(VIDEO_FORMATS) if media_available else []),
        "compressionPresets": ["low", "balanced", "high", "custom"],
    }


@app.get("/formats")
@app.get("/api/formats")
def formats(filename: str, mode: str = "convert") -> dict[str, object]:
    ext = Path(sanitize_filename(filename)).suffix.lower().lstrip(".")
    outputs = outputs_for(ext, mode=mode)
    if not outputs:
        if ext in VIDEO_FORMATS or ext in AUDIO_FORMATS:
            raise HTTPException(
                status_code=501,
                detail="Audio/video preview is available, but transcoding requires configuring an external FFmpeg worker (EXTERNAL_MEDIA_WORKER_URL).",
            )
        raise HTTPException(status_code=415, detail="This file type is not supported yet.")
    return {
        "source": LABELS.get(ext, ext.upper()),
        "sourceExt": ext,
        "outputs": [{"value": value, "label": LABELS.get(value, value.upper())} for value in outputs],
    }


@app.post("/inspect")
@app.post("/api/inspect")
async def inspect_upload(request: Request, file: Annotated[UploadFile, File(...)]) -> dict[str, Any]:
    _enforce_rate_limit(request)
    filename = sanitize_filename(file.filename)
    raw = await file.read(DIRECT_MAX_UPLOAD_BYTES + 1)
    if len(raw) > DIRECT_MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail="Direct inspection exceeds 4 MB; use Blob upload inspection.")
    result = inspect_bytes(raw, filename)
    outputs = outputs_for(result.detected_format, mode="convert")
    compress_outputs = outputs_for(result.detected_format, mode="compress")
    return {
        "filename": result.filename,
        "source": LABELS.get(result.detected_format, result.detected_format.upper()),
        "detectedFormat": result.detected_format,
        "category": result.category,
        "sizeBytes": result.size_bytes,
        "mimeType": result.mime_type,
        "details": result.details,
        "outputs": [{"value": v, "label": LABELS.get(v, v.upper())} for v in outputs],
        "compressionOutputs": [{"value": v, "label": LABELS.get(v, v.upper())} for v in compress_outputs],
    }


class InspectBlobRequest(BaseModel):
    filename: str
    sourcePathname: str
    sourceUrl: str | None = None
    storageMode: Literal["vercel-blob", "local-dev"] = "vercel-blob"
    blobAccess: Literal["public", "private"] = "private"
    deleteOnInvalid: bool = True
    deleteUrl: str | None = None


@app.post("/api/inspect-blob")
async def inspect_blob(
    payload: InspectBlobRequest,
    request: Request,
    x_internal_auth: Annotated[str | None, Header()] = None,
) -> dict[str, Any]:
    _enforce_rate_limit(request)
    secret = _verify_internal_auth(x_internal_auth)
    try:
        raw = await fetch_source_bytes(
            storage_mode=payload.storageMode,
            source_pathname=payload.sourcePathname,
            source_url=payload.sourceUrl,
            blob_access=payload.blobAccess,
            max_bytes=BLOB_MAX_UPLOAD_BYTES,
            internal_auth_header=secret,
        )
        result = inspect_bytes(raw, payload.filename)
    except HTTPException:
        if payload.deleteOnInvalid:
            await delete_temp_blob(
                storage_mode=payload.storageMode,
                pathname=payload.sourcePathname,
                delete_url=payload.deleteUrl,
                internal_auth_header=secret,
            )
        raise

    outputs = outputs_for(result.detected_format, mode="convert")
    compress_outputs = outputs_for(result.detected_format, mode="compress")
    return {
        "filename": result.filename,
        "source": LABELS.get(result.detected_format, result.detected_format.upper()),
        "detectedFormat": result.detected_format,
        "category": result.category,
        "sizeBytes": result.size_bytes,
        "mimeType": result.mime_type,
        "details": result.details,
        "outputs": [{"value": v, "label": LABELS.get(v, v.upper())} for v in outputs],
        "compressionOutputs": [{"value": v, "label": LABELS.get(v, v.upper())} for v in compress_outputs],
    }


def _parse_settings(raw_settings: str | None) -> dict[str, Any]:
    if not raw_settings:
        return {}
    try:
        parsed = json.loads(raw_settings)
        return parsed if isinstance(parsed, dict) else {}
    except json.JSONDecodeError:
        raise HTTPException(status_code=400, detail="Invalid conversion settings JSON.") from None


@app.post("/convert")
@app.post("/api/convert")
def convert(
    request: Request,
    file: Annotated[UploadFile, File(...)],
    target_format: Annotated[str, Form(...)],
    settings: Annotated[str | None, Form()] = None,
) -> Response:
    _enforce_rate_limit(request)
    filename = sanitize_filename(file.filename)
    raw = file.file.read(DIRECT_MAX_UPLOAD_BYTES + 1)
    if not raw:
        raise HTTPException(status_code=400, detail="The uploaded file is empty.")
    if len(raw) > DIRECT_MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail="This file is larger than the 4 MB direct upload limit.")

    parsed_settings = _parse_settings(settings)
    content, content_type, output_ext, _, _ = _execute_operation(
        raw=raw,
        filename=filename,
        operation="convert",
        target_format=target_format,
        settings=parsed_settings,
    )

    if len(content) > DIRECT_MAX_OUTPUT_BYTES:
        raise HTTPException(status_code=413, detail="The converted download is larger than the 4 MB direct response limit.")

    safe_stem = re.sub(r"[^A-Za-z0-9._-]+", "_", Path(filename).stem).strip("._") or "converted-file"
    download_name = f"{safe_stem}.{output_ext}"
    return Response(
        content=content,
        media_type=content_type,
        headers={"Content-Disposition": f'attachment; filename="{download_name}"', "Cache-Control": "no-store"},
    )


@app.post("/compress")
@app.post("/api/compress")
def compress_direct(
    request: Request,
    file: Annotated[UploadFile, File(...)],
    preset: Annotated[str, Form()] = "balanced",
    target_format: Annotated[str, Form()] = "auto",
    settings: Annotated[str | None, Form()] = None,
) -> Response:
    _enforce_rate_limit(request)
    filename = sanitize_filename(file.filename)
    raw = file.file.read(DIRECT_MAX_UPLOAD_BYTES + 1)
    if not raw:
        raise HTTPException(status_code=400, detail="The uploaded file is empty.")
    if len(raw) > DIRECT_MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail="This file is larger than the 4 MB direct upload limit.")

    parsed_settings = _parse_settings(settings)
    if target_format and target_format != "auto":
        parsed_settings["targetFormat"] = target_format

    content, content_type, output_ext, _, meta = _execute_operation(
        raw=raw,
        filename=filename,
        operation="compress",
        target_format=target_format,
        preset=preset,
        settings=parsed_settings,
    )

    if len(content) > DIRECT_MAX_OUTPUT_BYTES:
        raise HTTPException(status_code=413, detail="The compressed download is larger than the 4 MB direct response limit.")

    safe_stem = re.sub(r"[^A-Za-z0-9._-]+", "_", Path(filename).stem).strip("._") or "compressed-file"
    download_name = f"{safe_stem}-compressed.{output_ext}"
    saved_bytes = len(raw) - len(content)
    saved_pct = round((saved_bytes / len(raw)) * 100, 1) if len(raw) > 0 else 0.0

    return Response(
        content=content,
        media_type=content_type,
        headers={
            "Content-Disposition": f'attachment; filename="{download_name}"',
            "Cache-Control": "no-store",
            "X-Original-Size": str(len(raw)),
            "X-Compressed-Size": str(len(content)),
            "X-Space-Saved-Percent": str(saved_pct),
            "X-Compression-Note": str(meta.get("note", "")),
        },
    )


class ProcessBlobRequest(BaseModel):
    filename: str
    operation: Literal["convert", "compress"] = "convert"
    targetFormat: str
    preset: str = "balanced"
    settings: dict[str, Any] = Field(default_factory=dict)
    sourcePathname: str
    sourceUrl: str | None = None
    outputPathPrefix: str
    outputPutUrls: dict[str, str] = Field(default_factory=dict)
    storageMode: Literal["vercel-blob", "local-dev"] = "vercel-blob"
    blobAccess: Literal["public", "private"] = Field(default_factory=get_blob_access)
    deleteSource: bool = True
    deleteUrl: str | None = None


@app.post("/api/process-blob")
async def process_blob(
    payload: ProcessBlobRequest,
    request: Request,
    x_internal_auth: Annotated[str | None, Header()] = None,
) -> dict[str, Any]:
    _enforce_rate_limit(request)
    secret = _verify_internal_auth(x_internal_auth)
    safe_name = sanitize_filename(payload.filename)
    stem = re.sub(r"[^A-Za-z0-9._-]+", "_", Path(safe_name).stem).strip("._") or "converted-file"

    try:
        raw = await fetch_source_bytes(
            storage_mode=payload.storageMode,
            source_pathname=payload.sourcePathname,
            source_url=payload.sourceUrl,
            blob_access=payload.blobAccess,
            max_bytes=BLOB_MAX_UPLOAD_BYTES,
            internal_auth_header=secret,
        )

        claimed_ext = Path(safe_name).suffix.lower().lstrip(".")
        if claimed_ext in VIDEO_FORMATS or claimed_ext in AUDIO_FORMATS:
            source_ext = detect_and_validate_signature(raw, safe_name)
            if not payload.sourceUrl:
                raise HTTPException(status_code=400, detail="External media processing requires a signed source URL.")
            content, content_type, meta = await process_external_media(
                operation=payload.operation,
                source_url=payload.sourceUrl,
                filename=safe_name,
                source_ext=source_ext,
                target_format=payload.targetFormat,
                preset=payload.preset,
                settings=payload.settings,
            )
            out_ext = payload.targetFormat.lower().strip().lstrip(".")
        else:
            merged_settings = dict(payload.settings)
            if payload.operation == "compress" and payload.targetFormat and payload.targetFormat != "auto":
                merged_settings["targetFormat"] = payload.targetFormat
            content, content_type, out_ext, source_ext, meta = _execute_operation(
                raw=raw,
                filename=safe_name,
                operation=payload.operation,
                target_format=payload.targetFormat,
                preset=payload.preset,
                settings=merged_settings,
            )

        if len(content) > BLOB_MAX_OUTPUT_BYTES:
            raise HTTPException(
                status_code=413,
                detail=f"The processed output exceeds the {BLOB_MAX_OUTPUT_BYTES // (1024 * 1024)} MB limit.",
            )

        suffix_tag = "-compressed" if payload.operation == "compress" else ""
        download_name = f"{stem}{suffix_tag}.{out_ext}"
        prefix = payload.outputPathPrefix.rstrip("/")
        output_pathname = f"{prefix}/{download_name}"
        candidate_put_url = payload.outputPutUrls.get(out_ext) or payload.outputPutUrls.get("default")

        stored = await write_output_bytes(
            storage_mode=payload.storageMode,
            output_pathname=output_pathname,
            content=content,
            content_type=content_type,
            blob_access=payload.blobAccess,
            output_put_url=candidate_put_url,
            internal_auth_header=secret,
        )

        original_size = len(raw)
        output_size = len(content)
        saved_bytes = original_size - output_size
        saved_percent = round((saved_bytes / original_size) * 100, 1) if original_size > 0 else 0.0

        return {
            "originalFilename": safe_name,
            "downloadFilename": download_name,
            "sourceFormat": source_ext,
            "outputFormat": out_ext,
            "contentType": content_type,
            "originalSize": original_size,
            "outputSize": output_size,
            "savedBytes": saved_bytes,
            "savedPercent": saved_percent,
            "outputPathname": stored["pathname"],
            "details": meta,
        }
    finally:
        if payload.deleteSource:
            await delete_temp_blob(
                storage_mode=payload.storageMode,
                pathname=payload.sourcePathname,
                delete_url=payload.deleteUrl,
                internal_auth_header=secret,
            )
