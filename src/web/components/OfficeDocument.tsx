import { useFileEdits } from "../file-edits.ts";
import { useEffect, useRef, useState } from "react";
import { Button, Spinner } from "@heroui/react";
import { ChevronLeft, ChevronRight, Copy, Pencil } from "lucide-react";
import { MAX_UPLOAD_BYTES, MAX_UPLOAD_NAME_LENGTH } from "../../domain/uploads.ts";
import type { OfficeKind, OfficePage } from "./office-document.ts";

type Props = { file: Blob; name: string; kind: OfficeKind; onSave: (file: File) => Promise<void> };
const mime = {
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  odt: "application/vnd.oasis.opendocument.text",
  odp: "application/vnd.oasis.opendocument.presentation",
};
const button = "inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-default px-3 py-2 text-xs font-medium hover:opacity-80 disabled:opacity-40";

export function OfficeDocument({ file, name, kind, onSave }: Props) {
  const [doc, setDoc] = useState<{ pages: OfficePage[]; editable: boolean } | null>();
  const [index, setIndex] = useState(0);
  const [editing, setEditing] = useState(false);
  const [selected, select] = useState<number>();
  const [edits, setEdits] = useState(new Map<number, string>());
  const [status, setStatus] = useState<"saving" | "saved" | "error">();
  const worker = useRef<Worker | null>(null);
  const save = useRef(onSave);
  useEffect(() => { save.current = onSave; }, [onSave]);
  const dirty = edits.size > 0 && status !== "saved";
  useFileEdits(dirty);
  useEffect(() => {
    setDoc(undefined);
    setIndex(0);
    setEditing(false);
    select(undefined);
    setEdits(new Map());
    setStatus(undefined);
    if (file.size > MAX_UPLOAD_BYTES) { setDoc(null); return; }
    const reader = new Worker(new URL("./office-document.worker.ts", import.meta.url), { type: "module" });
    worker.current = reader;
    function stop() {
      window.clearTimeout(timeout);
      reader.terminate();
      worker.current = null;
    }
    function fail() {
      if (worker.current !== reader) return;
      stop();
      setDoc(null);
    }
    const timeout = window.setTimeout(fail, 15_000);
    reader.onerror = fail;
    let loaded = false;
    reader.onmessage = async ({ data }) => {
      if (worker.current !== reader) return;
      window.clearTimeout(timeout);
      if (data.pages) setDoc(data);
      else if (data.bytes) {
        const suffix = "-copy." + kind;
        const base = name.replace(/\.[^.]+$/, "").slice(0, MAX_UPLOAD_NAME_LENGTH - suffix.length);
        try {
          await save.current(new File([data.bytes], base + suffix, { type: mime[kind] }));
          if (worker.current === reader) setStatus("saved");
        } catch {
          if (worker.current === reader) setStatus("error");
        }
      } else if (data.error && !loaded) fail();
      else setStatus("error");
      loaded = true;
    };
    void file.arrayBuffer().then(buffer => {
      if (worker.current === reader) reader.postMessage({ bytes: new Uint8Array(buffer), kind }, [buffer]);
    }).catch(fail);
    return stop;
  }, [file, kind, name]);

  if (doc === undefined) return <div className="grid flex-1 place-items-center"><Spinner size="sm" aria-label="Loading document" /></div>;
  if (!doc) return <p role="status" className="m-auto p-5 text-sm text-muted">Preview unavailable. Download the file to open it.</p>;
  const slides = kind === "pptx" || kind === "odp";
  const page = doc.pages[index]!;
  const active = selected === undefined ? undefined : page.paragraphs.flatMap(p => p.runs).find(run => run.id === selected);
  const saving = status === "saving";
  function move(delta: number) {
    select(undefined);
    setIndex(index + delta);
  }
  return <>
    <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2 text-xs">
      {slides && <>
        <button className={button} aria-label="Previous slide" disabled={!index} onClick={() => move(-1)}><ChevronLeft className="size-4" /></button>
        <span>Slide {index + 1} of {doc.pages.length}</span>
        <button className={button} aria-label="Next slide" disabled={index + 1 === doc.pages.length} onClick={() => move(1)}><ChevronRight className="size-4" /></button>
      </>}
      <span className="flex-1 text-muted">{editing ? "Select text to edit" : "Text preview"}</span>
      {doc.editable && <Button size="sm" variant="secondary" aria-pressed={editing} onPress={() => { select(undefined); setEditing(!editing); }}>
        <Pencil className="size-3.5" />{editing ? "Done" : "Edit text"}
      </Button>}
      {(editing || edits.size > 0) && <Button size="sm" isDisabled={!dirty || saving} onPress={() => {
        setStatus("saving");
        worker.current?.postMessage({ edits });
      }}><Copy className="size-3.5" />{saving ? "Saving…" : status === "saved" ? "Copy saved" : "Save a copy"}</Button>}
    </div>
    <div key={index} className="min-h-0 flex-1 overflow-auto bg-default/40 p-3 sm:p-6">
      <article className="mx-auto max-w-3xl space-y-3 rounded-lg border border-border bg-background p-5 text-sm leading-relaxed shadow-sm sm:p-10">
        {!page.paragraphs.some(p => p.runs.length) && <p className="text-muted">No previewable text.</p>}
        {page.paragraphs.map((p, i) => <p key={i} className={"whitespace-pre-wrap wrap-anywhere " + (p.heading || (slides && !i) ? "text-xl font-semibold" : "")}>
          {p.runs.map(({ text, id }, j) => {
            if (id === undefined) return <span key={j}>{text}</span>;
            const value = edits.get(id) ?? text;
            return editing ? <button key={j} aria-pressed={id === selected} onClick={() => select(id)}
              className="inline max-w-full rounded-sm text-left whitespace-pre-wrap wrap-anywhere hover:bg-accent/10 aria-pressed:bg-accent/20">{value || "∅"}</button>
              : <span key={j}>{value}</span>;
          })}
        </p>)}
      </article>
    </div>
    {active && selected !== undefined && <div className="flex items-center gap-2 border-t border-border p-3">
      <input key={selected} autoFocus maxLength={512000} aria-label="Selected text" className="min-w-0 flex-1 rounded-lg border border-border px-3 py-2 text-sm"
        disabled={saving} value={edits.get(selected) ?? active.text} onChange={event => {
          const next = new Map(edits);
          if (event.target.value === active.text) next.delete(selected);
          else next.set(selected, event.target.value);
          setEdits(next);
          setStatus(undefined);
        }} />
      <button className={button} disabled={saving || !edits.has(selected)} onClick={() => {
        const next = new Map(edits);
        next.delete(selected);
        setEdits(next);
        setStatus(undefined);
      }}>Reset</button>
    </div>}
    {status === "error" && <p role="alert" className="p-3 text-sm">Could not save a copy. Your edits are still here.</p>}
  </>;
}
