import { describe, expect, it } from "vitest";
import type { ResourceAssociation } from "../src/domain/resources.ts";
import { resourceView, type View } from "../src/domain/views.ts";
import { loadedView } from "../src/web/viewer-state.ts";

const reference: ResourceAssociation = {
  id: "r", type: "custom", displayName: "Plan", subtitle: "Reference", state: "linked",
  role: "informational", resolution: "unknown", source: "user", availableActions: [],
  metadata: {}, version: 1, lastSyncedAtMs: 0, staleAfterMs: null,
};

function actions(view: View | null) {
  if (view?.kind !== "actions") throw new Error("Expected an action view");
  return view.actions.map(a => a.id);
}

describe("resource views", () => {
  it("keeps authenticated workspace content and external destinations in frames", () => {
    for (const type of ["artifact", "sandbox", "folder", "process", "service"] as const) {
      expect(resourceView({ ...reference, type }, "t")).toEqual({ kind: "frame", href: "/resources/t/r" });
    }
    const href = "https://docs.example/";
    expect(resourceView({ ...reference, type: "url", url: href }, "t")).toEqual({ kind: "frame", href });
    expect(resourceView({ ...reference, type: "preview", metadata: { previewUrl: href } }, "t"))
      .toEqual({ kind: "frame", href });
    expect(actions(resourceView(reference, "t"))).toContain("use_resource");
  });

  it("chooses the upload editor from validated identity and MIME metadata", () => {
    const id = "upl_" + "1".repeat(24);
    const file = { ...reference, type: "artifact", metadata: { artifactKey: "upload:" + id, mimeType: "text/csv" } } as const;
    expect(resourceView(file, "t")).toEqual({
      kind: "upload", url: "/api/uploads/" + id, format: { kind: "spreadsheet", format: "csv" },
    });
    expect(resourceView({ ...file, displayName: "report.docx" }, "t")).toMatchObject({
      kind: "upload", format: { kind: "office", format: "docx" },
    });
  });

  it("refreshes actions after a PR merges even when the tab stays loaded", () => {
    const pr = { ...reference, type: "github_pr", url: "https://github.com/o/r/pull/7",
      metadata: { owner: "o", repo: "r", number: 7 }, state: "open" } as const;
    const load = { target: "actions", reloads: 0 };
    expect(actions(loadedView(pr, "t", load))).toContain("merge");
    expect(actions(loadedView({ ...pr, state: "merged" }, "t", load))).toEqual(["view"]);
  });

  it("discards obsolete frame results and offers the same local actions on frame denial", () => {
    const url = "https://docs.example/";
    const resource = { ...reference, url };
    const load = { target: url, reloads: 0, frame: { status: "blocked", src: null, message: "Frame denied" } } as const;
    const denied = loadedView(resource, "t", load);
    expect(denied).toMatchObject({ kind: "actions", message: "Frame denied" });
    expect(actions(denied)).toEqual(actions(resourceView(reference, "t")));
    expect(loadedView({ ...resource, url: url + "new" }, "t", load)).toBeNull();
  });

  it("requires an available preview and rejects signed URLs for a previous port", () => {
    const preview = { ...reference, type: "preview", metadata: { sandboxId: "s", port: 8080 },
      state: "running", availableActions: [{ kind: "open_preview", label: "Open" }] } as const;
    const load = { target: "preview:s:8080", reloads: 0, frame: { status: "ready", src: "https://preview.example/" } } as const;
    expect(loadedView(preview, "t", load)).toEqual({ kind: "frame", href: load.frame.src });
    expect(loadedView({ ...preview, metadata: { sandboxId: "s", port: 9000 } }, "t", load)).toBeNull();
    expect(actions(resourceView({ ...preview, state: "stopped" }, "t"))).not.toContain("view");
    expect(actions(resourceView({ ...preview, availableActions: [] }, "t"))).not.toContain("view");
  });
});
