import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { unzipSync } from "fflate";

const ROOT = process.cwd();
const PYTHON = path.join(ROOT, "backend", "env", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
const NEXT_BIN = path.join(ROOT, "node_modules", "next", "dist", "bin", "next");
const BASE_URL = "http://127.0.0.1:3000";

function makeValidPng1x1() {
  // Valid 1x1 RGB PNG
  return Buffer.from(
    "89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de" +
      "0000000c4944415408d7636060600000000400012734270a0000000049454e44ae426082",
    "hex",
  );
}

async function waitForUrl(url, proc, label) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(`${label} exited early with code ${proc.exitCode}`);
    }
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1000) });
      if (res.ok) return;
    } catch {
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  throw new Error(`${label} timed out waiting for ${url}`);
}

function extractCookie(res, currentCookie) {
  const setCookie = res.headers.get("set-cookie");
  if (!setCookie) return currentCookie;
  const pair = setCookie.split(";")[0];
  return pair || currentCookie;
}

async function main() {
  await fs.rm(path.join(ROOT, ".tmp", "fc-blobs"), { recursive: true, force: true });

  const testEnv = {
    ...process.env,
    SESSION_SECRET: "e2e-test-session-secret-0123456789abcdef",
    INTERNAL_API_SECRET: "e2e-test-internal-secret-0123456789abcdef",
    ALLOW_LOCAL_TEMP_STORAGE: "1",
  };

  const api = spawn(PYTHON, ["-m", "uvicorn", "main:app", "--host", "127.0.0.1", "--port", "8001"], {
    cwd: path.join(ROOT, "backend"),
    env: testEnv,
    stdio: "pipe",
  });
  let nextProc;

  try {
    await waitForUrl("http://127.0.0.1:8001/health", api, "FastAPI");

    nextProc = spawn(process.execPath, [NEXT_BIN, "start", "--hostname", "127.0.0.1", "--port", "3000"], {
      cwd: ROOT,
      env: testEnv,
      stdio: "pipe",
    });
    await waitForUrl(BASE_URL, nextProc, "Next.js");

    // 1. HTML & SEO metadata check
    const homeRes = await fetch(BASE_URL);
    assert.equal(homeRes.status, 200);
    const html = await homeRes.text();
    assert.match(html, /Format Controller/);
    assert.match(html, /application\/ld\+json/);
    assert.match(html, /rel="canonical"/);

    // 2. Robots & Sitemap
    const robotsRes = await fetch(`${BASE_URL}/robots.txt`);
    assert.equal(robotsRes.status, 200);
    const sitemapRes = await fetch(`${BASE_URL}/sitemap.xml`);
    assert.equal(sitemapRes.status, 200);

    // 3. Session creation & capabilities
    let cookie = "";
    const sessRes = await fetch(`${BASE_URL}/api/storage/session`);
    assert.equal(sessRes.status, 200);
    cookie = extractCookie(sessRes, cookie);
    assert.ok(cookie.startsWith("fc_session="), "Expected fc_session cookie");
    const sessData = await sessRes.json();
    assert.equal(sessData.storageMode, "local-dev");
    assert.equal(sessData.capabilities.serverlessEngines.image, true);
    assert.equal(sessData.capabilities.mediaEngine.available, false);

    // 4. Single-file upload -> inspect -> convert -> preview -> download -> auto-delete
    const pngBytes = makeValidPng1x1();
    const form1 = new FormData();
    form1.append("file", new Blob([pngBytes], { type: "image/png" }), "sample.png");
    const up1 = await fetch(`${BASE_URL}/api/storage/upload-local`, {
      method: "POST",
      headers: { cookie },
      body: form1,
    });
    assert.equal(up1.status, 200);
    const up1Json = await up1.json();
    assert.ok(up1Json.pathname.includes(sessData.sessionPrefix));

    const insp1 = await fetch(`${BASE_URL}/api/storage/inspect`, {
      method: "POST",
      headers: { cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ pathname: up1Json.pathname, filename: "sample.png" }),
    });
    assert.equal(insp1.status, 200);
    const insp1Json = await insp1.json();
    assert.equal(insp1Json.detectedFormat, "png");
    assert.equal(insp1Json.details.width, 1);

    // Cross-session authorization check
    const sess2Res = await fetch(`${BASE_URL}/api/storage/session`);
    const cookie2 = extractCookie(sess2Res, "");
    const crossInspect = await fetch(`${BASE_URL}/api/storage/inspect`, {
      method: "POST",
      headers: { cookie: cookie2, "Content-Type": "application/json" },
      body: JSON.stringify({ pathname: up1Json.pathname, filename: "sample.png" }),
    });
    assert.equal(crossInspect.status, 403);

    // Convert PNG -> WebP
    const proc1 = await fetch(`${BASE_URL}/api/storage/process`, {
      method: "POST",
      headers: { cookie, "Content-Type": "application/json" },
      body: JSON.stringify({
        sourcePathname: up1Json.pathname,
        filename: "sample.png",
        operation: "convert",
        targetFormat: "webp",
        settings: { quality: 80 },
      }),
    });
    assert.equal(proc1.status, 200);
    const proc1Json = await proc1.json();
    assert.equal(proc1Json.outputFormat, "webp");
    assert.ok(proc1Json.fileToken);

    // Verify source blob was deleted immediately after processing
    const srcPathOnDisk = path.join(ROOT, ".tmp", "fc-blobs", up1Json.pathname);
    await assert.rejects(() => fs.stat(srcPathOnDisk));

    // Inline preview keeps output alive
    const previewRes = await fetch(
      `${BASE_URL}/api/storage/file?token=${encodeURIComponent(proc1Json.fileToken)}&disposition=inline`,
      { headers: { cookie } },
    );
    assert.equal(previewRes.status, 200);
    assert.equal(previewRes.headers.get("content-type"), "image/webp");
    const previewBuf = Buffer.from(await previewRes.arrayBuffer());
    assert.equal(previewBuf.subarray(0, 4).toString("ascii"), "RIFF");

    // Cross-session download rejected
    const crossDownload = await fetch(
      `${BASE_URL}/api/storage/file?token=${encodeURIComponent(proc1Json.fileToken)}&disposition=attachment`,
      { headers: { cookie: cookie2 } },
    );
    assert.equal(crossDownload.status, 410);

    // Attachment download with deleteAfter=1 delivers file and deletes blob
    const dlRes = await fetch(
      `${BASE_URL}/api/storage/file?token=${encodeURIComponent(proc1Json.fileToken)}&disposition=attachment&deleteAfter=1`,
      { headers: { cookie } },
    );
    assert.equal(dlRes.status, 200);
    await dlRes.arrayBuffer();

    // Wait a tick for stream completion cleanup and verify 410 on re-download
    await new Promise((r) => setTimeout(r, 100));
    const reDl = await fetch(
      `${BASE_URL}/api/storage/file?token=${encodeURIComponent(proc1Json.fileToken)}&disposition=attachment`,
      { headers: { cookie } },
    );
    assert.equal(reDl.status, 410);

    // 5. Spoofed file rejection + automatic cleanup
    const fakeForm = new FormData();
    fakeForm.append("file", new Blob([Buffer.from("<html>bad</html>")], { type: "image/png" }), "fake.png");
    const upFake = await fetch(`${BASE_URL}/api/storage/upload-local`, {
      method: "POST",
      headers: { cookie },
      body: fakeForm,
    });
    assert.equal(upFake.status, 200);
    const upFakeJson = await upFake.json();

    const inspFake = await fetch(`${BASE_URL}/api/storage/inspect`, {
      method: "POST",
      headers: { cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ pathname: upFakeJson.pathname, filename: "fake.png" }),
    });
    assert.equal(inspFake.status, 415);
    await assert.rejects(() => fs.stat(path.join(ROOT, ".tmp", "fc-blobs", upFakeJson.pathname)));

    // 6. Batch convert + compress + streaming ZIP download + cleanup
    const formBatchA = new FormData();
    formBatchA.append("file", new Blob([pngBytes], { type: "image/png" }), "icon.png");
    const upA = await (await fetch(`${BASE_URL}/api/storage/upload-local`, { method: "POST", headers: { cookie }, body: formBatchA })).json();

    const formBatchB = new FormData();
    formBatchB.append("file", new Blob([Buffer.from("# Batch Title\n\nHello")], { type: "text/markdown" }), "readme.md");
    const upB = await (await fetch(`${BASE_URL}/api/storage/upload-local`, { method: "POST", headers: { cookie }, body: formBatchB })).json();

    const procA = await (
      await fetch(`${BASE_URL}/api/storage/process`, {
        method: "POST",
        headers: { cookie, "Content-Type": "application/json" },
        body: JSON.stringify({
          sourcePathname: upA.pathname,
          filename: "icon.png",
          operation: "compress",
          targetFormat: "png",
          preset: "balanced",
        }),
      })
    ).json();

    const procB = await (
      await fetch(`${BASE_URL}/api/storage/process`, {
        method: "POST",
        headers: { cookie, "Content-Type": "application/json" },
        body: JSON.stringify({
          sourcePathname: upB.pathname,
          filename: "readme.md",
          operation: "convert",
          targetFormat: "pdf",
          settings: { pageSize: "a4", orientation: "portrait" },
        }),
      })
    ).json();

    const zipRes = await fetch(`${BASE_URL}/api/storage/batch-zip`, {
      method: "POST",
      headers: { cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ tokens: [procA.fileToken, procB.fileToken], deleteAfter: true }),
    });
    assert.equal(zipRes.status, 200);
    assert.equal(zipRes.headers.get("content-type"), "application/zip");
    const zipBytes = new Uint8Array(await zipRes.arrayBuffer());
    const unzipped = unzipSync(zipBytes);
    assert.deepEqual(Object.keys(unzipped).sort(), ["icon-compressed.png", "readme.pdf"]);
    assert.ok(Buffer.from(unzipped["readme.pdf"]).subarray(0, 5).toString("ascii") === "%PDF-");

    // Verify batch blobs were purged after ZIP stream completed
    await new Promise((r) => setTimeout(r, 100));
    const afterZip = await fetch(
      `${BASE_URL}/api/storage/file?token=${encodeURIComponent(procA.fileToken)}`,
      { headers: { cookie } },
    );
    assert.equal(afterZip.status, 410);

    // 7. Cron cleanup of expired blobs
    const staleDir = path.join(ROOT, ".tmp", "fc-blobs", "fc-temp", "expired-sess", "in", "exp-1000000000000");
    await fs.mkdir(staleDir, { recursive: true });
    await fs.writeFile(path.join(staleDir, "stale.txt"), "old");
    const cronRes = await fetch(`${BASE_URL}/api/cron/cleanup`);
    assert.equal(cronRes.status, 200);
    const cronJson = await cronRes.json();
    assert.ok(cronJson.deleted >= 1);
    await assert.rejects(() => fs.stat(path.join(staleDir, "stale.txt")));

    // 8. Legacy direct /api/formats and /api/convert still work
    const legFmt = await fetch(`${BASE_URL}/api/formats?filename=doc.md`);
    assert.equal(legFmt.status, 200);
    const legForm = new FormData();
    legForm.append("file", new Blob([pngBytes], { type: "image/png" }), "legacy.png");
    legForm.append("target_format", "jpg");
    const legConv = await fetch(`${BASE_URL}/api/convert`, { method: "POST", body: legForm });
    assert.equal(legConv.status, 200);
    assert.equal(legConv.headers.get("content-type"), "image/jpeg");

    console.log("ALL E2E CHECKS PASSED!");
  } finally {
    if (nextProc && nextProc.exitCode === null) nextProc.kill("SIGTERM");
    if (api && api.exitCode === null) api.kill("SIGTERM");
    await fs.rm(path.join(ROOT, ".tmp", "fc-blobs"), { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("E2E TEST FAILED:", err);
  process.exit(1);
});
