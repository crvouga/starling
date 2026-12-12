import { useEffect, useMemo, useRef, useState } from "react";
import { ScrollShadow } from "@heroui/react";
import { ChevronRight, CircleAlert, CircleCheck, GitMerge, MoreHorizontal, Plus, Terminal, Paperclip, Sheet } from "lucide-react";
import { composeIntentInstruction } from "../../domain/intents.ts";
import { dedupeResourcesForDisplay, describeResource, groupResourcesBySection, resolveResourceDestinationUrl, type ResourceAssociation } from "../../domain/resources.ts";
import { uploadFormat } from "../../domain/views.ts";
import type { ThreadSnapshot } from "../../domain/thread.ts";
import { useMutation } from "../../sync/react.tsx";
import { attachResourceMutation } from "../../sync/mutations.ts";
import { useFileResources } from "../file-resources.ts";
import { formatReference } from "../../domain/mentions.ts";
import { api, type SimulateWebhookParams } from "../api.ts";
import { usePaneKeyHandler, useRovingTabindex } from "../keyboard/list-navigation.ts";
import { resourceLinkHandlers, useResourceOpener } from "../resource-opener.ts";
import { ICON_BUTTON_CLASS, IconButton, ResourceStateGlyph, ResourceTypeIcon } from "../ui/icons.tsx";
import { FlipLayer } from "../ui/motion.tsx";
import { findHotkeyItem, useMenu, type MenuEntry } from "./ContextMenu.tsx";
import { SheetAttachment } from "./SheetAttachment.tsx";
import { buildResourceMenu } from "./resource-menu.tsx";

export interface ResourcesPaneProps {
  readonly thread: ThreadSnapshot | null;
  readonly onClose?: () => void;
  readonly onSendIntent: (text: string) => void;
  readonly onAddMentionPrefix: (prefix: string) => void;
  readonly emulatorMode?: boolean;
  readonly onExit?: () => void;
  readonly embedded?: boolean;
}

const referenceTypes = [
  ["new", "New file", "artifact", "Budget.xlsx or Notes.md", "n"],
  ["folder", "Workspace folder", "folder", "reports", "d"],
  ["file", "Workspace file", "artifact", "reports/summary.md", "f"],
  ["url", "Link", "url", "https://…", "u"],
  ["repo", "Repository", "github_repo", "owner/repository", "r"],
  ["pr", "Pull request", "github_pr", "owner/repository#42", "p"],
  ["issue", "Issue", "github_issue", "owner/repository#42", "i"],
  ["service", "Service emulator", "service", "postgres or stripe", "e"],
  ["process", "Background process", "process", "dev", "b"],
  ["resource", "Other resource", "custom", "Project brief", "o"],
] as const;
type ReferenceType = (typeof referenceTypes)[number];

const NO_RESOURCES: readonly ResourceAssociation[] = [];

