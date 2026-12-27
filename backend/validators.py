from __future__ import annotations

import re
from dataclasses import dataclass
from html.parser import HTMLParser
from io import BytesIO
from pathlib import Path
from typing import Any

import pymupdf as fitz
from fastapi import HTTPException
from PIL import Image, ImageOps, UnidentifiedImageError

from config import MAX_IMAGE_PIXELS

Image.MAX_IMAGE_PIXELS = MAX_IMAGE_PIXELS

IMAGE_FORMATS = {
    "png": "PNG",
    "jpg": "JPEG",
    "jpeg": "JPEG",
    "webp": "WEBP",
    "bmp": "BMP",
    "tif": "TIFF",
    "tiff": "TIFF",
}
IMAGE_OUTPUTS = {"png": "PNG", "jpg": "JPEG", "jpeg": "JPEG", "webp": "WEBP"}
TEXT_FORMATS = {"md", "markdown", "txt", "html", "htm"}
VIDEO_FORMATS = {"mp4", "webm", "mov", "mkv", "avi"}
AUDIO_FORMATS = {"mp3", "wav", "m4a", "ogg", "flac"}

CANONICAL_EXT = {
    "jpeg": "jpg",
    "tif": "tiff",
    "markdown": "md",
    "htm": "html",
}

MIME_TYPES = {
    "png": "image/png",
    "jpg": "image/jpeg",
    "jpeg": "image/jpeg",
    "webp": "image/webp",
    "bmp": "image/bmp",
    "tif": "image/tiff",
    "tiff": "image/tiff",
    "pdf": "application/pdf",
    "txt": "text/plain; charset=utf-8",
    "md": "text/markdown; charset=utf-8",
    "markdown": "text/markdown; charset=utf-8",
    "html": "text/html; charset=utf-8",
    "htm": "text/html; charset=utf-8",
    "zip": "application/zip",
    "mp4": "video/mp4",
    "webm": "video/webm",
    "mov": "video/quicktime",
    "mkv": "video/x-matroska",
    "avi": "video/x-msvideo",
    "mp3": "audio/mpeg",
    "wav": "audio/wav",
    "m4a": "audio/mp4",
    "ogg": "audio/ogg",
    "flac": "audio/flac",
}

LABELS = {
    "jpg": "JPG",
    "jpeg": "JPG",
    "png": "PNG",
    "webp": "WebP",
    "bmp": "BMP",
    "tif": "TIFF",
    "tiff": "TIFF",
    "pdf": "PDF",
    "txt": "TXT",
    "html": "HTML",
    "htm": "HTML",
    "md": "Markdown",
    "markdown": "Markdown",
    "mp4": "MP4",
    "webm": "WebM",
    "mov": "MOV",
    "mkv": "MKV",
    "avi": "AVI",
    "mp3": "MP3",
    "wav": "WAV",
    "m4a": "M4A",
    "ogg": "OGG",
    "flac": "FLAC",
}

BINARY_SIGNATURES = (
    b"\x7fELF",
    b"MZ",
    b"\xca\xfe\xba\xbe",
    b"\xcf\xfa\xed\xfe",
    b"PK\x03\x04",
    b"Rar!",
    b"\x1f\x8b\x08",
)


@dataclass
class InspectionResult:
    filename: str
    detected_format: str
    category: str
    size_bytes: int
    mime_type: str
    details: dict[str, Any]


def sanitize_filename(filename: str | None) -> str:
    leaf = (filename or "upload").replace("\\", "/").rsplit("/", 1)[-1]
    cleaned = re.sub(r"[^A-Za-z0-9._-]+", "_", leaf).strip("._")
    return cleaned or "upload"


def canonical_ext(ext: str) -> str:
    normalized = ext.lower().strip().lstrip(".")
    return CANONICAL_EXT.get(normalized, normalized)


