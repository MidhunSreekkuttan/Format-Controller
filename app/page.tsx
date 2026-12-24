"use client";

import { ChangeEvent, DragEvent, FormEvent, useRef, useState } from "react";

type OutputFormat = { value: string; label: string };
type FormatResponse = { source: string; outputs: OutputFormat[] };
const ACCEPTED = ".png,.jpg,.jpeg,.webp,.bmp,.tif,.tiff,.pdf,.txt,.html,.htm,.md,.markdown";
const extensionOf = (file: File) => file.name.split(".").pop()?.toLowerCase() ?? "file";
const readableSize = (size: number) => size < 1024 * 1024 ? `${Math.max(1, Math.round(size / 1024))} KB` : `${(size / 1024 / 1024).toFixed(1)} MB`;

async function apiError(response: Response, fallback: string) {
  try {
    const payload = await response.json();
    if (payload?.detail) return payload.detail;
  } catch {
    // Vercel and Next.js may return a non-JSON error page when a service is down.
  }
  if (response.status >= 500) return "The converter service could not process this request. Please try again.";
  return fallback;
}

export default function Home() {
  const inputRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [formatInfo, setFormatInfo] = useState<FormatResponse | null>(null);
  const [target, setTarget] = useState("");
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [error, setError] = useState("");

  async function choose(next?: File) {
    setError("");
    if (!next) return;
    if (next.size > 4 * 1024 * 1024) { setFile(null); setFormatInfo(null); setError("This file is larger than the 4 MB limit."); return; }
    setFile(next);
    setFormatInfo(null);
    setTarget("");
    try {
      const response = await fetch(`/api/formats?filename=${encodeURIComponent(next.name)}`);
      if (!response.ok) throw new Error(await apiError(response, "This file type is not supported yet."));
      const formats = await response.json() as FormatResponse;
      setFormatInfo(formats);
      setTarget(formats.outputs[0]?.value ?? "");
    } catch (reason) {
      setFile(null);
      setError(reason instanceof TypeError ? "Can’t reach the converter service. Check that npm run dev started both services." : reason instanceof Error ? reason.message : "Could not read this file type.");
    }
  }

  function onDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setDragging(false);
    void choose(event.dataTransfer.files[0]);
  }

  async function convert(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!file || !target) return;
    setBusy(true);
    setError("");
    try {
      const data = new FormData();
      data.append("file", file);
      data.append("target_format", target);
      const response = await fetch("/api/convert", { method: "POST", body: data });
      if (!response.ok) {
        throw new Error(await apiError(response, "Conversion failed. Please try another file."));
      }
      const blob = await response.blob();
      const disposition = response.headers.get("content-disposition") ?? "";
      const downloadName = disposition.match(/filename="?([^";]+)"?/i)?.[1];
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      const base = file.name.replace(/\.[^.]+$/, "") || "converted-file";
      link.href = url;
      link.download = downloadName ?? `${base}.${target === "jpeg" ? "jpg" : target}`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (reason) {
      setError(reason instanceof TypeError ? "Can’t reach the converter service. Check that npm run dev started both services." : reason instanceof Error ? reason.message : "Something went wrong. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  function onInput(event: ChangeEvent<HTMLInputElement>) { void choose(event.target.files?.[0]); }
  function clearFile() {
    setFile(null); setFormatInfo(null); setTarget(""); setError("");
    if (inputRef.current) inputRef.current.value = "";
  }

  return (
    <main className="page-shell">
      <nav className="topbar"><a className="brand" href="#top" aria-label="Format Controller home"><span className="brand-mark">f<span>.</span></span><span>format<span className="brand-light">controller</span></span></a><span className="privacy-pill"><span className="status-dot" /> Files aren’t kept</span></nav>
      <section className="hero" id="top">
        <div className="eyebrow"><span className="eyebrow-line" /> THE LITTLE TOOL THAT GETS IT DONE</div>
        <h1>Files, meet<br /><span>their new format.</span></h1>
        <p className="intro">Convert images and everyday documents in a couple of clicks.<br className="desktop-break" /> No account, no fuss, no files left behind.</p>
        <form className="converter-card" onSubmit={convert}>
          {!file ? (
            <div className={`dropzone ${dragging ? "is-dragging" : ""}`} onDragOver={(event) => { event.preventDefault(); setDragging(true); }} onDragLeave={() => setDragging(false)} onDrop={onDrop}>
              <input ref={inputRef} type="file" accept={ACCEPTED} className="visually-hidden" onChange={onInput} aria-label="Choose a file to convert" />
              <div className="upload-icon"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 16V4m0 0L7.5 8.5M12 4l4.5 4.5M4.5 15.5v3A1.5 1.5 0 0 0 6 20h12a1.5 1.5 0 0 0 1.5-1.5v-3" /></svg></div>
              <strong>Drop your file right here</strong>
              <span className="drop-sub">or <button className="text-button" type="button" onClick={() => inputRef.current?.click()}>browse files</button> to find it</span>
              <span className="file-hint">Images · PDF · Markdown · Text · HTML <i /> Up to 4 MB</span>
            </div>
          ) : (
            <div className="selected-file"><div className="file-icon">{extensionOf(file).slice(0, 4).toUpperCase()}</div><div className="file-info"><strong title={file.name}>{file.name}</strong><span>{readableSize(file.size)} · {formatInfo ? `${formatInfo.source} file ready` : "Checking format…"}</span></div><button type="button" className="remove-button" onClick={clearFile} aria-label="Remove selected file">×</button></div>
          )}
          {file && formatInfo && <div className="convert-row"><div className="format-control"><label htmlFor="target-format">CONVERT TO</label><div className="select-wrap"><select id="target-format" value={target} onChange={(event) => setTarget(event.target.value)}>{formatInfo.outputs.map((format) => <option key={format.value} value={format.value}>{format.label}</option>)}</select><span aria-hidden="true">⌄</span></div></div><button className="convert-button" type="submit" disabled={busy || !target}>{busy ? <><span className="spinner" /> Converting</> : <>Convert file <span aria-hidden="true">↗</span></>}</button></div>}
          {error && <p className="error-message" role="alert">{error}</p>}
          <div className="card-footer"><span><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.5 13 3v4.2c0 3.1-2 5.6-5 7.3-3-1.7-5-4.2-5-7.3V3l5-1.5Z"/><path d="m5.8 7.8 1.5 1.5 3-3.1"/></svg> Processed temporarily, then discarded</span><span>IMAGES · DOCUMENTS · PDF</span></div>
        </form>
        <div className="steps"><div className="step"><span className="step-number">01</span><div><strong>Drop it in</strong><span>Choose your file</span></div></div><span className="step-connector" /><div className="step"><span className="step-number">02</span><div><strong>Pick a format</strong><span>See your options</span></div></div><span className="step-connector" /><div className="step"><span className="step-number">03</span><div><strong>Take it with you</strong><span>Download and done</span></div></div></div>
      </section>
      <footer><span>© 2026 Format Controller</span><span>Simple tools. Your files stay yours.</span></footer>
    </main>
  );
}
