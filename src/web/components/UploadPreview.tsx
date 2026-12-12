import { ArchiveFiles } from "./ArchiveFiles.tsx";
import { TextDocument } from "./TextDocument.tsx";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { Spinner } from "@heroui/react";
import { ChevronLeft, ChevronRight, Download } from "lucide-react";
import type { PDFDocumentLoadingTask, PDFDocumentProxy } from "pdfjs-dist";
import pdfWorker from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { formatBytes, isUploadId, MAX_UPLOAD_BYTES } from "../../domain/uploads.ts";
import type { ResourceAssociation } from "../../domain/resources.ts";

const SpreadsheetEditor = lazy(async () => ({ default: (await import("./SpreadsheetEditor.tsx")).SpreadsheetEditor }));
const OfficeDocument = lazy(async () => ({ default: (await import("./OfficeDocument.tsx")).OfficeDocument }));

export function uploadUrl(resource: ResourceAssociation) {
  const key = resource.metadata.artifactKey;
  if (resource.type !== "artifact" || !key?.startsWith("upload:")) return null;
  const id = key.slice(7);
  return isUploadId(id) ? `/api/uploads/${id}` : null;
}

export function previewKind(name: string, contentType: string) {
  const mime = contentType.split(";")[0]!.trim().toLowerCase();
  if (/\.docx$/i.test(name) || mime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document") return "docx";
  if (/\.pptx$/i.test(name) || mime === "application/vnd.openxmlformats-officedocument.presentationml.presentation") return "pptx";
  if (/\.odt$/i.test(name) || mime === "application/vnd.oasis.opendocument.text") return "odt";
  if (/\.odp$/i.test(name) || mime === "application/vnd.oasis.opendocument.presentation") return "odp";
  if (/\.xlsx$/i.test(name) || mime === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet") return "xlsx";
  if (/\.tsv$/i.test(name) || mime === "text/tab-separated-values") return "tsv";
  if (/\.csv$/i.test(name) || mime === "text/csv") return "csv";
  if (/\.(mp3|wav|ogg|m4a|flac|aac|opus)$/i.test(name) || mime.startsWith("audio/")) return "audio";
  if (/\.(webm|mp4|m4v|mov|ogv)$/i.test(name) || mime.startsWith("video/")) return "video";
  if (/\.pdf$/i.test(name) || mime === "application/pdf") return "pdf";
  if (/\.(png|jpe?g|gif|webp|avif|bmp)$/i.test(name) || /^image\/(png|jpeg|gif|webp|avif|bmp)$/.test(mime)) return "image";
  if (/\.zip$/i.test(name) || mime === "application/zip") return "zip";
  if (mime.startsWith("text/") || /json|xml|yaml|javascript|typescript|toml|x-sh/.test(mime) ||
      /\.(txt|md|markdown|jsonl?|xml|ya?ml|log|html|css|[mc]?[jt]sx?|sql|toml|ini|cfg|py|sh|rs|go|java|c|cpp|h|rb|php|swift|r|tex|diff|patch|env|srt|vtt|ics|vcf)$/i.test(name)) return "text";
  return "unknown";
}

const loading = <div className="grid flex-1 place-items-center"><Spinner size="sm" aria-label="Loading preview" /></div>;
const unavailable = <p role="status" className="m-auto p-5 text-center text-sm text-muted">Preview unavailable. Download the file to open it.</p>;

export function UploadPreview({ url, name, onSave = async () => { throw new Error("Saving is unavailable."); } }: {
  url: string; name: string; onSave?: (file:File) => Promise<void>;
}) {
  const [file, setFile] = useState<Blob | null>();
  useEffect(() => {
    const controller = new AbortController();
    void fetch(url, { credentials: "same-origin", redirect: "error", signal: controller.signal })
      .then(async response => {
        if (!response.ok || Number(response.headers.get("content-length")) > MAX_UPLOAD_BYTES) throw new Error();
        const blob = await response.blob();
        if (blob.size > MAX_UPLOAD_BYTES) throw new Error();
        setFile(blob);
      }).catch(() => { if (!controller.signal.aborted) setFile(null); });
    return () => controller.abort();
  }, [url]);
  const kind = previewKind(name, file?.type ?? "");
  return (
    <section aria-label={name} className="absolute inset-0 flex flex-col overflow-hidden">
      <div className="flex items-center gap-3 border-b border-border px-3 py-2 text-xs">
        <span className="min-w-0 flex-1 truncate font-medium" title={name}>{name}</span>
        {file && <span className="text-muted">{formatBytes(file.size)}</span>}
        <a href={url} download={name} className="inline-flex items-center gap-1.5 rounded-lg bg-default px-3 py-2 font-medium hover:opacity-80">
          <Download className="size-4" /> Download
        </a>
      </div>
      <Suspense fallback={loading}>
      {file === undefined ? loading : file === null ? <p role="alert" className="m-auto text-sm">Could not load this file.</p>
        : kind === "image" || kind === "audio" || kind === "video" ? <MediaPreview file={file} name={name} kind={kind} />
        : kind === "pdf" ? <PdfPreview file={file} />
        : kind === "text" ? <TextDocument file={file} name={name} onSave={onSave} />
        : kind === "zip" ? <ArchiveFiles file={file} onSave={onSave} />
        : kind === "unknown" ? unavailable
        : kind === "xlsx" || kind === "csv" || kind === "tsv"
          ? <SpreadsheetEditor file={file} kind={kind} name={name} onSave={onSave} />
          : <OfficeDocument file={file} kind={kind} name={name} onSave={onSave} />}
      </Suspense>
    </section>
  );
}

function MediaPreview({file, name, kind}: {file:Blob;name:string;kind:"image"|"audio"|"video"}) {
  const [zoom, setZoom] = useState(1);
  const [src, setSrc] = useState("");
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    // Remove the supplied MIME type. The browser decodes raster bytes in an image-only context.
    const url = URL.createObjectURL(file.slice());
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);
  if (failed) return unavailable;
  if (!src) return loading;
  if (kind === "video") return <video controls preload="metadata" aria-label={name} src={src} className="m-auto max-h-full min-h-0 w-full" onError={() => setFailed(true)} />;
  if (kind === "audio") return <audio controls preload="metadata" aria-label={name} src={src} className="m-auto w-full p-3" onError={() => setFailed(true)} />;
  return <>
    <div className="min-h-0 flex-1 overflow-auto">
      <img style={{width: zoom * 100 + "%", height: zoom * 100 + "%"}} className="max-w-none object-contain" src={src} alt={name} onError={() => setFailed(true)} />
    </div>
    <Zoom value={zoom} onChange={setZoom} />
  </>;
}

function Zoom({value, onChange}: {value:number; onChange:(next:number) => void}) {
  return <div className="flex items-center justify-center gap-2 text-xs">
    <button className="p-2" aria-label="Zoom out" disabled={value <= 0.5} onClick={() => onChange(value - 0.25)}>−</button>
    <button aria-label="Fit to view" onClick={() => onChange(1)}>{Math.round(value * 100)}%</button>
    <button className="p-2" aria-label="Zoom in" disabled={value >= 4} onClick={() => onChange(value + 0.25)}>+</button>
  </div>;
}

function PdfPreview({ file }: { file: Blob }) {
  const [pdf, setPdf] = useState<PDFDocumentProxy>();
  const [page, setPage] = useState(1);
  const [zoom, setZoom] = useState(1);
  const [text, setText] = useState("");
  const [read, setRead] = useState(false);
  const [failed, setFailed] = useState(false);
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    let task: PDFDocumentLoadingTask | undefined;
    let stopped = false;
    void Promise.all([import("pdfjs-dist"), file.arrayBuffer()]).then(async ([lib, data]) => {
      if (stopped) return;
      lib.GlobalWorkerOptions.workerSrc = pdfWorker;
      task = lib.getDocument({ data, useWorkerFetch: false, useWasm: false, maxImageSize: 16_000_000 });
      task.onPassword = () => { setFailed(true); void task?.destroy(); };
      const doc = await task.promise;
      if (!stopped) setPdf(doc);
    }).catch(() => { if (!stopped) setFailed(true); });
    return () => { stopped = true; void task?.destroy(); };
  }, [file]);
  useEffect(() => {
    if (!pdf) return;
    let stopped = false;
    let render: import("pdfjs-dist").RenderTask | undefined;
    setText("");
    void pdf.getPage(page).then(async p => {
      if (!canvas.current || stopped) return;
      const { width, height } = p.getViewport({ scale: 1 });
      const viewport = p.getViewport({ scale: Math.min(1600 / width, 2400 / height) });
      canvas.current.width = viewport.width;
      canvas.current.height = viewport.height;
      render = p.render({ canvas: canvas.current, viewport });
      await render.promise;
      const content = await p.getTextContent();
      if (!stopped) setText(content.items.map(i => "str" in i ? i.str + (i.hasEOL ? "\n" : " ") : "").join(""));
      p.cleanup();
    }).catch(() => { if (!stopped) setFailed(true); });
    return () => { stopped = true; render?.cancel(); };
  }, [pdf, page]);
  if (failed) return unavailable;
  if (!pdf) return loading;
  return <>
    <div className="flex items-center justify-center gap-3 py-1 text-xs">
      <button aria-label="Previous page" className="p-2 disabled:opacity-30" disabled={page === 1} onClick={() => setPage(page - 1)}><ChevronLeft size={16} /></button>
      <input type="number" key={page} aria-label="Page number" min={1} max={pdf.numPages} defaultValue={page}
        className="w-14 rounded border border-border bg-background p-1 text-center"
        onKeyDown={e => {if (e.key === "Enter") e.currentTarget.blur();}}
        onBlur={e => {
          const next = e.currentTarget.valueAsNumber;
          if (Number.isInteger(next) && next >= 1 && next <= pdf.numPages) setPage(next);
          else e.currentTarget.value = String(page);
        }} /> of {pdf.numPages}
      <button aria-label="Next page" className="p-2 disabled:opacity-30" disabled={page === pdf.numPages} onClick={() => setPage(page + 1)}><ChevronRight size={16} /></button>
      <button disabled={!text.trim()} className="p-1 disabled:opacity-40" onClick={() => setRead(!read)}>{read ? "Page" : "Text"}</button>
    </div>
    <div key={page} className="flex-1 overflow-auto bg-default p-3">
      {read && <pre className="whitespace-pre-wrap break-words text-sm">{text || "No text on this page"}</pre>}
      <canvas hidden={read} style={{width: zoom * 100 + "%"}} key={page} ref={canvas} aria-label={`Page ${page}`} className="mx-auto max-w-none bg-white shadow-sm" />
    </div>
    {!read && <Zoom value={zoom} onChange={setZoom} />}
  </>;
}
