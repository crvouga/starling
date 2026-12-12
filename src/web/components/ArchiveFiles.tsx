import { useEffect, useState } from "react";
import { Button, Spinner } from "@heroui/react";
import { formatBytes, MAX_UPLOAD_BYTES } from "../../domain/uploads.ts";

interface Entry { path: string; file: File }

/** Extract a chosen file into Resources without writing archive paths to disk. */
export function ArchiveFiles({file, onSave}: {file: Blob; onSave:(file:File) => Promise<void>}) {
  const [entries, setEntries] = useState<Entry[]>();
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [query, setQuery] = useState("");
  useEffect(() => {
    const worker = new Worker(new URL("./archive.worker.ts", import.meta.url), {type:"module"});
    const stop = () => { window.clearTimeout(timer); worker.terminate(); };
    const fail = () => { setError("Could not read archive."); stop(); };
    const timer = window.setTimeout(fail, 15000);
    worker.onerror = fail;
    worker.onmessage = ({data}) => {
      if (data.error) setError(data.error);
      else setEntries(data.entries);
      stop();
    };
    worker.postMessage(file);
    return stop;
  }, [file]);
  const matches = entries?.filter(item => item.path.toLowerCase().includes(query.toLowerCase()));
  return <>
    {error && <p role="alert" className="p-4 text-sm text-danger">{error}</p>}
    {!entries && !error && <Spinner aria-label="Reading archive" />}
    {entries && <input aria-label="Find in archive" type="search" placeholder="Find in archive…" value={query}
      onChange={e => setQuery(e.target.value)} className="m-3 rounded-lg border border-border bg-background px-3 py-2 text-sm" />}
    <ul className="min-h-0 flex-1 overflow-auto px-3">
      {matches?.map(item => <li key={item.path} className="flex items-center gap-2 border-b border-border py-2">
        <div className="min-w-0 flex-1">
          <p className="break-all text-sm">{item.path}</p>
          <p className="text-xs text-muted">{formatBytes(item.file.size)}</p>
        </div>
        <Button size="sm" variant="secondary" isDisabled={pending || item.file.size > MAX_UPLOAD_BYTES}
          aria-label={"Extract " + item.path} onPress={async () => {
            setPending(true);
            setError("");
            try { await onSave(item.file); }
            catch (e) { setError(e instanceof Error ? e.message : "Could not extract file."); }
            finally { setPending(false); }
          }}>Extract</Button>
      </li>)}
      {matches?.length === 0 && <li className="text-sm text-muted">No files found.</li>}
    </ul>
  </>;
}