def detect_binary_signature(raw: bytes) -> str | None:
    if len(raw) >= 8 and raw[:8] == b"\x89PNG\r\n\x1a\n":
        return "png"
    if len(raw) >= 3 and raw[:3] == b"\xff\xd8\xff":
        return "jpg"
    if len(raw) >= 12 and raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
        return "webp"
    if len(raw) >= 2 and raw[:2] == b"BM":
        return "bmp"
    if len(raw) >= 4 and raw[:4] in (b"II*\x00", b"MM\x00*"):
        return "tiff"
    if b"%PDF-" in raw[:1024]:
        return "pdf"
    if len(raw) >= 4 and raw[:4] == b"\x1a\x45\xdf\xa3":
        # EBML header shared by WebM and Matroska
        header_window = raw[:256].lower()
        return "webm" if b"webm" in header_window else "mkv"
    if len(raw) >= 12 and raw[4:8] == b"ftyp":
        brand = raw[8:12]
        if brand in (b"M4A ", b"M4B "):
            return "m4a"
        if brand == b"qt  ":
            return "mov"
        return "mp4"
    if len(raw) >= 12 and raw[:4] == b"RIFF" and raw[8:12] == b"WAVE":
        return "wav"
    if len(raw) >= 12 and raw[:4] == b"RIFF" and raw[8:12] == b"AVI ":
        return "avi"
    if len(raw) >= 4 and raw[:4] == b"OggS":
        return "ogg"
    if len(raw) >= 4 and raw[:4] == b"fLaC":
        return "flac"
    if len(raw) >= 3 and raw[:3] == b"ID3":
        return "mp3"
    if len(raw) >= 2 and raw[0] == 0xFF and (raw[1] & 0xE0) == 0xE0:
        return "mp3"
    return None


def is_likely_text(raw: bytes) -> bool:
    if not raw:
        return False
    if any(raw.startswith(sig) for sig in BINARY_SIGNATURES):
        return False
    if b"\x00" in raw[:8192]:
        return False
    try:
        raw.decode("utf-8-sig")
        return True
    except UnicodeDecodeError:
        return False


def detect_and_validate_signature(raw: bytes, filename: str) -> str:
    if not raw:
        raise HTTPException(status_code=400, detail="The uploaded file is empty.")

    claimed_raw = Path(sanitize_filename(filename)).suffix.lower().lstrip(".")
    if not claimed_raw:
        raise HTTPException(status_code=415, detail="The file must include a supported file extension.")
    claimed = canonical_ext(claimed_raw)

    detected_bin = detect_binary_signature(raw)

    if claimed_raw in IMAGE_FORMATS:
        if detected_bin is None or detected_bin not in {"png", "jpg", "webp", "bmp", "tiff"}:
            raise HTTPException(
                status_code=415,
                detail=f"File signature does not match a valid image for .{claimed_raw}.",
            )
        if detected_bin != claimed:
            raise HTTPException(
                status_code=415,
                detail=f"File signature ({LABELS.get(detected_bin, detected_bin.upper())}) does not match the .{claimed_raw} extension.",
            )
        return claimed_raw

    if claimed == "pdf":
        if detected_bin != "pdf":
            raise HTTPException(status_code=415, detail="File signature does not match a valid PDF document.")
        return "pdf"

    if claimed_raw in TEXT_FORMATS:
        if detected_bin is not None:
            raise HTTPException(
                status_code=415,
                detail=f"Binary {LABELS.get(detected_bin, detected_bin.upper())} content cannot be processed as .{claimed_raw}.",
            )
        if not is_likely_text(raw):
            raise HTTPException(status_code=415, detail="Text, Markdown, and HTML files must use valid UTF-8 text encoding.")
        return claimed_raw

    if claimed_raw in VIDEO_FORMATS:
        # MP4/MOV/M4A share ISO BMFF ftyp container brands; WebM/MKV share EBML
        compatible = {
            "mp4": {"mp4", "mov", "m4a"},
            "mov": {"mp4", "mov"},
            "webm": {"webm", "mkv"},
            "mkv": {"webm", "mkv"},
            "avi": {"avi"},
        }
        if detected_bin not in compatible.get(claimed_raw, set()):
            raise HTTPException(
                status_code=415,
                detail=f"File signature does not match a valid .{claimed_raw} video.",
            )
        return claimed_raw

    if claimed_raw in AUDIO_FORMATS:
        compatible_audio = {
            "mp3": {"mp3"},
            "wav": {"wav"},
            "m4a": {"m4a", "mp4"},
            "ogg": {"ogg"},
            "flac": {"flac"},
        }
        if detected_bin not in compatible_audio.get(claimed_raw, set()):
            raise HTTPException(
                status_code=415,
                detail=f"File signature does not match a valid .{claimed_raw} audio file.",
            )
        return claimed_raw

    raise HTTPException(status_code=415, detail="This file type is not supported yet.")


