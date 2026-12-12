import { z } from "zod";
import {
  sheetBounds, sheetPoint, SheetRequestSchema, SheetScriptSchema,
  type SheetRequest, type SheetResult, type SheetValue,
} from "../domain/sheets.ts";
import type { UserStore } from "./user-store.ts";

export interface SheetConfig {
  vaultKey?: string;
  /** Only the in-process local World supplies this map. */
  fixture?: Map<string, SheetValue>;
}

const demoValues = [["Region", "Revenue"], ["West", 24000]];
const utf8 = new TextEncoder();
const decode = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
const encode = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

async function vault(config: SheetConfig, owner: string, thread: string, id: string) {
  const bytes = decode(config.vaultKey ?? "");
  if (bytes.length !== 32) throw new Error();
  const key = await crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
  const params = (field: "scope" | "token", iv: Uint8Array<ArrayBuffer>) => ({
    name: "AES-GCM", iv, additionalData: utf8.encode(JSON.stringify([owner, thread, id, field, !!config.fixture])),
  });
  return {
    async seal(field: "scope" | "token", value: string) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const data = await crypto.subtle.encrypt(params(field, iv), key, utf8.encode(value));
      return encode(iv) + encode(new Uint8Array(data));
    },
    async open(field: "scope" | "token", value: string) {
      const data = await crypto.subtle.decrypt(params(field, decode(value.slice(0, 16))), key, decode(value.slice(16)));
      return new TextDecoder().decode(data);
    },
  };
}

const responseSchema = z.object({
  values: z.array(z.array(z.union([z.string(), z.number(), z.boolean()]))).default([]),
});

async function google(spreadsheetId: string, token: string, range: string, data?: unknown) {
  const suffix = data ? ":batchUpdate" : "/" + encodeURIComponent(range) + "?valueRenderOption=UNFORMATTED_VALUE";
  const response = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values${suffix}`, {
    method: data ? "POST" : "GET",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: data ? JSON.stringify({ valueInputOption: "RAW", data }) : undefined,
    redirect: "error", signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok || data) {
    await response.body?.cancel();
    if (!response.ok) throw new Error();
    return [];
  }
  const reader = response.body!.getReader();
  const buffer = new Uint8Array(256 * 1024);
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.length > buffer.length) {
      await reader.cancel();
      throw new Error();
    }
    buffer.set(value, size);
    size += value.length;
  }
  const text = new TextDecoder().decode(buffer.subarray(0, size));
  const { values } = responseSchema.parse(JSON.parse(text));
  if (values.some((row) => row.some((v) => typeof v === "string" && v.includes(token)))) throw new Error();
  return values;
}

export async function sheetAction(store: UserStore, config: SheetConfig, input: SheetRequest, actor: "agent" | "user" = "user"): Promise<SheetResult> {
  try {
    const req = SheetRequestSchema.parse(input);
    const { threadId, action } = req;
    if (actor === "agent" && action !== "inspect") throw new Error();
    const userId = store.sheetOwner(threadId);
    const credentialId = action === "connect" ? crypto.randomUUID() : req.credentialId;
    const { fixture } = config;
    const simulated = !!fixture;
    const row = action === "connect" ? null : store.sheetCredential(threadId, credentialId);
    let success = false;
    try {
      // An unavailable or rotated key must never prevent revocation.
      if (action === "history" || action === "revoke") {
        const scope = store.getThreadResource(threadId, "sheets:" + credentialId)?.metadata
          ?? store.getThreadResource(threadId, "credential:" + credentialId)?.metadata;
        if (typeof scope?.spreadsheetId !== "string" || typeof scope.range !== "string") throw new Error();
        const result = { credentialId, spreadsheetId: scope.spreadsheetId, range: scope.range, simulated: scope.simulated === true };
        if (action === "history") {
          return { ...result, revoked: !row!.token, history: store.sheetHistory(threadId, credentialId) };
        }
        store.revokeSheet(threadId, credentialId);
        success = true;
        return { ...result, revoked: true };
      }
      const cipher = await vault(config, userId, threadId, credentialId);
      if (action === "connect") {
        const { spreadsheetId, range, accessToken } = req;
        if (fixture && accessToken !== "local-fixture") throw new Error();
        // Public association fields must never duplicate the private bearer.
        if (spreadsheetId.includes(accessToken) || range.includes(accessToken)) throw new Error();
        const scope = { spreadsheetId, range, simulated };
        const sealed = await cipher.seal("scope", JSON.stringify(scope));
        const token = await cipher.seal("token", accessToken);
        store.saveSheet(threadId, credentialId, sealed, token, scope);
        success = true;
        return { credentialId, ...scope };
      }

      const { spreadsheetId, range } = JSON.parse(await cipher.open("scope", row!.scope)) as SheetResult;
      const result = { credentialId, spreadsheetId, range, simulated };
      if (!row!.token) throw new Error();
      const token = await cipher.open("token", row!.token);
      const { tab, start, width, height } = sheetBounds(range)!;
      const steps = action === "run" ? SheetScriptSchema.parse(req.script).steps : [];
      const writes = steps.map(({ cell, value }) => {
        const point = sheetPoint(cell);
        const x = point.col - start.col;
        const y = point.row - start.row;
        if (x < 0 || x >= width || y < 0 || y >= height) throw new Error();
        return { cell, value, x, y };
      });
      // Async I/O can interleave with thread deletion or revocation in the same DO.
      function checkActive() {
        if (store.sheetCredential(threadId, credentialId).token !== row!.token) throw new Error();
      }
      const fixtureKey = (x: number, y: number) => JSON.stringify([userId, spreadsheetId, tab, start.col + x, start.row + y]);
      async function read() {
        checkActive();
        const rows = fixture ? [] : await google(spreadsheetId, token, "'" + tab + "'!" + range.split("!")[1]);
        checkActive();
        if (rows.length > height || rows.some((r) => r.length > width)) throw new Error();
        // Sheets omits trailing blank cells and rows.
        return Array.from({ length: height }, (_, y) => Array.from({ length: width }, (_, x) =>
          fixture ? fixture.get(fixtureKey(x, y)) ?? demoValues[start.row + y - 1]?.[start.col + x - 1] ?? ""
            : rows[y]?.[x] ?? ""));
      }
      const before = await read();
      checkActive();
      if (action === "inspect") {
        success = true;
        return { ...result, values: before };
      }
      if (fixture) {
        for (const { x, y, value } of writes) fixture.set(fixtureKey(x, y), value);
      } else {
        await google(spreadsheetId, token, range, writes.map(({ cell, value }) => ({
          range: "'" + tab + "'!" + cell, values: [[value]],
        })));
      }
      const values = await read();
      checkActive();
      if (writes.some(({ x, y, value }) => values[y]![x] !== value)) throw new Error();
      success = true;
      return { ...result, before, values };
    } finally {
      if (action !== "history") {
        store.auditSheet(threadId, credentialId, { actor, userId, action, scriptId: action === "run" ? req.scriptId : null, success });
      }
    }
  } catch {
    // Never propagate provider responses, Zod input, vault errors or request headers over RPC.
    throw new Error("Sheet operation failed");
  }
}
