from __future__ import annotations

import html
import re
from html.parser import HTMLParser
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Annotated

import markdown
import pymupdf as fitz
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.responses import Response
from PIL import Image, ImageOps, UnidentifiedImageError

app = FastAPI(title="Format Controller API", docs_url=None, redoc_url=None)
MAX_UPLOAD_BYTES = 4 * 1024 * 1024
MAX_OUTPUT_BYTES = 4 * 1024 * 1024
IMAGE_FORMATS = {"png": "PNG", "jpg": "JPEG", "jpeg": "JPEG", "webp": "WEBP", "bmp": "BMP", "tif": "TIFF", "tiff": "TIFF"}
IMAGE_OUTPUTS = {"png": "PNG", "jpg": "JPEG", "jpeg": "JPEG", "webp": "WEBP"}
TEXT_FORMATS = {"md", "markdown", "txt", "html", "htm"}
MIME_TYPES = {
    "png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg", "webp": "image/webp",
    "pdf": "application/pdf", "txt": "text/plain; charset=utf-8",
    "html": "text/html; charset=utf-8", "htm": "text/html; charset=utf-8",
}
LABELS = {"jpg": "JPG", "jpeg": "JPG", "png": "PNG", "webp": "WebP", "pdf": "PDF", "txt": "TXT", "html": "HTML", "htm": "HTML", "md": "Markdown", "markdown": "Markdown"}


def outputs_for(ext: str) -> list[str]:
    if ext in IMAGE_FORMATS:
        return [item for item in ("png", "jpg", "webp") if IMAGE_FORMATS[ext] != IMAGE_OUTPUTS[item]]
    if ext == "pdf":
        return ["png", "jpg", "txt"]
    if ext in {"md", "markdown"}:
        return ["html", "pdf", "txt"]
    if ext == "txt":
        return ["html", "pdf"]
    if ext in {"html", "htm"}:
        return ["pdf", "txt"]
    return []


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/formats")
@app.get("/api/formats")
def formats(filename: str) -> dict[str, object]:
    ext = Path(filename).suffix.lower().lstrip(".")
    outputs = outputs_for(ext)
    if not outputs:
        raise HTTPException(status_code=415, detail="This file type is not supported yet.")
    return {"source": LABELS.get(ext, ext.upper()), "outputs": [{"value": value, "label": LABELS.get(value, value.upper())} for value in outputs]}


def convert_image(raw: bytes, target: str) -> bytes:
    try:
        with Image.open(BytesIO(raw)) as source:
            source.load()
            image = ImageOps.exif_transpose(source)
            output_format = IMAGE_OUTPUTS[target]
            if output_format == "JPEG":
                if image.mode in ("RGBA", "LA") or "transparency" in image.info:
                    rgba = image.convert("RGBA")
                    background = Image.new("RGB", rgba.size, "white")
                    background.paste(rgba, mask=rgba.getchannel("A"))
                    image = background
                else:
                    image = image.convert("RGB")
            elif output_format == "WEBP" and image.mode not in ("RGB", "RGBA"):
                image = image.convert("RGBA" if "A" in image.getbands() else "RGB")
            result = BytesIO()
            options = {"quality": 88, "method": 4} if output_format == "WEBP" else {}
            image.save(result, format=output_format, **options)
            return result.getvalue()
    except (UnidentifiedImageError, OSError, Image.DecompressionBombError):
        raise HTTPException(status_code=415, detail="That file could not be read as a supported image.") from None


def convert_pdf(raw: bytes, target: str) -> bytes:
    try:
        with fitz.open(stream=raw, filetype="pdf") as document:
            if document.needs_pass:
                raise HTTPException(status_code=422, detail="Password-protected PDFs are not supported.")
            if target == "txt":
                return "\n\n".join(page.get_text() for page in document).encode("utf-8")
            if len(document) == 0:
                raise HTTPException(status_code=400, detail="This PDF has no pages to convert.")
            if len(document) > 10:
                raise HTTPException(status_code=413, detail="PDF to image conversion is limited to 10 pages.")
            if len(document) == 1:
                page = document[0]
                scale = min(2, (16_000_000 / max(1, page.rect.width * page.rect.height)) ** 0.5)
                pixmap = page.get_pixmap(matrix=fitz.Matrix(scale, scale), alpha=False)
                image = Image.open(BytesIO(pixmap.tobytes("png")))
                result = BytesIO()
                options = {"quality": 88} if target == "jpg" else {}
                image.save(result, format=IMAGE_OUTPUTS[target], **options)
                return result.getvalue()
            archive = BytesIO()
            import zipfile
            total_bytes = 0
            with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as bundle:
                for index, page in enumerate(document, start=1):
                    scale = min(1.5, (12_000_000 / max(1, page.rect.width * page.rect.height)) ** 0.5)
                    pixmap = page.get_pixmap(matrix=fitz.Matrix(scale, scale), alpha=False)
                    image = Image.open(BytesIO(pixmap.tobytes("png")))
                    output = BytesIO()
                    options = {"quality": 88} if target == "jpg" else {}
                    image.save(output, format=IMAGE_OUTPUTS[target], **options)
                    total_bytes += output.tell()
                    if total_bytes > 100 * 1024 * 1024:
                        raise HTTPException(status_code=413, detail="The converted PDF images exceed the 100 MB download limit.")
                    bundle.writestr(f"page-{index:03d}.{target}", output.getvalue())
            return archive.getvalue()
    except (fitz.FileDataError, RuntimeError, OSError, ValueError):
        raise HTTPException(status_code=415, detail="That PDF could not be opened.") from None