def inspect_bytes(raw: bytes, filename: str) -> InspectionResult:
    safe_name = sanitize_filename(filename)
    source_ext = detect_and_validate_signature(raw, safe_name)
    canon = canonical_ext(source_ext)
    mime = MIME_TYPES.get(source_ext, "application/octet-stream")

    if source_ext in IMAGE_FORMATS:
        try:
            with Image.open(BytesIO(raw)) as img:
                img.load()
                oriented = ImageOps.exif_transpose(img)
                width, height = oriented.size
                if width * height > MAX_IMAGE_PIXELS:
                    raise HTTPException(status_code=413, detail="Image pixel dimensions exceed the maximum allowed limit.")
                has_alpha = oriented.mode in ("RGBA", "LA") or "transparency" in img.info
                return InspectionResult(
                    filename=safe_name,
                    detected_format=source_ext,
                    category="image",
                    size_bytes=len(raw),
                    mime_type=mime,
                    details={
                        "width": width,
                        "height": height,
                        "mode": oriented.mode,
                        "hasAlpha": has_alpha,
                        "hasExif": bool(img.info.get("exif")),
                    },
                )
        except HTTPException:
            raise
        except (UnidentifiedImageError, OSError, Image.DecompressionBombError):
            raise HTTPException(status_code=415, detail="That file is corrupted or cannot be read as an image.") from None

    if canon == "pdf":
        try:
            with fitz.open(stream=raw, filetype="pdf") as doc:
                if doc.needs_pass:
                    raise HTTPException(status_code=422, detail="Password-protected PDFs are not supported.")
                page_count = len(doc)
                if page_count == 0:
                    raise HTTPException(status_code=400, detail="This PDF has no pages.")
                first_rect = doc[0].rect
                return InspectionResult(
                    filename=safe_name,
                    detected_format="pdf",
                    category="pdf",
                    size_bytes=len(raw),
                    mime_type=mime,
                    details={
                        "pageCount": page_count,
                        "pageWidth": round(first_rect.width, 1),
                        "pageHeight": round(first_rect.height, 1),
                    },
                )
        except HTTPException:
            raise
        except (fitz.FileDataError, RuntimeError, OSError, ValueError):
            raise HTTPException(status_code=415, detail="That PDF is corrupted or could not be opened.") from None

    if source_ext in TEXT_FORMATS:
        text = raw.decode("utf-8-sig")
        lines = text.splitlines()
        return InspectionResult(
            filename=safe_name,
            detected_format=source_ext,
            category="document",
            size_bytes=len(raw),
            mime_type=mime,
            details={
                "lineCount": len(lines),
                "charCount": len(text),
                "previewText": text[:1500],
            },
        )

    if source_ext in VIDEO_FORMATS:
        return InspectionResult(
            filename=safe_name,
            detected_format=source_ext,
            category="video",
            size_bytes=len(raw),
            mime_type=mime,
            details={},
        )

    if source_ext in AUDIO_FORMATS:
        return InspectionResult(
            filename=safe_name,
            detected_format=source_ext,
            category="audio",
            size_bytes=len(raw),
            mime_type=mime,
            details={},
        )

    raise HTTPException(status_code=415, detail="This file type is not supported yet.")


class SafeHtmlSanitizer(HTMLParser):
    BLOCKED_TAGS = {"script", "iframe", "object", "embed", "form", "svg", "math"}
    URL_ATTRS = {"src", "href", "poster", "data", "action"}

    def __init__(self) -> None:
        super().__init__(convert_charrefs=False)
        self.out: list[str] = []
        self._skip_depth = 0

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        lower = tag.lower()
        if lower in self.BLOCKED_TAGS:
            self._skip_depth += 1
            return
        if self._skip_depth > 0:
            return
        clean_attrs: list[str] = []
        for name, value in attrs:
            attr = name.lower()
            if attr.startswith("on"):
                continue
            val = value or ""
            if attr in self.URL_ATTRS:
                trimmed = val.strip().lower()
                if trimmed.startswith(("http:", "https:", "javascript:", "vbscript:", "file:", "data:")):
                    continue
            escaped = val.replace('"', "&quot;")
            clean_attrs.append(f'{attr}="{escaped}"')
        attr_str = (" " + " ".join(clean_attrs)) if clean_attrs else ""
        self.out.append(f"<{lower}{attr_str}>")

    def handle_endtag(self, tag: str) -> None:
        lower = tag.lower()
        if lower in self.BLOCKED_TAGS:
            if self._skip_depth > 0:
                self._skip_depth -= 1
            return
        if self._skip_depth == 0:
            self.out.append(f"</{lower}>")

    def handle_data(self, data: str) -> None:
        if self._skip_depth == 0:
            self.out.append(data)

    def handle_entityref(self, name: str) -> None:
        if self._skip_depth == 0:
            self.out.append(f"&{name};")

    def handle_charref(self, name: str) -> None:
        if self._skip_depth == 0:
            self.out.append(f"&#{name};")


def sanitize_html_for_pdf(content: str) -> str:
    sanitizer = SafeHtmlSanitizer()
    sanitizer.feed(content)
    sanitizer.close()
    return "".join(sanitizer.out)
