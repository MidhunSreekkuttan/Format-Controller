from __future__ import annotations

import re
import subprocess
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Annotated

import fitz
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.responses import Response
from PIL import Image, ImageOps, UnidentifiedImageError

app = FastAPI(title="Format Controller API", docs_url=None, redoc_url=None)
MAX_UPLOAD_BYTES = 50 * 1024 * 1024
IMAGE_FORMATS = {"png": "PNG", "jpg": "JPEG", "jpeg": "JPEG", "webp": "WEBP", "bmp": "BMP", "tif": "TIFF", "tiff": "TIFF"}
IMAGE_OUTPUTS = {"png": "PNG", "jpg": "JPEG", "jpeg": "JPEG", "webp": "WEBP"}
FAMILIES = {
    "document": {"doc", "docx", "odt", "rtf", "txt", "html", "htm"},
    "spreadsheet": {"xls", "xlsx", "ods", "csv"},
    "presentation": {"ppt", "pptx", "odp"},
}
OFFICE_OUTPUTS = {
    "doc": "doc:MS Word 97", "docx": "docx:Office Open XML Text", "odt": "odt:writer8",
    "rtf": "rtf:Rich Text Format", "txt": "txt:Text", "html": "html:HTML (StarWriter)",
    "htm": "html:HTML (StarWriter)", "xls": "xls:MS Excel 97", "xlsx": "xlsx:Calc MS Excel 2007 XML",
    "ods": "ods:calc8", "csv": "csv:Text - txt - csv (StarCalc)",
    "ppt": "ppt:MS PowerPoint 97", "pptx": "pptx:Impress MS PowerPoint 2007 XML", "odp": "odp:impress8",
    "pdf": "pdf:",
}
MIME_TYPES = {
    "png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg", "webp": "image/webp",
    "pdf": "application/pdf", "txt": "text/plain; charset=utf-8", "doc": "application/msword",
    "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "odt": "application/vnd.oasis.opendocument.text", "rtf": "application/rtf",
    "html": "text/html; charset=utf-8", "htm": "text/html; charset=utf-8",
    "xls": "application/vnd.ms-excel", "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "ods": "application/vnd.oasis.opendocument.spreadsheet", "csv": "text/csv; charset=utf-8",
    "ppt": "application/vnd.ms-powerpoint", "pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "odp": "application/vnd.oasis.opendocument.presentation",
}
LABELS = {"jpg": "JPG", "jpeg": "JPG", "png": "PNG", "webp": "WebP", "pdf": "PDF", "doc": "DOC", "docx": "DOCX", "odt": "ODT", "rtf": "RTF", "txt": "TXT", "html": "HTML", "htm": "HTML", "xls": "XLS", "xlsx": "XLSX", "ods": "ODS", "csv": "CSV", "ppt": "PPT", "pptx": "PPTX", "odp": "ODP"}


def get_family(ext: str) -> str | None:
    return next((family for family, extensions in FAMILIES.items() if ext in extensions), None)


def outputs_for(ext: str) -> list[str]:
    if ext in IMAGE_FORMATS:
        return [item for item in ("png", "jpg", "webp") if IMAGE_FORMATS[ext] != IMAGE_OUTPUTS[item]]
    if ext == "pdf":
        return ["png", "jpg", "txt"]
    family = get_family(ext)
    if family:
        return sorted((FAMILIES[family] - {ext}) | {"pdf"})
    return []


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/formats")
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


def convert_office(raw: bytes, filename: str, target: str) -> bytes:
    with TemporaryDirectory(prefix="format-controller-") as temp:
        root = Path(temp)
        source = root / Path(filename).name
        source.write_bytes(raw)
        profile = root / "profile"
        target_spec = OFFICE_OUTPUTS[target]
        target_ext, filter_name = target_spec.split(":", 1)
        command = ["soffice", "--headless", "--nologo", "--nodefault", "--nolockcheck", f"-env:UserInstallation={profile.as_uri()}", "--convert-to", target_ext]
        if filter_name:
            command[-1] = f"{target_ext}:{filter_name}"
        command.extend(["--outdir", str(root), str(source)])
        try:
            run = subprocess.run(command, capture_output=True, text=True, timeout=90, check=False)
        except (FileNotFoundError, subprocess.TimeoutExpired):
            raise HTTPException(status_code=503, detail="The document conversion service is unavailable or took too long.") from None
        output = root / f"{source.stem}.{target_ext}"
        if run.returncode != 0 or not output.is_file():
            raise HTTPException(status_code=422, detail="This file could not be converted to the selected format.")
        return output.read_bytes()


@app.post("/convert")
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
        raise HTTPException(status_code=413, detail="This file is larger than the 50 MB limit.")

    if source_ext in IMAGE_FORMATS:
        content = convert_image(raw, target)
        content_type = MIME_TYPES[target]
        output_ext = "jpg" if target == "jpeg" else target
    elif source_ext == "pdf":
        content = convert_pdf(raw, target)
        content_type = "application/zip" if target in ("png", "jpg") and len(content) > 0 and content[:2] == b"PK" else MIME_TYPES[target]
        output_ext = "zip" if content_type == "application/zip" else ("jpg" if target == "jpeg" else target)
    else:
        content = convert_office(raw, filename, target)
        content_type = MIME_TYPES.get(target, "application/octet-stream")
        output_ext = target

    safe_stem = re.sub(r"[^A-Za-z0-9._-]+", "_", Path(filename).stem).strip("._") or "converted-file"
    download_name = f"{safe_stem}.{output_ext}"
    return Response(content=content, media_type=content_type, headers={"Content-Disposition": f'attachment; filename="{download_name}"', "Cache-Control": "no-store"})
