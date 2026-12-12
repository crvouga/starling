import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ResourceAssociation } from "../src/domain/resources.ts";
import { resourceView, sheetScriptUrl } from "../src/domain/views.ts";
import { SheetAttachment } from "../src/web/components/SheetAttachment.tsx";
import { SavedScript, SheetView } from "../src/web/components/SheetView.tsx";
import { loadedView } from "../src/web/viewer-state.ts";

const scope = { credentialId: "test", spreadsheetId: "demo-sheet", range: "Sheet1!A1:B2", simulated: true };
const sheet: ResourceAssociation = {
  type: "service", id: "sheets:test", displayName: "Sheet", subtitle: "", state: "linked",
  role: "informational", resolution: "unknown", source: "user", availableActions: [],
  metadata: scope, version: 1, lastSyncedAtMs: 0, staleAfterMs: null,
};

describe("sheet resources", () => {
  it("opens the sheet and matching credential in the same viewer and invalidates stale scopes", () => {
    const view = resourceView(sheet, "t");
    expect(view).toEqual({ kind: "sheet", ...scope });
    expect(resourceView({ ...sheet, type: "custom", id: "credential:test" }, "t")).toEqual(view);
    expect(resourceView({ ...sheet, id: "sheets:other" }, "t").kind).toBe("frame");
    const load = { target: JSON.stringify(view), reloads: 0 };
    expect(loadedView(sheet, "t", load)).toEqual(view);
    expect(loadedView({ ...sheet, metadata: { ...scope, range: "Sheet1!A3" } }, "t", load)).toBeNull();
  });

  it("offers only authenticated uploads as scripts, ignoring external addresses", () => {
    const id = "upl_" + "b".repeat(24);
    const script = { ...sheet, id: "artifact:upload:" + id, type: "artifact", displayName: "change.sheet.json", url: "https://example.com",
      metadata: { artifactKey: "upload:" + id } } as const;
    expect(sheetScriptUrl(script)).toBe("/api/uploads/" + id);
    expect(sheetScriptUrl({ ...script, displayName: "other.json" })).toBeNull();
    expect(sheetScriptUrl({ ...script, metadata: { artifactKey: "upload:../other" } })).toBeNull();
    expect(sheetScriptUrl({ ...script, type: "url" })).toBeNull();
    expect(sheetScriptUrl({ ...script, id: "other" })).toBeNull();
  });

  it("keeps fixture data separate from the live password field", () => {
    const form = (emulatorMode: boolean) => renderToStaticMarkup(createElement(SheetAttachment, {
      threadId: "t", emulatorMode, onCancel: vi.fn(), onAttached: vi.fn(),
    }));
    expect(form(true)).toContain("Local fixture");
    expect(form(true)).toContain("demo-sheet");
    expect(form(true)).not.toMatch(/password|local-fixture/);
    expect(form(false)).toContain('type="password"');
    expect(form(false)).not.toMatch(/local-fixture|demo-sheet|Local fixture/);
  });

  it("shows exact source before approval, never runs on render and rejects malformed scripts", () => {
    const approve = vi.fn();
    const review = (source: string, rerun: boolean) => renderToStaticMarkup(createElement(SavedScript, {
      source, rerun, approve, disabled: false, target: scope.range,
    }));
    const source = '{\n "version":1, "steps":[{"action":"set","cell":"B2","value":28000}]\n}';
    const first = review(source, false);
    expect(first).toContain(source.replaceAll('"', "&quot;"));
    expect(first.indexOf("Approve and run")).toBeGreaterThan(first.indexOf("28000"));
    expect(review(source, true)).toContain("Approve and rerun");
    expect(review("<script>", false)).not.toMatch(/Approve|<script>/);
    expect(approve).not.toHaveBeenCalled();
  });

  it("retains verification history but hides writes for revoked credentials", () => {
    const html = renderToStaticMarkup(createElement(SheetView, {
      threadId: "t", view: { kind: "sheet", ...scope }, visible: true, resources: [{ ...sheet, state: "revoked" }],
    }));
    expect(html).toContain("Verification history");
    expect(html).toContain("Access revoked");
    expect(html).not.toMatch(/Approve|Inspect range|Revoke access/);
  });
});
