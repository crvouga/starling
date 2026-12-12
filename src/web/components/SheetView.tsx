import { Button } from "@heroui/react";
import { useEffect, useState } from "react";
import type { ResourceAssociation } from "../../domain/resources.ts";
import { sheetBounds, SheetScriptSchema, type SheetResult, type SheetValue } from "../../domain/sheets.ts";
import { sheetScriptUrl, type View } from "../../domain/views.ts";
import { api } from "../api.ts";

type Sheet = Extract<View, { kind: "sheet" }>;
type Command = { action: "inspect" | "revoke" } | { action: "run"; scriptId: string };

export function SheetView({ threadId, view, resources, visible }: {
  threadId: string;
  view: Sheet;
  resources: readonly ResourceAssociation[];
  visible: boolean;
}) {
  const { credentialId, spreadsheetId, range, simulated } = view;
  const [record, setRecord] = useState<SheetResult | null>(null);
  const [snapshot, setSnapshot] = useState<SheetResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [notice, setNotice] = useState("");
  const [revision, setRevision] = useState(0);
  const [historyError, setHistoryError] = useState(false);
  const scripts = resources.filter(item => sheetScriptUrl(item));
  const [selection, setSelection] = useState(scripts[0]?.id);
  const selected = scripts.find(item => item.id === selection);
  const firstScriptId = scripts[0]?.id;
  useEffect(() => {
    if (!selection && firstScriptId) setSelection(firstScriptId);
  }, [selection, firstScriptId]);
  const history = record?.history ?? [];
  const revoked = record?.revoked || resources.some(item => item.metadata.credentialId === credentialId && item.state === "revoked");
  const disabled = busy || !record || historyError || !!revoked;

  // Both the sheet and its credential can be open. Recheck scope on tab changes and after writes.
  useEffect(() => {
    if (!visible) {
      setRecord(null);
      setConfirm(false);
      return;
    }
    if (busy) return;
    let current = true;
    setHistoryError(false);
    void api.sheetAction({ action: "history", threadId, credentialId }).then(result => {
      if (!current) return;
      if (result.credentialId !== credentialId || result.spreadsheetId !== spreadsheetId ||
          result.range !== range || result.simulated !== simulated) throw new Error();
      setRecord(result);
    }).catch(() => { if (current) setHistoryError(true); });
    return () => { current = false; };
  }, [visible, busy, revision, threadId, credentialId, spreadsheetId, range, simulated]);

  async function perform(command: Command) {
    if (disabled) return;
    setBusy(true);
    setRecord(null);
    setNotice("");
    setConfirm(false);
    setSnapshot(null);
    try {
      const result = await api.sheetAction({ ...command, threadId, credentialId });
      if (command.action === "revoke") {
        setRecord({ ...result, revoked: true });
      } else {
        setSnapshot(result);
        setNotice(command.action === "run" ? "Script ran. Review the returned values below." : "Range inspected.");
      }
    } catch {
      setNotice(command.action === "run" ? "Could not verify the run. Inspect the range before retrying." : "Could not complete this action. Check access and try again.");
    } finally {
      setBusy(false);
    }
  }

  return <section aria-label="Google Sheet" className="absolute inset-0 overflow-y-auto text-sm">
    <div className="mx-auto max-w-3xl space-y-5 p-4">
      <header className="space-y-1 break-all">
        <h2 className="text-base font-semibold">{simulated ? "Google Sheet · Local fixture" : "Google Sheet"}</h2>
        <p>{spreadsheetId} · <code>{range}</code></p>
      </header>
      {revoked ? <p role="status">Access revoked</p> : <>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" isDisabled={disabled} onPress={() => void perform({ action: "inspect" })}>Inspect range</Button>
          <Button size="sm" variant="secondary" isDisabled={disabled} onPress={() => setConfirm(true)}>Revoke access</Button>
        </div>
        {confirm && <div className="space-y-2">
          <p className="break-words">Revoke this thread’s credential for {spreadsheetId} · {range}?</p>
          <div className="flex gap-2">
            <Button size="sm" variant="secondary" onPress={() => setConfirm(false)}>Cancel</Button>
            <Button size="sm" variant="danger" isDisabled={disabled} onPress={() => void perform({ action: "revoke" })}>Confirm revoke</Button>
          </div>
        </div>}
        {(busy || notice) && <p role="status">{busy ? "Working…" : notice}</p>}
        {snapshot?.before && <Values label="Before" rows={snapshot.before} range={range} />}
        {snapshot?.values && <Values label="Current values" rows={snapshot.values} range={range} />}
        <div className="space-y-3 border-t border-border pt-4">
          {scripts.length ? <>
            <label className="block font-medium">Saved script
              <select className="mt-2 block w-full rounded-lg border border-border bg-background p-2 font-normal"
                disabled={busy} value={selected?.id ?? ""} onChange={event => setSelection(event.target.value)}>
                {!selected && <option value="" disabled>Choose a script</option>}
                {scripts.map(item => <option key={item.id} value={item.id}>{item.displayName}</option>)}
              </select>
            </label>
            {selected && <ScriptReview key={JSON.stringify([selected.id, sheetScriptUrl(selected)])}
              url={sheetScriptUrl(selected)!} disabled={disabled || confirm}
              rerun={history.some(event => event.action === "run" && event.scriptId === selected.id && event.success)}
              target={spreadsheetId + " · " + range} approve={() => void perform({ action: "run", scriptId: selected.id })} />}
          </> : <p className="text-muted">Attach a .sheet.json file to review and run a saved script.</p>}
        </div>
      </>}
      <div className="space-y-2 border-t border-border pt-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-semibold">Verification history</h3>
          <Button size="sm" variant="secondary" isDisabled={busy} onPress={() => setRevision(value => value + 1)}>Refresh history</Button>
        </div>
        {historyError ? <p role="alert">Could not verify this credential. Refresh history to retry.</p> :
          !record ? <p>Checking access…</p> : !history.length ? <p>No activity yet.</p> :
          <ol className="divide-y divide-border">
            {history.toSorted((a, b) => b.atMs - a.atMs).map((event, index) => <li key={index} className="break-all py-2">
              <span className="font-medium">{event.action} · {event.success ? "Succeeded" : "Failed"}</span>
              {event.scriptId && <p title={event.scriptId}>{scripts.find(item => item.id === event.scriptId)?.displayName ?? event.scriptId}</p>}
              <p className="text-xs text-muted">{new Date(event.atMs).toLocaleString()} · {event.actor === "agent" ? "Agent for " : ""}{event.userId}</p>
            </li>)}
          </ol>}
      </div>
    </div>
  </section>;
}

