from __future__ import annotations

import zipfile
from io import BytesIO
from typing import Any

import pymupdf as fitz
from fastapi import HTTPException
from PIL import Image

from config import MAX_PDF_IMAGE_PAGES, MAX_PDF_ZIP_UNCOMPRESSED_BYTES
from validators import IMAGE_OUTPUTS

PDF_COMPRESSION_PRESETS: dict[str, dict[str, Any]] = {
    "low": {"rewrite_images": False, "dpi_threshold": 220, "dpi_target": 180, "quality": 88, "scrub": False},
    "balanced": {"rewrite_images": True, "dpi_threshold": 180, "dpi_target": 144, "quality": 78, "scrub": True},
    "high": {"rewrite_images": True, "dpi_threshold": 120, "dpi_target": 96, "quality": 55, "scrub": True},
}


def parse_page_range(spec: str | None, total_pages: int) -> list[int]:
    if not spec or not spec.strip() or spec.strip().lower() == "all":
        return list(range(total_pages))

    selected: set[int] = set()
    for part in spec.split(","):
        token = part.strip()
        if not token:
            continue
        if "-" in token:
            pieces = token.split("-", 1)
            if len(pieces) != 2 or not pieces[0].strip().isdigit() or not pieces[1].strip().isdigit():
                raise HTTPException(status_code=400, detail=f"Invalid page range: '{token}'. Use formats like '1-3, 5'.")
            start, end = int(pieces[0].strip()), int(pieces[1].strip())
            if start < 1 or end < start or end > total_pages:
                raise HTTPException(status_code=400, detail=f"Page range '{token}' is out of bounds (1-{total_pages}).")
            for p in range(start - 1, end):
                selected.add(p)
        else:
            if not token.isdigit():
                raise HTTPException(status_code=400, detail=f"Invalid page number: '{token}'.")
            page_num = int(token)
            if page_num < 1 or page_num > total_pages:
                raise HTTPException(status_code=400, detail=f"Page {page_num} is out of bounds (1-{total_pages}).")
            selected.add(page_num - 1)

    if not selected:
        raise HTTPException(status_code=400, detail="No valid pages selected.")
    return sorted(selected)


def convert_pdf(raw: bytes, target: str, settings: dict[str, Any] | None = None) -> tuple[bytes, dict[str, Any]]:
    opts = settings or {}
    page_range = str(opts.get("pageRange", "all") or "all")
    dpi = int(opts.get("dpi", 144))
    quality = int(opts.get("quality", 88))
    if dpi < 72 or dpi > 220:
        raise HTTPException(status_code=400, detail="PDF render DPI must be between 72 and 220.")
    if quality < 40 or quality > 100:
        raise HTTPException(status_code=400, detail="Image quality must be between 40 and 100.")

    try:
        with fitz.open(stream=raw, filetype="pdf") as document:
            if document.needs_pass:
                raise HTTPException(status_code=422, detail="Password-protected PDFs are not supported.")
            total_pages = len(document)
            if total_pages == 0:
                raise HTTPException(status_code=400, detail="This PDF has no pages to convert.")

            indices = parse_page_range(page_range, total_pages)

            if target == "txt":
                text_bytes = "\n\n".join(document[i].get_text() for i in indices).encode("utf-8")
                return text_bytes, {"pageCount": len(indices), "totalPages": total_pages}

            if len(indices) > MAX_PDF_IMAGE_PAGES:
                raise HTTPException(
                    status_code=413,
                    detail=f"PDF to image conversion is limited to {MAX_PDF_IMAGE_PAGES} pages per request. Use Page Range to convert in sections.",
                )

            scale_factor = dpi / 72.0
            if len(indices) == 1:
                page = document[indices[0]]
                max_scale = (16_000_000 / max(1.0, page.rect.width * page.rect.height)) ** 0.5
                scale = min(scale_factor, max_scale)
                pixmap = page.get_pixmap(matrix=fitz.Matrix(scale, scale), alpha=False)
                image = Image.open(BytesIO(pixmap.tobytes("png")))
                result = BytesIO()
                options = {"quality": quality, "optimize": True} if target == "jpg" else {"optimize": True}
                image.save(result, format=IMAGE_OUTPUTS[target], **options)
                return result.getvalue(), {
                    "pageCount": 1,
                    "totalPages": total_pages,
                    "width": image.width,
                    "height": image.height,
                }

            archive = BytesIO()
            total_bytes = 0
            with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as bundle:
                for idx in indices:
                    page = document[idx]
                    max_scale = (12_000_000 / max(1.0, page.rect.width * page.rect.height)) ** 0.5
                    scale = min(scale_factor, max_scale)
                    pixmap = page.get_pixmap(matrix=fitz.Matrix(scale, scale), alpha=False)
                    image = Image.open(BytesIO(pixmap.tobytes("png")))
                    output = BytesIO()
                    options = {"quality": quality, "optimize": True} if target == "jpg" else {"optimize": True}
                    image.save(output, format=IMAGE_OUTPUTS[target], **options)
                    total_bytes += output.tell()
                    if total_bytes > MAX_PDF_ZIP_UNCOMPRESSED_BYTES:
                        raise HTTPException(
                            status_code=413,
                            detail="The converted PDF images exceed the 100 MB archive limit.",
                        )
                    bundle.writestr(f"page-{idx + 1:03d}.{target}", output.getvalue())
            return archive.getvalue(), {"pageCount": len(indices), "totalPages": total_pages, "archive": True}
    except HTTPException:
        raise
    except (fitz.FileDataError, RuntimeError, OSError, ValueError):
        raise HTTPException(status_code=415, detail="That PDF could not be opened.") from None