/** A quiet list of links and their actions. Views open in the workspace's browser tabs. */
export function ResourcesPane(props: ResourcesPaneProps) {
  const threadId = props.thread?.id ?? null;
  const save = useFileResources();
  const attach = useMutation(attachResourceMutation);
  const [adding, setAdding] = useState<ReferenceType | null>(null);
  const [sheetThread, setSheetThread] = useState<string | null>(null);
  const [value, setValue] = useState("");
  const picker = useRef<HTMLInputElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const allResources = props.thread?.resources ?? NO_RESOURCES;
  const resources = useMemo(() => dedupeResourcesForDisplay(allResources), [allResources]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  useEffect(() => { setQuery(""); setSheetThread(null); setAdding(null); setNotice(null); }, [threadId]);
  useEffect(() => {
    if (adding) requestAnimationFrame(() => field.current?.focus());
  }, [adding]);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 4000);
    return () => window.clearTimeout(timer);
  }, [notice]);
  const asideRef = useRef<HTMLElement | null>(null);
  const menu = useMenu();
  const opener = useResourceOpener();
  useRovingTabindex(asideRef);
  const byId = useMemo(() => new Map(resources.map((r) => [r.id, r] as const)), [resources]);
  const { ordered, settled } = useMemo(() => {
    const grouped = groupResourcesBySection(resources);
    return { ordered: [...grouped.attention, ...grouped.settled], settled: new Set(grouped.settled) };
  }, [resources]);
  const visibleResources = ordered.filter((r) => `${r.displayName} ${r.subtitle ?? ""} ${r.type}`.toLowerCase().includes(query.toLowerCase()));
  const runSimulateWebhook = async (params: SimulateWebhookParams, fallback: string) => {
    setBusy(true);
    setNotice(null);
    try {
      const res = await api.simulateWebhook(params);
      setNotice(res.summary ?? fallback);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const simulate = (resource: ResourceAssociation, kind: SimulateWebhookParams["kind"], label: string) => {
    const { owner, repo, number, sha } = resource.metadata;
    if (!owner || !repo || !number) return;
    void runSimulateWebhook({ kind, owner, repo, number, sha }, label);
  };

  /** Open, quick actions, manage: the menu of a resource in the list. */
  const resourceMenu = (resource: ResourceAssociation): MenuEntry[] => {
    if (!threadId) return [];
    const entries = buildResourceMenu({ resource, threadId, opener, onNotice: setNotice });
    if (
      props.emulatorMode &&
      resource.type === "github_pr" &&
      resource.metadata.owner &&
      resource.metadata.repo &&
      resource.metadata.number
    ) {
      // Local development only: stand in for the GitHub webhooks that would follow.
      const removeAt = entries.findIndex((entry) => entry.id === "sep_remove");
      entries.splice(
        removeAt < 0 ? entries.length : removeAt,
        0,
        { id: "sep_sim", type: "separator" },
        {
          id: "sim_ci_fail",
          label: "Simulate CI Fail",
          icon: <CircleAlert />,
          onSelect: () => simulate(resource, "ci_failed", "Simulated CI failure"),
        },
        {
          id: "sim_ci_pass",
          label: "Simulate CI Pass",
          icon: <CircleCheck />,
          onSelect: () => simulate(resource, "ci_passed", "Simulated CI pass"),
        },
        {
          id: "sim_merge",
          label: "Merge PR (webhook)",
          icon: <GitMerge />,
          onSelect: () => simulate(resource, "pr_merged", "Simulated PR merge"),
        },
      );
    }
    return entries;
  };

  const attachFiles = async (files: File[]) => {
    if (!threadId) return;
    setBusy(true);
    const errors: string[] = [];
    for (const file of files) {
      try {
        await save(threadId, file);
      } catch (error) {
        errors.push(file.name + " — " + (error instanceof Error ? error.message : "Could not attach"));
      }
    }
    setBusy(false);
    setQuery("");
    setNotice(errors.join("\n") || null);
  };

  const addReference = async () => {
    if (!adding) return;
    const kind = adding[0];
    let name = value.trim();
    if (kind === "new") {
      if (!threadId || busy) return;
      setBusy(true);
      try {
        const { blankFile } = await import("../blank-file.ts");
        const file = blankFile(name);
        if (resources.some(r => r.displayName.toLowerCase() === file.name.toLowerCase())) throw new Error("Choose a different file name.");
        const created = await save(threadId, file);
        setAdding(null);
        setQuery("");
        setNotice(null);
        opener.open(created, threadId, "new");
      } catch (error) {
        setNotice(error instanceof Error ? error.message : "Could not create this file.");
      } finally { setBusy(false); }
      return;
    }
    const github = /^https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)(?:\/(pull|issues)\/(\d+))?\/?(?:[?#].*)?$/i.exec(name);
    if (github && ((kind === "pr" && github[2] !== "pull") || (kind === "issue" && github[2] !== "issues"))) {
      setNotice("Choose the matching GitHub resource type.");
      return;
    }
    if (github && (kind === "repo" || kind === "pr" || kind === "issue")) {
      name = github[1]! + (github[3] ? "#" + github[3] : "");
    }
    try {
      if (kind === "url") {
        const url = new URL(name);
        if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("Use an HTTP or HTTPS link without credentials.");
        name = url.href;
      }
      if (kind === "repo" && !/^[\w.-]+\/[\w.-]+$/.test(name)) throw new Error("Use owner/repository or a GitHub link.");
      if ((kind === "process" || kind === "service") && !/^[\w.-]+$/.test(name)) throw new Error("Enter a single name without spaces.");
      if ((kind === "pr" || kind === "issue") && !/^[\w.-]+\/[\w.-]+#[1-9]\d*$/.test(name)) throw new Error("Invalid GitHub number");
      const reference = formatReference(kind, name);
      if (threadId) await attach.mutate({ threadId, reference });
      else props.onAddMentionPrefix(reference + " ");
      setAdding(null);
      setQuery("");
      setNotice(null);
    } catch {
      setNotice("Could not attach this item. Try " + adding[3] + ".");
    }
  };

  const addMenu = (): MenuEntry[] => [
    {
      id: "upload", label: "Upload files or spreadsheets", icon: <Paperclip />,
      onSelect: () => {
        if (threadId) picker.current?.click();
        else {
          props.onExit?.();
          document.querySelector<HTMLInputElement>('main[aria-label="Thread"] input[type="file"]')?.click();
        }
      },
    },
    ...(threadId ? [{
      id: "sheet", label: "Google Sheet", icon: <Sheet />,
      onSelect: () => { setAdding(null); setNotice(null); setSheetThread(threadId); },
    }] : []),
    ...referenceTypes.filter(entry => threadId || entry[0] !== "new").map((entry) => ({
      id: "mention:" + entry[0], label: entry[1], hotkey: entry[4], icon: <ResourceTypeIcon type={entry[2]} />,
      onSelect: () => { setSheetThread(null); setValue(""); setNotice(null); setAdding(entry); },
    })),
    { id: "sep_intents", type: "separator" },
    {
      id: "intent:start_preview",
      label: "Start Preview",
      hotkey: "v",
      icon: <ResourceTypeIcon type="preview" />,
      onSelect: () => props.onSendIntent(composeIntentInstruction({ intentId: "start_preview" }).text),
    },
    {
      id: "intent:add_service",
      label: "Configure Emulator",
      hotkey: "c",
      icon: <ResourceTypeIcon type="mockingbird_fleet" />,
      onSelect: () => props.onSendIntent(composeIntentInstruction({ intentId: "add_service" }).text),
    },
    {
      id: "intent:add_script",
      label: "Add Script",
      hotkey: "s",
      icon: <Terminal />,
      onSelect: () => props.onSendIntent(composeIntentInstruction({ intentId: "add_script" }).text),
    },
  ];

  const openAddMenu = (anchor?: HTMLElement | null) => {
    const el = anchor ?? asideRef.current?.querySelector<HTMLElement>('[data-shortcut="resources.add"]');
    if (el) menu.openAtElement(el, addMenu(), "Add resource options");
  };

  const onPaneKeyDown = usePaneKeyHandler(asideRef, (e, item) => {
    if (e.key === "Escape") {
      e.preventDefault();
      props.onExit?.();
      return;
    }
    if (e.key.toLowerCase() === "a") {
      e.preventDefault();
      openAddMenu();
      return;
    }
    const resource = item ? byId.get(item.dataset.resourceId ?? "") : undefined;
    if (!item || !resource) return;
    const items = resourceMenu(resource);
    if (e.key.toLowerCase() === "m") {
      e.preventDefault();
      menu.openAtElement(item, items, `Context menu for ${resource.displayName}`);
      return;
    }
    const hit = findHotkeyItem(items, e.key);
    if (hit && hit.id !== "open") {
      e.preventDefault();
      hit.onSelect?.();
    }
  });

  const index = (
    <FlipLayer containerRef={asideRef}>
      <ScrollShadow
        onContextMenu={(e) => menu.openFromEvent(e, addMenu(), "Add resource options")}
        className="safe-bottom absolute inset-0 overflow-y-auto px-2 py-2"
      >
        <ul aria-label="Associated resources" className="space-y-0.5">
          {visibleResources.map((resource) => {
            const live = !settled.has(resource);
            return (
              <li
                key={resource.id}
                data-flip-id={resource.id}
                data-flip-group="resources"
                onContextMenu={(e) =>
                  menu.openFromEvent(e, resourceMenu(resource), `Context menu for ${resource.displayName}`)
                }
                className="group flex items-center gap-1 rounded-xl pr-1 pl-3 transition-colors hover:bg-default/60 focus-within:bg-default/60"
              >
                <a
                  href={resolveResourceDestinationUrl(resource, threadId ?? "")}
                  title={`${resource.displayName} — ${describeResource(resource)}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-kb-item=""
                  data-resource-id={resource.id}
                  // Click / Enter: a tab for the resource. ⌘/Ctrl-click or middle-click: in the background.
                  {...(threadId ? resourceLinkHandlers(opener, resource, threadId) : {})}
                  className="flex min-h-11 min-w-0 flex-1 items-center gap-2 py-2 text-left"
                >
                  <ResourceViewIcon resource={resource} className="size-5 md:size-4" />
                  <span className="min-w-0 flex-1">
                    <span
                      className={`block truncate text-base leading-snug md:text-sm ${
                        live ? "font-semibold text-foreground" : "font-medium text-foreground/85"
                      }`}
                    >
                      {resource.displayName}
                    </span>
                    <span className="block truncate text-xs leading-snug text-muted">{describeResource(resource)}</span>
                  </span>
                  <ResourceStateGlyph resource={resource} />
                </a>

                <button
                  type="button"
                  tabIndex={-1}
                  aria-label={`Actions for ${resource.displayName}`}
                  aria-haspopup="menu"
                  disabled={busy}
                  onClick={(e) =>
                    menu.openAtElement(
                      e.currentTarget,
                      resourceMenu(resource),
                      `Context menu for ${resource.displayName}`,
                      "end",
                    )
                  }
                  className={ICON_BUTTON_CLASS}
                >
                  <MoreHorizontal />
                </button>
              </li>
            );
          })}
        </ul>
        {visibleResources.length === 0 && (
          <p className="px-3 py-4 text-sm text-muted">{query ? "No matching resources." : "Add files, links or services to your message. Results from the agent appear here too."}</p>
        )}

        <button
          type="button"
          data-kb-item=""
          data-shortcut="resources.add"
          aria-haspopup="menu"
          onClick={(e) => openAddMenu(e.currentTarget)}
          className="flex min-h-14 w-full items-center gap-3 rounded-xl px-3 text-left text-base text-muted transition-colors hover:bg-default/60 hover:text-foreground md:min-h-12 md:text-sm"
        >
          <Plus aria-hidden="true" className="size-5 shrink-0 md:size-4" />
          Add resource
        </button>
      </ScrollShadow>
    </FlipLayer>
  );

  const Root = props.embedded ? "section" : "aside";
  return (
    <Root ref={asideRef} aria-label={props.embedded ? "All resources" : "Resources"} data-zone="resources" onKeyDown={onPaneKeyDown}
      className="safe-top flex h-full w-full flex-col bg-surface text-foreground">
      {!props.embedded && <header className="flex h-14 shrink-0 items-center gap-2 border-b border-border/60 px-3 md:h-12">
        <h2 data-shortcut="pane.focusResources" className="flex-1 text-sm font-semibold">Resources <span className="ml-1 text-xs font-normal text-muted">{resources.length}</span></h2>
        {!props.embedded && props.onClose && <IconButton label="Close resources pane" icon={ChevronRight} onPress={props.onClose} />}
      </header>}
      {(props.embedded || resources.length > 5 || !!query) && <input aria-label="Find a resource" type="search" placeholder="Find a resource…" value={query} onChange={(e) => setQuery(e.target.value)} className="m-3 rounded-lg border border-border bg-background px-3 py-2 text-sm outline-none focus:border-accent" />}
      {threadId && <input ref={picker} hidden type="file" multiple aria-label="Upload to resources"
        onChange={(e) => { void attachFiles(Array.from(e.currentTarget.files ?? [])); e.currentTarget.value = ""; }} />}
      {busy && <p role="status" className="px-3 py-2 text-sm text-muted">Working…</p>}
      {threadId && sheetThread === threadId && <SheetAttachment key={threadId} threadId={threadId}
        emulatorMode={!!props.emulatorMode} onCancel={() => setSheetThread(null)}
        onAttached={() => { setSheetThread(null); setQuery(""); setNotice("Google Sheet attached. Open it to inspect the range."); }} />}
      {adding && <form onSubmit={(e) => { e.preventDefault(); void addReference(); }}
        onKeyDown={(e) => { e.stopPropagation(); if (e.key === "Escape") setAdding(null); }}
        className="space-y-2 border-b border-border p-3 text-sm">
        <label className="block font-medium">{adding[1]}
          <input ref={field} required maxLength={2048} value={value} placeholder={adding[3]} onChange={(e) => setValue(e.target.value)}
            className="mt-2 block w-full rounded-lg border border-border bg-background px-3 py-2 outline-none focus:border-accent" />
        </label>
        {adding[0] === "service" && <div className="flex flex-wrap gap-2">
          {["postgres", "stripe", "aws", "resend"].map((name) => <button type="button" key={name} className="rounded bg-default px-2 py-1 text-xs" onClick={() => setValue(name)}>{name}</button>)}
        </div>}
        <div className="flex justify-end gap-2">
          <button type="button" className="px-2 text-muted" onClick={() => setAdding(null)}>Cancel</button>
          <button type="submit" disabled={!value.trim() || attach.pending || busy} className="rounded-lg bg-accent px-3 py-2 text-accent-foreground disabled:opacity-50">{adding[0] === "new" ? "Create" : threadId ? "Attach" : "Add to message"}</button>
        </div>
      </form>}
      {notice && <p role="status" className="border-b border-border/60 px-3 py-2 text-sm text-muted">{notice}</p>}
      <div className="relative min-h-0 flex-1">{index}</div>
    </Root>
  );
}

/** Resource rows and tabs use the same file format hints as the Viewer. */
export function ResourceViewIcon({ resource, className }: { resource?: ResourceAssociation; className: string }) {
  if ((resource?.type === "service" && resource.metadata.credentialId) ||
      (resource?.type === "artifact" && uploadFormat(resource.displayName, resource.metadata.mimeType).kind === "spreadsheet")) {
    return <Sheet className={`shrink-0 text-muted ${className}`} />;
  }
  return <ResourceTypeIcon type={resource?.type ?? "url"} className={className} />;
}
