from __future__ import annotations

import json
import sys
import unittest
import zipfile
from io import BytesIO
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import pymupdf as fitz
from fastapi.testclient import TestClient
from PIL import Image

import main
from config import get_internal_secret


def make_png(width: int = 160, height: int = 120, color: tuple[int, int, int] = (83, 107, 79)) -> bytes:
    buf = BytesIO()
    Image.new("RGB", (width, height), color).save(buf, format="PNG")
    return buf.getvalue()


def make_rgba_png(width: int = 80, height: int = 80) -> bytes:
    buf = BytesIO()
    Image.new("RGBA", (width, height), (83, 107, 79, 128)).save(buf, format="PNG")
    return buf.getvalue()


def make_pdf(pages: int = 1) -> bytes:
    doc = fitz.open()
    for i in range(pages):
        page = doc.new_page(width=400, height=500)
        page.insert_text((40, 80), f"Page {i + 1} Format Controller Test")
        # Embed a small image so PDF compression has image streams to optimize
        img_bytes = make_png(300, 300)
        page.insert_image(fitz.Rect(40, 120, 160, 240), stream=img_bytes)
    out = BytesIO()
    doc.save(out)
    doc.close()
    return out.getvalue()


class BackendConversionTests(unittest.TestCase):
    def setUp(self) -> None:
        self.client = TestClient(main.app)

    def test_health_and_capabilities(self) -> None:
        r = self.client.get("/health")
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.json()["status"], "ok")

        caps = self.client.get("/api/capabilities")
        self.assertEqual(caps.status_code, 200)
        data = caps.json()
        self.assertTrue(data["serverlessEngines"]["image"])
        self.assertTrue(data["serverlessEngines"]["pdf"])
        self.assertIn("balanced", data["compressionPresets"])
        self.assertFalse(data["mediaEngine"]["available"])

    def test_legacy_formats_and_convert_preserved(self) -> None:
        f_png = self.client.get("/api/formats?filename=photo.png")
        self.assertEqual(f_png.status_code, 200)
        values = [o["value"] for o in f_png.json()["outputs"]]
        self.assertEqual(values, ["jpg", "webp"])

        png = make_rgba_png()
        res = self.client.post(
            "/api/convert",
            files={"file": ("alpha.png", png, "image/png")},
            data={"target_format": "jpg"},
        )
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.headers["content-type"], "image/jpeg")
        self.assertTrue(res.content.startswith(b"\xff\xd8\xff"))

        # Image resize settings
        res_resized = self.client.post(
            "/api/convert",
            files={"file": ("pic.png", make_png(200, 100), "image/png")},
            data={
                "target_format": "webp",
                "settings": json.dumps({"width": 100, "maintainAspect": True, "quality": 80}),
            },
        )
        self.assertEqual(res_resized.status_code, 200)
        with Image.open(BytesIO(res_resized.content)) as im:
            self.assertEqual(im.size, (100, 50))

    def test_pdf_single_and_multipage_and_range(self) -> None:
        pdf_one = make_pdf(1)
        r1 = self.client.post(
            "/api/convert",
            files={"file": ("one.pdf", pdf_one, "application/pdf")},
            data={"target_format": "png"},
        )
        self.assertEqual(r1.status_code, 200)
        self.assertEqual(r1.headers["content-type"], "image/png")

        pdf_three = make_pdf(3)
        r3 = self.client.post(
            "/api/convert",
            files={"file": ("three.pdf", pdf_three, "application/pdf")},
            data={"target_format": "png"},
        )
        self.assertEqual(r3.status_code, 200)
        self.assertEqual(r3.headers["content-type"], "application/zip")
        with zipfile.ZipFile(BytesIO(r3.content)) as zf:
            self.assertEqual(len(zf.namelist()), 3)

        # Page range selecting single page outputs single image
        r_range = self.client.post(
            "/api/convert",
            files={"file": ("three.pdf", pdf_three, "application/pdf")},
            data={"target_format": "jpg", "settings": json.dumps({"pageRange": "2"})},
        )
        self.assertEqual(r_range.status_code, 200)
        self.assertEqual(r_range.headers["content-type"], "image/jpeg")

        # PDF to TXT
        r_txt = self.client.post(
            "/api/convert",
            files={"file": ("three.pdf", pdf_three, "application/pdf")},
            data={"target_format": "txt", "settings": json.dumps({"pageRange": "1, 3"})},
        )
        self.assertEqual(r_txt.status_code, 200)
        text = r_txt.content.decode("utf-8")
        self.assertIn("Page 1", text)
        self.assertNotIn("Page 2", text)
        self.assertIn("Page 3", text)

    def test_markdown_html_txt_and_sanitization(self) -> None:
        md = b"# Heading\n\nParagraph with **bold**."
        r_pdf = self.client.post(
            "/api/convert",
            files={"file": ("notes.md", md, "text/markdown")},
            data={"target_format": "pdf", "settings": json.dumps({"orientation": "landscape"})},
        )
        self.assertEqual(r_pdf.status_code, 200)
        self.assertTrue(r_pdf.content.startswith(b"%PDF-"))

        malicious_html = b'<html><body><h1>Safe</h1><script>alert(1)</script><img src="https://evil.test/x"></body></html>'
        r_html_txt = self.client.post(
            "/api/convert",
            files={"file": ("page.html", malicious_html, "text/html")},
            data={"target_format": "pdf"},
        )
        self.assertEqual(r_html_txt.status_code, 200)
        self.assertTrue(r_html_txt.content.startswith(b"%PDF-"))

    def test_signature_validation_rejects_spoofing(self) -> None:
        # HTML disguised as .png
        spoofed_png = b"<html><body>not a png</body></html>"
        r1 = self.client.post(
            "/api/convert",
            files={"file": ("fake.png", spoofed_png, "image/png")},
            data={"target_format": "jpg"},
        )
        self.assertEqual(r1.status_code, 415)

        # JPEG disguised as .png
        buf = BytesIO()
        Image.new("RGB", (20, 20), (10, 20, 30)).save(buf, format="JPEG")
        r2 = self.client.post(
            "/api/inspect",
            files={"file": ("wrong_ext.png", buf.getvalue(), "image/png")},
        )
        self.assertEqual(r2.status_code, 415)

        # Binary ELF disguised as .txt
        r3 = self.client.post(
            "/api/convert",
            files={"file": ("bad.txt", b"\x7fELF\x02\x01\x01\x00", "text/plain")},
            data={"target_format": "html"},
        )
        self.assertEqual(r3.status_code, 415)

    def test_compression_image_and_pdf(self) -> None:
        # Noisy image to verify meaningful compression
        img = Image.effect_noise((320, 320), 40).convert("RGB")
        buf = BytesIO()
        img.save(buf, format="JPEG", quality=98)
        raw_jpg = buf.getvalue()

        r_img = self.client.post(
            "/api/compress",
            files={"file": ("noisy.jpg", raw_jpg, "image/jpeg")},
            data={"preset": "high", "target_format": "jpg"},
        )
        self.assertEqual(r_img.status_code, 200)
        self.assertLess(len(r_img.content), len(raw_jpg))
        self.assertEqual(r_img.headers["x-original-size"], str(len(raw_jpg)))

        raw_pdf = make_pdf(2)
        r_pdf = self.client.post(
            "/api/compress",
            files={"file": ("big.pdf", raw_pdf, "application/pdf")},
            data={"preset": "high"},
        )
        self.assertEqual(r_pdf.status_code, 200)
        self.assertTrue(r_pdf.content.startswith(b"%PDF-"))
        self.assertLessEqual(len(r_pdf.content), len(raw_pdf))

    def test_internal_auth_required_for_blob_endpoints(self) -> None:
        r = self.client.post(
            "/api/process-blob",
            json={
                "filename": "test.png",
                "operation": "convert",
                "targetFormat": "jpg",
                "sourcePathname": "fc-temp/abc/in/test.png",
                "outputPathPrefix": "fc-temp/abc/out",
            },
        )
        self.assertEqual(r.status_code, 401)
        self.assertTrue(bool(get_internal_secret()))


if __name__ == "__main__":
    unittest.main()