def compress_pdf(
    raw: bytes,
    preset: str = "balanced",
    settings: dict[str, Any] | None = None,
) -> tuple[bytes, dict[str, Any]]:
    opts = settings or {}
    preset_key = preset.lower().strip()
    if preset_key not in ("low", "balanced", "high", "custom"):
        raise HTTPException(status_code=400, detail="Invalid compression preset.")

    base = PDF_COMPRESSION_PRESETS.get(preset_key, PDF_COMPRESSION_PRESETS["balanced"]).copy()
    if preset_key == "custom":
        dpi_threshold = int(opts.get("dpiThreshold", 150))
        dpi_target = int(opts.get("dpiTarget", 120))
        quality = int(opts.get("imageQuality", 72))
        strip_meta = bool(opts.get("stripMetadata", True))
        rewrite_images = bool(opts.get("downsampleImages", True))
    else:
        dpi_threshold = base["dpi_threshold"]
        dpi_target = base["dpi_target"]
        quality = base["quality"]
        strip_meta = base["scrub"]
        rewrite_images = base["rewrite_images"]

    if dpi_target < 60 or dpi_target > 300:
        raise HTTPException(status_code=400, detail="Target DPI must be between 60 and 300.")
    if quality < 30 or quality > 95:
        raise HTTPException(status_code=400, detail="PDF image quality must be between 30 and 95.")

    try:
        with fitz.open(stream=raw, filetype="pdf") as document:
            if document.needs_pass:
                raise HTTPException(status_code=422, detail="Password-protected PDFs cannot be compressed.")
            if len(document) == 0:
                raise HTTPException(status_code=400, detail="This PDF has no pages.")

            if strip_meta:
                document.scrub(
                    metadata=True,
                    xml_metadata=True,
                    thumbnails=True,
                    reset_fields=False,
                    reset_responses=False,
                )

            if rewrite_images and hasattr(document, "rewrite_images"):
                document.rewrite_images(
                    dpi_threshold=dpi_threshold,
                    dpi_target=dpi_target,
                    quality=quality,
                )

            output = BytesIO()
            document.save(
                output,
                garbage=4,
                deflate=True,
                deflate_images=True,
                deflate_fonts=True,
                use_objstms=True,
                clean=True,
            )
            compressed_bytes = output.getvalue()
            note = ""
            if len(compressed_bytes) >= len(raw):
                note = "This PDF already uses compressed streams and optimized images; further reduction was minimal."

            return compressed_bytes, {
                "pageCount": len(document),
                "lossy": rewrite_images,
                "dpiTarget": dpi_target if rewrite_images else None,
                "imageQuality": quality if rewrite_images else None,
                "note": note,
            }
    except HTTPException:
        raise
    except (fitz.FileDataError, RuntimeError, OSError, ValueError):
        raise HTTPException(status_code=415, detail="That PDF could not be compressed.") from None
