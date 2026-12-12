import { Button } from "@heroui/react";
import { useRef, useState, type FormEvent } from "react";
import { api } from "../api.ts";

const field = "mt-1 block w-full rounded-lg border border-border bg-background px-3 py-2 outline-none focus:border-accent";

export function SheetAttachment({ threadId, emulatorMode, onCancel, onAttached }: {
  threadId: string;
  emulatorMode: boolean;
  onCancel: () => void;
  onAttached: () => void;
}) {
  const token = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    // Keep the token out of React state, form serialization and sync mutations.
    const accessToken = emulatorMode ? "local-fixture" : token.current?.value.trim();
    if (token.current) token.current.value = "";
    const fields = new FormData(event.currentTarget);
    const spreadsheetId = String(fields.get("spreadsheetId")).trim();
    const range = String(fields.get("range")).trim();
    setFailed(false);
    setBusy(true);
    try {
      if (!accessToken || !spreadsheetId || !range) throw new Error();
      await api.sheetAction({ action: "connect", threadId, spreadsheetId, range, accessToken });
      onAttached();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  return <form autoComplete="off" onSubmit={submit} className="max-h-full shrink-0 space-y-3 overflow-auto border-b border-border p-3 text-sm"
    onKeyDown={event => { event.stopPropagation(); if (event.key === "Escape" && !busy) onCancel(); }}>
    <h3 className="font-semibold">Google Sheet</h3>
    {emulatorMode && <p className="text-muted">Local fixture · Changes stay in the emulator.</p>}
    <label className="block">Spreadsheet ID
      <input name="spreadsheetId" maxLength={200} required autoFocus readOnly={emulatorMode || busy} className={field}
        defaultValue={emulatorMode ? "demo-sheet" : ""} />
    </label>
    <label className="block">Range
      <input name="range" maxLength={128} required readOnly={emulatorMode || busy} className={field}
        defaultValue={emulatorMode ? "Sheet1!A1:B2" : ""} placeholder="Sheet1!A1:B2" />
      {!emulatorMode && <span className="text-xs text-muted">Include the tab name and up to 1,000 cells.</span>}
    </label>
    {!emulatorMode && <label className="block">Google OAuth access token
      <input ref={token} type="password" maxLength={8194} required autoComplete="off" disabled={busy} className={field} />
      <span className="text-xs text-muted">Use a short-lived token. Keep it out of messages and files.</span>
    </label>}
    {failed && <p role="alert">Could not attach this sheet. Check the ID, range and access, then try again.</p>}
    <div className="flex flex-wrap justify-end gap-2">
      <Button type="button" size="sm" variant="secondary" isDisabled={busy} onPress={onCancel}>Cancel</Button>
      <Button type="submit" size="sm" isDisabled={busy}>{busy ? "Attaching…" : "Attach Google Sheet"}</Button>
    </div>
  </form>;
}
