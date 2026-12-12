import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Button, Spinner } from "@heroui/react";
import { ArrowDownAZ, ArrowUpAZ, Redo2, Undo2 } from "lucide-react";
import Papa from "papaparse";
import { useFileEdits } from "../file-edits.ts";
import { IconButton } from "../ui/icons.tsx";
import { MAX_CELL, MAX_COLUMNS, MAX_ROWS, type Sheet } from "./upload-table.ts";
import { address, cached, col, evaluate, id, letters, numeric, original, row, validate, type Changes, type Edits } from "./upload-table-model.ts";

interface Props {
  file: Blob;
  name: string;
  kind: "xlsx" | "csv" | "tsv";
  onSave: (file: File) => Promise<void>;
}

interface Page { names: string[]; index: number; sheet: Sheet }
interface History { edits: Edits; past: Edits[]; future: Edits[] }
function sameValues(a: Edits, b: Edits) {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const [key, value] of a) if (b.get(key) !== value) return false;
  return true;
}
const empty: History = { edits: new Map(), past: [], future: [] };
const sequence = (length: number) => Array.from({ length }, (_, i) => i);

export function SpreadsheetEditor({ file, name, kind, onSave }: Props) {
  const worker = useRef<Worker | null>(null);
  const [page, setPage] = useState<Page>();
  const [books, setBooks] = useState(new Map<number, History>());
  const [saved, setSaved] = useState<Changes>(new Map());
  const pending = useRef<Changes>(new Map());
  const dirty = new Set([...books.keys(), ...saved.keys()].filter(i =>
    !sameValues(books.get(i)?.edits ?? empty.edits, saved.get(i) ?? empty.edits)));
  const [busy, setBusy] = useState(true);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const saveHandler = useRef(onSave);
  useEffect(() => { saveHandler.current = onSave; }, [onSave]);
  const timer = useRef<number>(0);
  function send(data: object, transfer: Transferable[] = []) {
    setBusy(true);
    setError("");
    const reader = worker.current!;
    timer.current = window.setTimeout(() => {
      reader.terminate();
      setError("Spreadsheet timed out. Reopen the file to try again.");
      setBusy(false);
      setSaving(false);
      worker.current = null;
    }, 15000);
    reader.postMessage(data, transfer);
  }

  useEffect(() => {
    const reader = new Worker(new URL("./upload-table.worker.ts", import.meta.url), { type: "module" });
    worker.current = reader;
    setPage(undefined);
    setBooks(new Map());
    setSaved(new Map());
    setMessage("");
    setError("");
    setBusy(true);
    const fail = (reason: string) => {
      window.clearTimeout(timer.current);
      setBusy(false);
      setSaving(false);
      setError(reason);
    };
    reader.onerror = () => fail("Unable to open this spreadsheet.");
    reader.onmessage = async ({ data }) => {
      window.clearTimeout(timer.current);
      if (data.error) return fail(data.error);
      if (data.result) {
        const copy = /\.(xlsx|csv|tsv)$/i.test(name) ? name : name + "." + kind;
        const type = kind === "xlsx" ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          : kind === "csv" ? "text/csv" : "text/tab-separated-values";
        try {
          await saveHandler.current(new File([data.result], copy, { type }));
          if (worker.current !== reader) return;
          setSaved(pending.current);
          setMessage("Saved a copy in Resources");
          setSaving(false);
        } catch (e) {
          if (worker.current === reader) fail(e instanceof Error ? e.message : "Could not save copy.");
          return;
        }
      } else setPage(data);
      setBusy(false);
    };
    void file.arrayBuffer().then(buffer => {
      if (worker.current === reader) send({ bytes: new Uint8Array(buffer), kind, index: 0 }, [buffer]);
    }).catch(() => fail("Unable to read file."));
    return () => {
      window.clearTimeout(timer.current);
      reader.terminate();
      worker.current = null;
    };
  }, [file, name, kind]);

  if (!page) return error ? <p className="m-auto p-4 text-sm" role="alert">{error}</p> :
    <div className="m-auto"><Spinner size="sm" aria-label="Loading spreadsheet" /></div>;
  const { sheet, names, index } = page;
  function save(current?: Edits) {
    if (!worker.current || busy) return;
    const changes: Changes = new Map();
    for (const [i, history] of books) if (history.edits.size) changes.set(i, history.edits);
    if (current) changes.set(index, current);
    setMessage("");
    setSaving(true);
    pending.current = changes;
    send({ changes });
  }

  return <>
    <div inert={busy} className="flex min-h-0 flex-1 flex-col text-xs">
      <Grid key={index} sheet={sheet} excel={kind === "xlsx"} history={books.get(index) ?? empty}
        update={history => {
          setBooks(prev => new Map(prev).set(index, history));
          setMessage("");
          setError("");
        }} save={save} saving={saving} changed={dirty.size > 0} disabled={!worker.current} report={setError} />
      {names.length > 0 && <div role="group" aria-label="Worksheets" className="flex shrink-0 overflow-x-auto border-t border-border">
        {names.map((label, i) => <button key={i} aria-pressed={i === index}
          className="shrink-0 border-b-2 border-transparent px-4 py-2 hover:bg-default aria-pressed:border-accent aria-pressed:font-semibold"
          disabled={!worker.current} onClick={() => { if (i !== index) send({ index: i }); }}>
          {label}{dirty.has(i) && <span aria-hidden="true"> •</span>}
        </button>)}
      </div>}
    </div>
    {(error || message || busy) && <p role={error ? "alert" : "status"} className="shrink-0 px-3 py-1 text-xs break-words">
      {error || (busy ? saving ? "Saving copy…" : "Loading sheet…" : message)}
    </p>}
  </>;
}

