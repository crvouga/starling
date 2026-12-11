import { useEffect, useRef, useState } from "react";
import { Spinner } from "@heroui/react";
import { ChevronLeft, ChevronRight, Download } from "lucide-react";
import type { PDFDocumentLoadingTask, PDFDocumentProxy } from "pdfjs-dist";
import pdfWorker from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { formatBytes, isUploadId, MAX_UPLOAD_BYTES } from "../../domain/uploads.ts";
import type { ResourceAssociation } from "../../domain/resources.ts";
import type { Sheet } from "./upload-table.ts";

export function uploadUrl(resource: ResourceAssociation) {
  const key = resource.metadata.artifactKey;
  if (resource.type !== "artifact" || !key?.startsWith("upload:")) return null;
  const id = key.slice(7);
  return isUploadId(id) ? `/api/uploads/${id}` : null;
}

export function previewKind(name: string, contentType: string) {
  const mime = contentType.split(";")[0]!.trim().toLowerCase();
  if (/\.xlsx$/i.test(name) || mime === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet") return "xlsx";
  if (/\.tsv$/i.test(name) || mime === "text/tab-separated-values") return "tsv";
  if (/\.csv$/i.test(name) || mime === "text/csv") return "csv";
  if (/\.pdf$/i.test(name) || mime === "application/pdf") return "pdf";
  if (/\.(png|jpe?g|gif|webp|avif|bmp)$/i.test(name) || /^image\/(png|jpeg|gif|webp|avif|bmp)$/.test(mime)) return "image";
  if (mime.startsWith("text/") || /json|xml|yaml|javascript|typescript|toml|x-sh/.test(mime) ||
      /\.(txt|md|json|xml|ya?ml|log|html|css|js|ts)$/i.test(name)) return "text";
  return "unknown";
}

const loading = <div className="grid flex-1 place-items-center"><Spinner size="sm" aria-label="Loading preview" /></div>;
const unavailable = <p role="status" className="m-auto p-5 text-center text-sm text-muted">Preview unavailable. Download the file to open it.</p>;

export function UploadPreview({ url, name }: { url: string; name: string }) {
  const [file, setFile] = useState<Blob | null>();
  useEffect(() => {
    const controller = new AbortController();
    void fetch(url, { credentials: "same-origin", redirect: "error", signal: controller.signal })
      .then(async response => {
        if (!response.ok || Number(response.headers.get("content-length")) > MAX_UPLOAD_BYTES) throw new Error();
        const blob = await response.blob();
        if (!blob.size || blob.size > MAX_UPLOAD_BYTES) throw new Error();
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
      {file === undefined ? loading : file === null ? <p role="alert" className="m-auto text-sm">Could not load this file.</p>
        : kind === "image" ? <ImagePreview file={file} name={name} />
        : kind === "pdf" ? <PdfPreview file={file} />
        : kind === "text" ? <TextPreview file={file} />
        : kind === "unknown" ? unavailable : <TablePreview file={file} kind={kind} />}
    </section>
  );
}

function TextPreview({ file }: { file: Blob }) {
  const [text, setText] = useState<string>();
  const limit = 256 * 1024;
  useEffect(() => { void file.slice(0, limit).text().then(setText).catch(() => setText("Preview unavailable.")); }, [file]);
  return text === undefined ? loading : <pre className="overflow-auto p-4 text-xs whitespace-pre-wrap">{text}{file.size > limit && "\n[Showing the first 256 KiB]"}</pre>;
}

function ImagePreview({ file, name }: { file: Blob; name: string }) {
  const [src, setSrc] = useState("");
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    // Remove the supplied MIME type. The browser decodes raster bytes in an image-only context.
    const url = URL.createObjectURL(file.slice());
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);
  return failed ? unavailable : src ? <img className="min-h-0 w-full flex-1 object-contain p-3" src={src} alt={name} onError={() => setFailed(true)} /> : loading;
}

function PdfPreview({ file }: { file: Blob }) {
  const [pdf, setPdf] = useState<PDFDocumentProxy>();
  const [page, setPage] = useState(1);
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
    void pdf.getPage(page).then(async p => {
      if (!canvas.current || stopped) return;
      const { width, height } = p.getViewport({ scale: 1 });
      const viewport = p.getViewport({ scale: Math.min(1600 / width, 2400 / height) });
      canvas.current.width = viewport.width;
      canvas.current.height = viewport.height;
      render = p.render({ canvas: canvas.current, viewport });
      await render.promise;
      p.cleanup();
    }).catch(() => { if (!stopped) setFailed(true); });
    return () => { stopped = true; render?.cancel(); };
  }, [pdf, page]);
  if (failed) return unavailable;
  if (!pdf) return loading;
  return <>
    <div className="flex items-center justify-center gap-3 py-1 text-xs">
      <button aria-label="Previous page" className="p-2 disabled:opacity-30" disabled={page === 1} onClick={() => setPage(page - 1)}><ChevronLeft size={16} /></button>
      Page {page} of {pdf.numPages}
      <button aria-label="Next page" className="p-2 disabled:opacity-30" disabled={page === pdf.numPages} onClick={() => setPage(page + 1)}><ChevronRight size={16} /></button>
    </div>
    <div className="flex-1 overflow-auto bg-default p-3">
      <canvas key={page} ref={canvas} aria-label={`Page ${page}`} className="mx-auto w-full max-w-4xl bg-white shadow-sm" />
    </div>
  </>;
}

interface TableResult { names: string[]; index: number; sheet: Sheet }

function TablePreview({ file, kind }: { file: Blob; kind: string }) {
  const [result, setResult] = useState<TableResult | null>();
  const select = useRef<(index: number) => void>(() => {});
  useEffect(() => {
    const reader = new Worker(new URL("./upload-table.worker.ts", import.meta.url), { type: "module" });
    let stopped = false;
    let timeout: number;
    const stop = () => {
      stopped = true;
      window.clearTimeout(timeout);
      reader.terminate();
    };
    const fail = () => {
      if (!stopped) setResult(null);
      stop();
    };
    const armTimeout = () => {
      window.clearTimeout(timeout);
      timeout = window.setTimeout(fail, 15_000);
    };
    select.current = index => {
      armTimeout();
      reader.postMessage({ index });
    };
    reader.onmessage = event => {
      window.clearTimeout(timeout);
      if (!event.data) fail();
      else setResult(event.data);
    };
    reader.onerror = fail;
    armTimeout();
    void file.arrayBuffer().then(buffer => {
      if (!stopped) reader.postMessage({ bytes: new Uint8Array(buffer), kind, index: 0 }, [buffer]);
    }).catch(fail);
    return stop;
  }, [file, kind]);
  if (result === undefined) return loading;
  if (!result) return unavailable;
  const { names, index, sheet } = result;
  const columns = Array.from({ length: sheet.columns }, (_, i) => i);
  return <>
    <div key={index} className="flex-1 overflow-auto">
      {sheet.rows.length === 0 ? <p className="p-4 text-sm text-muted">Empty sheet</p> :
        <table className="border-separate border-spacing-0 text-xs whitespace-nowrap">
          <thead className="sticky top-0 z-10 bg-default"><tr><th aria-label="Row" />
            {columns.map(i => <th className="min-w-24 border-r border-b border-border py-1.5" key={i}>
              {i >= 26 && String.fromCharCode(64 + Math.floor(i / 26))}{String.fromCharCode(65 + i % 26)}
            </th>)}
          </tr></thead>
          <tbody>{sheet.rows.map((row, r) => <tr key={r} className="hover:bg-default/50">
            <th scope="row" className="sticky left-0 border-r border-b border-border bg-default px-3 text-muted">{r + 1}</th>
            {columns.map(c => <td className="max-w-80 truncate border-r border-b border-border px-3 py-1.5" key={c} title={row[c]}>{row[c]}</td>)}
          </tr>)}</tbody>
        </table>}
    </div>
    {sheet.truncated && <p className="px-3 py-1 text-xs text-muted">Partial preview. Download for all data.</p>}
    {names.length > 0 && <div role="group" aria-label="Worksheets" className="flex shrink-0 overflow-x-auto border-t border-border">
      {names.map((name, i) => <button key={i} aria-pressed={index === i} className="shrink-0 border-b-2 border-transparent px-4 py-2 text-xs hover:bg-default aria-pressed:border-accent aria-pressed:font-semibold"
        onClick={() => select.current(i)}>{name}</button>)}
    </div>}
  </>;
}
