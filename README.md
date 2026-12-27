# Format Controller

Next.js 16 frontend and FastAPI conversion service deployed together with Vercel Services, paired with temporary Vercel Blob processing and automatic cleanup.

## Architecture: Vercel Serverless vs. External Media Worker

- **Runs directly on Vercel (Next.js + FastAPI):**
  - Image conversion (`PNG`, `JPG/JPEG`, `WebP`, `BMP`, `TIFF` → `PNG`, `JPG`, `WebP`) with quality, dimensions, aspect ratio, resize mode, and EXIF stripping.
  - Image compression (`Low`, `Balanced`, `High`, `Custom` presets).
  - PDF conversion (`PDF` → `PNG`, `JPG`, `TXT` with page ranges; single page returns image, multi-page returns ZIP).
  - PDF compression (`Low`, `Balanced`, `High`, `Custom` via PyMuPDF stream deflation and image downsampling).
  - Document conversion (`Markdown`, `TXT`, `HTML` → `HTML`, `PDF`, `TXT` with page size, orientation, and margins).
  - Streaming Batch ZIP archive creation (`fflate`) and temporary Blob session storage (`@vercel/blob` + `vercel-blob`).
- **Requires an external processing service (`EXTERNAL_MEDIA_WORKER_URL`):**
  - Audio and video transcoding (`MP4`, `WebM`, `MOV`, `MKV`, `AVI`, `MP3`, `WAV`, `M4A`, `OGG`, `FLAC`) and video compression require an external FFmpeg worker service (`EXTERNAL_MEDIA_WORKER_URL` + `EXTERNAL_MEDIA_WORKER_SECRET`). Without it, audio/video files still support local in-browser preview, while transcoding options remain disabled.

## Local Development

Install Node and Python dependencies:

```powershell
.\backend\env\Scripts\python.exe -m pip install --upgrade -r backend\requirements.txt
npm install
```

Start both Next.js (`127.0.0.1:3000`) and FastAPI (`127.0.0.1:8001`):

```powershell
npm run dev
```

When `BLOB_READ_WRITE_TOKEN` and `BLOB_STORE_ID` are unset locally, a dev-only temporary adapter under `.tmp/fc-blobs/` mirrors the temporary storage workflow with the same session tokens and TTL cleanup. To test against real Vercel Blob locally, run `vercel link` and `vercel env pull .env.local`.

## Vercel Blob & Deployment Setup

1. Create a **Private** Vercel Blob store (`--access private` matches the default `VERCEL_BLOB_ACCESS="private"`):
   ```bash
   vercel blob create-store format-controller-temp --access private --yes
   ```
   *(If using an existing Public Blob store, set `VERCEL_BLOB_ACCESS="public"`.)*
2. Link the store to your Vercel project and configure environment variables (`SESSION_SECRET`, `INTERNAL_API_SECRET`, `CRON_SECRET`, `NEXT_PUBLIC_SITE_URL`).
3. `vercel.json` routes `/api/storage/*` and `/api/cron/*` to the Next.js `frontend` service, `/api/*` to the FastAPI `backend` service, and schedules `/api/cron/cleanup` (`0 3 * * *` daily for Hobby plans; Pro plans can tighten this to `*/15 * * * *`).
4. Deploy with `vercel --prod`.