interface GridProps {
  sheet: Sheet;
  excel: boolean;
  history: History;
  update: (history: History) => void;
  save: (current?: Edits) => void;
  saving: boolean;
  changed: boolean;
  disabled: boolean;
  report: (message: string) => void;
}

function Grid({ sheet, excel, history, update, save, saving, changed, disabled, report }: GridProps) {
  const { edits, past, future } = history;
  const [anchor, setAnchor] = useState(0);
  const [active, setActive] = useState(0);
  const [draft, setDraft] = useState<{ value: string; inline: boolean }>();
  const [filter, setFilter] = useState("");
  const [sort, setSort] = useState<{ column: number; direction: number }>();
  const table = useRef<HTMLTableElement>(null);
  const focusCell = useRef(false);
  useLayoutEffect(() => {
    if (focusCell.current && !draft) {
      table.current?.querySelector<HTMLElement>('[data-cell="' + active + '"]')?.focus();
      focusCell.current = false;
    }
  });
  const readOnly = disabled || sheet.truncated || !!sheet.readOnly;
  const { results, unsupported } = useMemo(() => excel ? evaluate(sheet, edits) :
    { results: new Map<number, string>(), unsupported: new Set<number>() }, [sheet, edits, excel]);
  const raw = (key: number) => edits.get(key) ?? original(sheet, key);
  useFileEdits(changed || (draft !== undefined && draft.value !== raw(active)));
  const display = (key: number) => results.get(key) ?? edits.get(key) ?? (cached(sheet, key) || sheet.formulas?.get(key) || "");
  const height = Math.max(sheet.rows.length, ...Array.from(edits.keys(), k => row(k) + 1));
  const width = Math.max(sheet.columns, ...Array.from(edits.keys(), k => col(k) + 1));
  const columns = sequence(Math.min(MAX_COLUMNS, Math.max(8, width + 2, col(active) + 1)));
  const query = filter.trim().toLowerCase();
  const visible = sequence(query || readOnly ? height : Math.min(MAX_ROWS, Math.max(24, height + 5, row(active) + 1)))
    .filter(r => !query || columns.some(c => display(id(r, c)).toLowerCase().includes(query)));
  if (sort) {
    const { column, direction } = sort;
    visible.sort((a, b) => {
      if (!a || !b) return a - b;
      const x = display(id(a, column)), y = display(id(b, column));
      if (!x || !y) return +!!y - +!!x;
      return direction * (numeric.test(x) && numeric.test(y) ? Number(x) - Number(y) : x.localeCompare(y, undefined, { numeric: true }));
    });
  }
  const start = visible.indexOf(row(anchor)), end = visible.indexOf(row(active));
  const left = Math.min(col(active), col(anchor)), right = Math.max(col(active), col(anchor));
  const selectedRows = end < 0 ? [] : visible.slice(start < 0 ? end : Math.min(start, end), Math.max(start, end) + 1);
  const selected = selectedRows.map(r => sequence(right - left + 1).map(offset => id(r, left + offset)));
  const values = selected.flat().map(display).filter(Boolean);
  const numbers = values.filter(v => numeric.test(v)).map(Number).filter(Number.isFinite);
  const sum = numbers.reduce((total, n) => total + n, 0);
  const range = new Set(selectedRows);

  function commit(batch: Edits) {
    if (readOnly) return;
    try { validate(sheet, batch); }
    catch { report("Edit too large or invalid. Limit " + MAX_CELL + " characters per cell."); return; }
    const next = new Map(edits);
    const inverse: Edits = new Map();
    for (const [key, value] of batch) {
      if (value === raw(key)) continue;
      inverse.set(key, raw(key));
      if (value === original(sheet, key)) next.delete(key);
      else next.set(key, value);
    }
    if (inverse.size) update({ edits: next, past: [...past.slice(-99), inverse], future: [] });
    return next;
  }

  function restore(redo: boolean) {
    const stack = redo ? future : past;
    const batch = stack.at(-1);
    if (!batch) return;
    const inverse = new Map<number, string>();
    const next = new Map(edits);
    for (const [key, value] of batch) {
      inverse.set(key, raw(key));
      if (value === original(sheet, key)) next.delete(key);
      else next.set(key, value);
    }
    update({ edits: next, past: redo ? [...past, inverse] : past.slice(0, -1),
      future: redo ? future.slice(0, -1) : [...future, inverse] });
  }

  function select(key: number, extend = false) {
    if (!extend) setAnchor(key);
    setActive(key);
    focusCell.current = true;
    if (active === key && !draft) {
      table.current?.querySelector<HTMLElement>('[data-cell="' + key + '"]')?.focus();
      focusCell.current = false;
    }
  }
  function move(key: string, shift: boolean) {
    const delta = shift && (key === "Tab" || key === "Enter") ? -1 : 1;
    const dy = key === "ArrowUp" ? -1 : key === "ArrowDown" ? 1 : key === "Enter" ? delta : 0;
    const dx = key === "ArrowLeft" ? -1 : key === "ArrowRight" ? 1 : key === "Tab" ? delta : 0;
    const r = visible[end + dy] ?? (query || sort ? row(active) : row(active) + dy);
    const c = key === "Home" ? 0 : key === "End" ? Math.max(0, width - 1) : col(active) + dx;
    if (r >= 0 && r < MAX_ROWS && c >= 0 && c < MAX_COLUMNS) select(id(r, c), shift && key !== "Tab" && key !== "Enter");
    else select(active);
  }
  function keyboard(event: KeyboardEvent) {
    event.stopPropagation();
    if (event.nativeEvent.isComposing || draft) return;
    const { key, ctrlKey, metaKey, shiftKey } = event;
    if (ctrlKey || metaKey) {
      if (key.toLowerCase() === "z" || key.toLowerCase() === "y") restore(shiftKey || key.toLowerCase() === "y");
      else if (key.toLowerCase() === "s" && !disabled) save();
      else if (key.toLowerCase() === "a") {
        setAnchor(id(visible[0] ?? 0, 0));
        select(id(visible.filter(r => r < height).at(-1) ?? 0, Math.max(0, width - 1)), true);
      } else return;
    } else if (["ArrowUp","ArrowDown","ArrowLeft","ArrowRight","Home","End","Tab"].includes(key)) move(key, shiftKey);
    else if (key === "Delete" || key === "Backspace") commit(new Map(selected.flat().map(k => [k, ""])));
    else if (key === "Escape") select(active);
    else if (!readOnly && (key === "Enter" || key === "F2" || (key.length === 1 && !event.altKey))) {
      setDraft({ value: key.length === 1 ? key : raw(active), inline: true });
    } else return;
    event.preventDefault();
  }
  function editor(inline: boolean) {
    return <textarea autoFocus={inline} rows={1} readOnly={readOnly || end < 0}
      aria-label={inline ? "Edit " + address(active) : "Formula bar"}
      className={inline ? "block h-7 w-full resize-none bg-background px-2 py-1 outline-none" :
        "h-8 min-w-0 flex-1 resize-none bg-transparent px-2 py-2 outline-none focus:bg-default"}
      onFocus={e => {
        if (inline) e.currentTarget.setSelectionRange(e.currentTarget.value.length, e.currentTarget.value.length);
      }}
      value={draft?.value ?? raw(active)}
      onChange={e => setDraft({ inline, value: e.currentTarget.value })}
      onBlur={e => {
        if (draft && inline === draft.inline) commit(new Map([[active, e.currentTarget.value]]));
        setDraft(undefined);
      }}
      onKeyDown={e => {
        e.stopPropagation();
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
          e.preventDefault();
          const current = commit(new Map([[active, e.currentTarget.value]]));
          setDraft(undefined);
          if (current) save(current);
          return;
        }
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Escape") {
          e.preventDefault();
          setDraft(undefined);
          select(active);
        }
        if (e.key === "Tab" || (e.key === "Enter" && !e.altKey && !e.shiftKey)) {
          e.preventDefault();
          e.currentTarget.blur();
          move(e.key, e.shiftKey);
        }
      }} />;
  }
  function toggle(direction: number) {
    setSort(sort?.column === col(active) && sort.direction === direction ? undefined : { column: col(active), direction });
    setAnchor(active);
  }

  return <>
    <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border px-2 py-1">
      <IconButton className="size-8 min-w-8" label="Undo" icon={Undo2} isDisabled={!past.length} onPress={() => restore(false)} />
      <IconButton className="size-8 min-w-8" label="Redo" icon={Redo2} isDisabled={!future.length} onPress={() => restore(true)} />
      {[1, -1].map(direction => <IconButton key={direction} className="size-8 min-w-8"
        label={"Sort view by " + letters(col(active)) + (direction === 1 ? " ascending" : " descending") + " (keep first row)"}
        icon={direction === 1 ? ArrowDownAZ : ArrowUpAZ} active={sort?.direction === direction && sort.column === col(active)}
        onPress={() => toggle(direction)} />)}
      <input type="search" aria-label="Filter rows" placeholder="Filter rows" value={filter}
        className="h-8 min-w-20 flex-1 rounded-lg bg-default px-2"
        onChange={e => { setFilter(e.target.value); setAnchor(active); }} />
      <Button size="sm" isDisabled={saving || disabled || (!changed && !draft)} onPress={() => save()}>Save as copy</Button>
    </div>
    <div className="flex shrink-0 items-center border-b border-border">
      <span className="w-16 border-r border-border text-center font-medium">{address(active)}</span>
      <span className="pl-3 font-serif text-sm text-muted italic">fx</span>{editor(false)}
    </div>
    <div className="min-h-0 flex-1 overflow-auto">
      <table ref={table} className="w-max select-none border-separate border-spacing-0 whitespace-nowrap tabular-nums"
        onKeyDown={keyboard}
        onCopy={e => {
          if (e.target instanceof HTMLTextAreaElement) return;
          e.preventDefault();
          e.clipboardData.setData("text/plain", Papa.unparse(selected.map(line => line.map(display)), { delimiter: "\t", newline: "\n" }));
        }}
        onPaste={e => {
          if (readOnly || e.target instanceof HTMLTextAreaElement) return;
          e.preventDefault();
          const text = e.clipboardData.getData("text/plain");
          if (!text || text.length > 512 * 1024) return report("Paste a smaller range.");
          const { data, errors } = Papa.parse<string[]>(text.replace(/(?:\r\n|\n|\r)$/, ""), { delimiter: "\t" });
          const batch: Edits = new Map();
          if (errors.length || (sort || query ? end + data.length > visible.length : data.length + row(active) > MAX_ROWS) ||
              data.some(line => line.length + col(active) > MAX_COLUMNS)) return report("Paste does not fit in this view.");
          data.forEach((line, i) => line.forEach((value, j) => batch.set(id(visible[end + i] ?? row(active) + i, col(active) + j), value)));
          commit(batch);
        }}>
        <thead className="sticky top-0 z-20 bg-default"><tr><th className="sticky left-0 bg-default" aria-label="Row" />
          {columns.map(c => <th key={c} className="h-7 border-r border-b border-border font-medium text-muted">
            {letters(c)}{sort?.column === c && (sort.direction === 1 ? " ↑" : " ↓")}
          </th>)}
        </tr></thead>
        <tbody>{visible.map(r => <tr key={r}>
          <th scope="row" className="sticky left-0 z-10 min-w-10 border-r border-b border-border bg-default px-2 font-normal text-muted">{r + 1}</th>
          {columns.map(c => {
            const key = id(r, c), value = display(key);
            const current = active === key;
            const marked = range.has(r) && c >= left && c <= right;
            return <td key={c} data-cell={key} tabIndex={current || end < 0 && r === visible[0] && c === 0 ? 0 : -1}
              className={"h-7 w-28 max-w-28 scroll-m-10 cursor-cell truncate border-r border-b border-border outline-none " +
                (current ? "bg-accent/10 ring-2 ring-accent ring-inset " : marked ? "bg-accent/10 " : "hover:bg-default/50 ") +
                (current && draft?.inline ? "" : "px-2 ") + (numeric.test(value) ? "text-right" : "")}
              title={unsupported.has(key) ? raw(key) + " — result unavailable or cached" : value}
              onMouseDown={e => {
                if (e.target instanceof HTMLTextAreaElement) return;
                e.preventDefault();
                if (document.activeElement instanceof HTMLTextAreaElement) document.activeElement.blur();
                select(key, e.shiftKey);
              }}
              onFocus={e => {
                if (e.currentTarget === e.target && end < 0) { setAnchor(key); setActive(key); }
              }}
              onMouseEnter={e => { if (e.buttons === 1 && !draft) select(key, true); }}
              onDoubleClick={() => { if (!readOnly) setDraft({ inline: true, value: raw(key) }); }}>
              {current && draft?.inline ? editor(true) : value}
            </td>;
          })}
        </tr>)}</tbody>
      </table>
      {!visible.length && <p className="p-3 text-muted">{query ? "No matching rows" : "Empty sheet"}</p>}
    </div>
    <div className="flex shrink-0 flex-wrap gap-x-4 border-t border-border px-3 py-1.5 text-muted">
      {sheet.truncated ? <span>Partial preview · Read-only</span> : sheet.readOnly ? <span>{sheet.readOnly} · Read-only</span> :
        <span>{height} rows × {width} columns</span>}
      {(sort || query) && <button className="text-accent" onClick={() => { setFilter(""); setSort(undefined); }}>Reset view</button>}
      {unsupported.size > 0 && <span>{unsupported.size} formulas unavailable or cached</span>}
      {selected.length * (right - left + 1) > 1 && <>
        <span>Count {values.length}</span>{numbers.length > 0 && <>
          <span>Sum {sum.toLocaleString()}</span><span>Average {(sum / numbers.length).toLocaleString()}</span>
        </>}
      </>}
    </div>
  </>;
}