interface ApprovalProps {
  target: string;
  disabled: boolean;
  rerun: boolean;
  approve: () => void;
}

function ScriptReview({ url, ...props }: ApprovalProps & { url: string }) {
  const [source, setSource] = useState<string | null>();
  useEffect(() => {
    const controller = new AbortController();
    void fetch(url, { credentials: "same-origin", redirect: "error", signal: controller.signal })
      .then(async response => {
        if (!response.ok || Number(response.headers.get("content-length")) > 32768) throw new Error();
        const bytes = await response.arrayBuffer();
        if (bytes.byteLength > 32768) throw new Error();
        const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        if (!controller.signal.aborted) setSource(text);
      }).catch(() => { if (!controller.signal.aborted) setSource(null); });
    return () => controller.abort();
  }, [url]);

  if (source === undefined) return <p>Loading saved script…</p>;
  if (source === null) return <p role="alert">Could not load the saved script. Use a UTF-8 file up to 32 KiB.</p>;
  return <SavedScript source={source} {...props} />;
}

export function SavedScript({ source, target, disabled, rerun, approve }: ApprovalProps & { source: string }) {
  const parsed = SheetScriptSchema.safeParse(source);
  return <>
    <pre data-testid="sheet-source" className="max-h-80 overflow-auto rounded-lg bg-default p-3 text-xs whitespace-pre-wrap break-all">{source}</pre>
    {parsed.success ? <>
      <ul className="max-h-40 overflow-auto divide-y divide-border">
        {parsed.data.steps.map(step => <li key={step.cell} className="flex gap-3 py-1 font-mono">
          <span>{step.cell}</span><span aria-hidden="true">→</span>
          <bdi className="min-w-0 break-all">{JSON.stringify(step.value)}</bdi>
        </li>)}
      </ul>
      <p className="break-words text-muted">Approval applies these changes once to <strong>{target}</strong>.</p>
      <Button size="sm" isDisabled={disabled} onPress={approve}>{rerun ? "Approve and rerun" : "Approve and run"}</Button>
    </> : <p role="alert">This file is not a valid sheet script.</p>}
  </>;
}

function columnName(column: number) {
  let name = "";
  while (column > 0) {
    column--;
    name = String.fromCharCode(65 + column % 26) + name;
    column = Math.floor(column / 26);
  }
  return name;
}

function Values({ label, rows, range }: { label: string; rows: SheetValue[][]; range: string }) {
  const bounds = sheetBounds(range);
  if (!bounds) return null;
  const columns = Array.from({ length: bounds.width }, (_, i) => columnName(bounds.start.col + i));
  return <div className="max-h-72 overflow-auto">
    <table aria-label={label} className="w-full border-collapse text-left text-xs">
      <caption className="pb-2 text-left text-sm font-medium">{label}</caption>
      <thead><tr><th />{columns.map(name => <th key={name} className="border border-border bg-default p-2">{name}</th>)}</tr></thead>
      <tbody>{Array.from({ length: bounds.height }, (_, i) => <tr key={i}>
        <th className="w-8 border border-border bg-default p-2">{bounds.start.row + i}</th>
        {columns.map((name, j) => <td key={name} className="border border-border p-2 whitespace-pre">{String(rows[i]?.[j] ?? "")}</td>)}
      </tr>)}</tbody>
    </table>
  </div>;
}