class TextExtractor(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.parts: list[str] = []

    def handle_data(self, data: str) -> None:
        if data.strip():
            self.parts.append(data.strip())


def html_to_pdf(content: str) -> bytes:
    with TemporaryDirectory(prefix="format-controller-") as temp:
        output_path = Path(temp) / "converted.pdf"
        writer = fitz.DocumentWriter(str(output_path))
        page = fitz.paper_rect("a4")
        content_box = page + (42, 42, -42, -42)
        story = fitz.Story(html=content)
        while True:
            more, _ = story.place(content_box)
            device = writer.begin_page(page)
            story.draw(device)
            writer.end_page()
            if not more:
                break
        writer.close()
        del writer
        return output_path.read_bytes()


def convert_markdown(raw: bytes, filename: str, target: str) -> bytes:
    try:
        source = raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        raise HTTPException(status_code=415, detail="Markdown files must use UTF-8 text encoding.") from None
    if Path(filename).suffix.lower() in {".html", ".htm"}:
        page = source
    elif Path(filename).suffix.lower() == ".txt":
        page = "<!doctype html><html><head><meta charset=\"utf-8\"></head><body><pre>" + html.escape(source) + "</pre></body></html>"
    else:
        body = markdown.markdown(source, extensions=["extra", "sane_lists"])
        page = f'<!doctype html><html><head><meta charset="utf-8"><title>{html.escape(Path(filename).stem)}</title></head><body>{body}</body></html>'
    if target == "html":
        return page.encode("utf-8")
    if target == "txt":
        extractor = TextExtractor()
        extractor.feed(page)
        return "\n\n".join(extractor.parts).encode("utf-8")
    return html_to_pdf(page)


@app.post("/convert")
@app.post("/api/convert")
def convert(
    file: Annotated[UploadFile, File(...)],
    target_format: Annotated[str, Form(...)],
) -> Response:
    filename = (file.filename or "upload").replace("\\", "/").rsplit("/", 1)[-1]
    filename = re.sub(r"[^A-Za-z0-9._-]+", "_", filename).strip("._") or "upload"
    source_ext = Path(filename).suffix.lower().lstrip(".")
    target = target_format.lower().strip().lstrip(".")
    allowed = outputs_for(source_ext)
    if target not in allowed:
        raise HTTPException(status_code=400, detail="That output format is not available for this file.")
    raw = file.file.read(MAX_UPLOAD_BYTES + 1)
    if not raw:
        raise HTTPException(status_code=400, detail="The uploaded file is empty.")
    if len(raw) > MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail="This file is larger than the 4 MB limit.")

    if source_ext in IMAGE_FORMATS:
        content = convert_image(raw, target)
        content_type = MIME_TYPES[target]
        output_ext = "jpg" if target == "jpeg" else target
    elif source_ext == "pdf":
        content = convert_pdf(raw, target)
        content_type = "application/zip" if target in ("png", "jpg") and len(content) > 0 and content[:2] == b"PK" else MIME_TYPES[target]
        output_ext = "zip" if content_type == "application/zip" else ("jpg" if target == "jpeg" else target)
    elif source_ext in TEXT_FORMATS:
        content = convert_markdown(raw, filename, target)
        content_type = MIME_TYPES[target]
        output_ext = target
    else:
        raise HTTPException(status_code=415, detail="This file type is not supported by the Vercel converter.")

    if len(content) > MAX_OUTPUT_BYTES:
        raise HTTPException(status_code=413, detail="The converted download is larger than the 4 MB limit.")

    safe_stem = re.sub(r"[^A-Za-z0-9._-]+", "_", Path(filename).stem).strip("._") or "converted-file"
    download_name = f"{safe_stem}.{output_ext}"
    return Response(content=content, media_type=content_type, headers={"Content-Disposition": f'attachment; filename="{download_name}"', "Cache-Control": "no-store"})
