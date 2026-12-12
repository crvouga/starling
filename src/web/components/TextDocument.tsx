import { useFileEdits } from "../file-edits.ts";
import { useEffect, useRef, useState } from "react";
import { Button, Spinner } from "@heroui/react";
import { MessageMarkdown } from "./MessageMarkdown.tsx";

const limit = 2 * 1024 * 1024;
export function TextDocument({file, name, onSave}: {file: Blob; name: string; onSave: (file: File) => Promise<void>}) {
  const [draft, setDraft] = useState<string>();
  const [baseline, setBaseline] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [query, setQuery] = useState("");
  const input = useRef<HTMLTextAreaElement>(null);
  const encoding = useRef({bom: false, crlf: false});
  const markdown = /\.(md|markdown)$/i.test(name) || file.type === "text/markdown";
  const large = file.size > limit;
  useEffect(() => {
    let cancelled = false;
    void file.slice(0, limit).arrayBuffer().then(buffer => {
      if (cancelled) return;
      const bytes = new Uint8Array(buffer);
      const text = new TextDecoder("utf-8", {fatal:true}).decode(bytes, {stream:large});
      if (text.includes("\0")) throw new Error();
      encoding.current = {bom: bytes[0] === 239 && bytes[1] === 187 && bytes[2] === 191, crlf: text.includes("\r\n")};
      const normalized = text.replace(/\r\n/g, "\n");
      setDraft(normalized);
      setBaseline(normalized);
    }).catch(() => { if (!cancelled) setError("Only UTF-8 text can be edited here. Download the original to keep its encoding."); });
    return () => { cancelled = true; };
  }, [file, large]);
  const dirty = draft !== undefined && draft !== baseline;
  useFileEdits(dirty);
  if (draft === undefined) return error ? <p role="alert" className="p-4 text-sm">{error}</p> : <Spinner aria-label="Loading text" />;
  const save = async () => {
    if (busy || !dirty || large) return;
    setBusy(true);
    setError("");
    try {
      const { bom, crlf } = encoding.current;
      const text = (bom ? "\uFEFF" : "") + (crlf ? draft.replace(/\n/g, "\r\n") : draft);
      await onSave(new File([text], name, {type:file.type || "text/plain"}));
      setBaseline(draft);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save. Your edits are still here.");
    } finally { setBusy(false); }
  };
  const find = () => {
    const el = input.current;
    if (!query || !el) return;
    const next = draft.indexOf(query, el.selectionEnd);
    const start = next === -1 ? draft.indexOf(query) : next;
    if (start === -1) { setError("No matches."); return; }
    setError("");
    el.focus();
    el.setSelectionRange(start, start + query.length);
    el.scrollTop = Math.max(0, (draft.slice(0, start).split("\n").length - 2) * parseFloat(getComputedStyle(el).lineHeight));
  };
  return <>
    <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2 text-xs">
      {editing && <input type="search" placeholder="Find…" aria-label="Find in file" value={query}
        onKeyDown={e => { if (e.key === "Enter") find(); }} onChange={e => setQuery(e.target.value)}
        className="min-w-16 flex-1 rounded-lg border border-border bg-background px-2 py-1.5"/>}
      {!editing && <span className="flex-1 text-muted">{large ? "First 2 MiB · Read only" : draft.length.toLocaleString() + " characters"}</span>}
      {!large && <Button size="sm" variant="secondary" onPress={() => setEditing(!editing)}>{editing ? "Preview" : "Edit"}</Button>}
      {dirty && <Button size="sm" isDisabled={busy} onPress={() => void save()}>{busy ? "Saving…" : "Save a copy"}</Button>}
    </div>
    {error && <p role="alert" className="px-3 py-1 text-sm text-danger">{error}</p>}
    {editing ? <textarea ref={input} aria-label="File contents" spellCheck={markdown} value={draft}
      onChange={e => setDraft(e.target.value)} onKeyDown={e => {
        if ((e.ctrlKey || e.metaKey) && e.key === "s") { e.preventDefault(); void save(); }
      }} className="min-h-0 flex-1 resize-none bg-background p-4 font-mono text-sm leading-6 outline-none" />
      : <div className="min-h-0 flex-1 overflow-auto bg-background p-5">
        {markdown && draft.length <= 200000 ? <MessageMarkdown text={draft} localFile /> :
          <pre className="whitespace-pre-wrap break-words font-mono text-sm leading-6">{draft}</pre>}
      </div>}
  </>;
}
