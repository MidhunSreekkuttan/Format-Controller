from __future__ import annotations

import html
from html.parser import HTMLParser
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any

import markdown
import pymupdf as fitz
from fastapi import HTTPException

from validators import sanitize_html_for_pdf


class TextExtractor(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.parts: list[str] = []

    def handle_data(self, data: str) -> None:
        if data.strip():
            self.parts.append(data.strip())


def html_to_pdf(content: str, page_size: str = "a4", orientation: str = "portrait", margin: str = "normal") -> bytes:
    base_rect = fitz.paper_rect("letter" if page_size.lower() == "letter" else "a4")
    if orientation.lower() == "landscape":
        page = fitz.Rect(0, 0, base_rect.height, base_rect.width)
    else:
        page = base_rect

    margin_pts = {"compact": 28, "normal": 42, "wide": 60}.get(margin.lower(), 42)
    content_box = page + (margin_pts, margin_pts, -margin_pts, -margin_pts)

    safe_html = sanitize_html_for_pdf(content)
    with TemporaryDirectory(prefix="format-controller-") as temp:
        output_path = Path(temp) / "converted.pdf"
        writer = fitz.DocumentWriter(str(output_path))
        story = fitz.Story(html=safe_html)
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


def convert_document(
    raw: bytes,
    filename: str,
    target: str,
    settings: dict[str, Any] | None = None,
) -> tuple[bytes, dict[str, Any]]:
    opts = settings or {}
    try:
        source = raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        raise HTTPException(status_code=415, detail="Text, Markdown, and HTML files must use UTF-8 text encoding.") from None

    ext = Path(filename).suffix.lower()
    if ext in {".html", ".htm"}:
        page = source
    elif ext == ".txt":
        page = (
            '<!doctype html><html><head><meta charset="utf-8"></head><body>'
            "<pre style=\"font-family: monospace; white-space: pre-wrap; line-height: 1.5;\">"
            + html.escape(source)
            + "</pre></body></html>"
        )
    else:
        body = markdown.markdown(source, extensions=["extra", "sane_lists"])
        page = (
            f'<!doctype html><html><head><meta charset="utf-8">'
            f"<title>{html.escape(Path(filename).stem)}</title></head><body>{body}</body></html>"
        )

    if target == "html":
        return page.encode("utf-8"), {"encoding": "utf-8"}

    if target == "txt":
        extractor = TextExtractor()
        extractor.feed(page)
        return "\n\n".join(extractor.parts).encode("utf-8"), {"encoding": "utf-8"}

    if target == "pdf":
        page_size = str(opts.get("pageSize", "a4"))
        orientation = str(opts.get("orientation", "portrait"))
        margin = str(opts.get("margin", "normal"))
        pdf_bytes = html_to_pdf(page, page_size=page_size, orientation=orientation, margin=margin)
        return pdf_bytes, {"pageSize": page_size, "orientation": orientation}

    raise HTTPException(status_code=400, detail="Unsupported document conversion target.")
