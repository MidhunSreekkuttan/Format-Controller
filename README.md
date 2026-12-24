# Format Controller

Next.js frontend and FastAPI conversion service deployed together with Vercel Services. No Docker or Nginx is used. Files are processed for the request and discarded; there is no database or conversion history.

## One-command local development

This project uses Python 3.15. To update the Python environment already created in `backend\env`, run this once from the project root:

```powershell
.\backend\env\Scripts\python.exe -m pip install --upgrade -r backend\requirements.txt
npm install
```

Then run both services together with:

```powershell
npm run dev
```

This starts Vercel's local service runner, using the Python environment in `backend\env`. Open the URL it prints, normally http://localhost:3000.

## Deploy to Vercel

The root `vercel.json` routes `/api/*` to FastAPI and all other paths to Next.js. Link this folder to a Vercel project and deploy with the Vercel CLI or import the repository in Vercel. Vercel Services are currently in beta.

## Supported conversions

- Images: PNG, JPG, WebP, BMP, and TIFF input to PNG, JPG, or WebP.
- PDFs: export to text or images. One-page PDFs download as an image; multi-page PDFs download as a ZIP.
- Markdown: `.md` and `.markdown` convert to HTML, PDF, or text.
- Text and HTML: `.txt` converts to HTML or PDF; `.html` and `.htm` convert to PDF or text.
- Upload and output size is capped at 4 MB to stay under Vercel's default request and response limits.
- Image and PDF conversion use in-memory processing. HTML-to-PDF uses a temporary file that is deleted after conversion.
