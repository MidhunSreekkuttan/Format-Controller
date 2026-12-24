# Format Controller

A private file converter with a Next.js interface and a FastAPI processing service. It converts common images, PDFs, and office documents. It has no account, history, or permanent file storage. Incoming document conversions use a short lived temporary directory that is removed when each conversion finishes.

## Run locally

Requirements: Node.js 20+ and Python 3.12+ (with LibreOffice installed for office document conversions).

1. Start the API:

   ```powershell
   cd backend
   python -m venv .venv
   .\.venv\Scripts\Activate.ps1
   pip install -r requirements.txt
   uvicorn main:app --reload --port 8000
   ```

2. In another terminal, start the website:

   ```powershell
   npm install
   npm run dev
   ```

3. Open http://localhost:3000. Next.js forwards `/api/*` requests to FastAPI on port 8000.

## Run as one URL with Docker

Install Docker Compose, then run:

```powershell
docker compose up --build
```

Open http://localhost:8080. Nginx sends `/api/*` to FastAPI and the rest of the requests to Next.js. Set `PORT` to change the host port.

## Supported conversions

- Images: PNG, JPG, WebP, BMP, and TIFF input to PNG, JPG, or WebP.
- PDFs: export to text or image. A one page PDF downloads as an image; multiple pages are bundled into a ZIP.
- Documents: DOC, DOCX, ODT, RTF, TXT, and HTML can convert among document formats and to PDF.
- Spreadsheets: XLS, XLSX, ODS, and CSV can convert among spreadsheet formats and to PDF.
- Presentations: PPT, PPTX, and ODP can convert among presentation formats and to PDF.
- Uploads are limited to 50 MB. PDF image conversion is limited to 10 pages and 100 MB of generated images.
- Image conversion happens in memory. LibreOffice conversions use a temporary directory that is deleted after conversion. Incoming multipart requests may also use the framework's temporary upload spool; files are not kept after the request.
- JPEG output flattens transparent pixels onto white. WebP output uses quality 88.

## Deployment notes

Docker Compose runs the Next.js app, FastAPI service, and Nginx reverse proxy. The public site is served on one URL; `/api/*` is routed to FastAPI. Keep the backend container private behind the proxy. Set `PORT` to change the published port. For production, put TLS in front of Nginx and configure upload and request time limits for your host.
