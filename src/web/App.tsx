import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Card, Drawer, Spinner, Tooltip } from "@heroui/react";
import {
  GitBranch,
  Moon,
  Search,
  Settings,
  Sparkles,
  Sun,
} from "lucide-react";
import type { SnoozeRuleInput } from "../domain/lifecycle.ts";
import type { ResourceRole } from "../domain/resources.ts";
import type { ThreadSnapshot } from "../domain/thread.ts";
import type { ThemeMode } from "../domain/types.ts";
import type { GitHubRepoSummary } from "../integrations/github/client.ts";
import { api, type MeResponse, type ThreadListResponse } from "./api.ts";
import { CommandPalette } from "./components/CommandPalette.tsx";
import { ResourcesPane } from "./components/ResourcesPane.tsx";
import { SettingsModal } from "./components/SettingsModal.tsx";
import { ThreadPane } from "./components/ThreadPane.tsx";
import { ThreadsPane } from "./components/ThreadsPane.tsx";

const EMPTY_THREADS: ThreadListResponse = {
  attention: [],
  working: [],
  snoozed: [],
  settled: [],
  total: 0,
};

const LEFT_DEFAULT_WIDTH = 268;
const LEFT_MIN_WIDTH = 200;
const LEFT_MAX_WIDTH = 440;
const LEFT_STORAGE_KEY = "starling:left-sidebar-width";
const LEFT_OPEN_STORAGE_KEY = "starling:left-sidebar-open";

const RIGHT_DEFAULT_WIDTH = 480;
const RIGHT_MIN_WIDTH = 320;
const RIGHT_STORAGE_KEY = "starling:right-sidebar-width";
const RIGHT_OPEN_STORAGE_KEY = "starling:right-sidebar-open";

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(Math.round(value), min), Math.max(min, max));
}

function getRightMaxWidth(): number {
  if (typeof window === "undefined") return 960;
  return Math.max(RIGHT_MIN_WIDTH, Math.floor(window.innerWidth * 0.72));
}

function readStoredWidth(key: string, fallback: number, min: number, max: number): number {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return clamp(fallback, min, max);
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return clamp(fallback, min, max);
    return clamp(parsed, min, max);
  } catch {
    return clamp(fallback, min, max);
  }
}

function readStoredBool(key: string, fallback: boolean): boolean {
  try {
    const raw = localStorage.getItem(key);
    if (raw === "true") return true;
    if (raw === "false") return false;
    return fallback;
  } catch {
    return fallback;
  }
}

function resolveThemeMode(mode: ThemeMode): "light" | "dark" {
  const dark =
    mode === "dark" ||
    (mode === "system" &&
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-color-scheme: dark)").matches);
  return dark ? "dark" : "light";
}

function applyTheme(mode: ThemeMode): "light" | "dark" {
  try {
    localStorage.setItem("starling:theme", mode);
  } catch {}
  const resolved = resolveThemeMode(mode);
  document.documentElement.classList.remove("light", "dark");
  document.documentElement.classList.add(resolved);
  document.documentElement.dataset.theme = resolved;
  return resolved;
}

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() =>
    typeof window !== "undefined" ? window.matchMedia(query).matches : true,
  );
  useEffect(() => {
    const mq = window.matchMedia(query);
    setMatches(mq.matches);
    const handler = (e: MediaQueryListEvent) => setMatches(e.matches);
    mq.addEventListener("change", handler);
    return () => mq.removeEventListener("change", handler);
  }, [query]);
  return matches;
}

interface ResizeHandleProps {
  readonly label: string;
  readonly value: number;
  readonly min: number;
  readonly max: number;
  readonly side: "left" | "right";
  readonly dragging: boolean;
  readonly onPointerStart: (clientX: number) => void;
  readonly onAdjust: (deltaPx: number) => void;
  readonly onReset: () => void;
}

function ResizeHandle(props: ResizeHandleProps) {
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={props.label}
      aria-valuenow={props.value}
      aria-valuemin={props.min}
      aria-valuemax={props.max}
      tabIndex={0}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        props.onPointerStart(e.clientX);
      }}
      onDoubleClick={props.onReset}
      onKeyDown={(e) => {
        const step = 16;
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          props.onAdjust(props.side === "left" ? -step : step);
        } else if (e.key === "ArrowRight") {
          e.preventDefault();
          props.onAdjust(props.side === "left" ? step : -step);
        } else if (e.key === "Home") {
          e.preventDefault();
          props.onAdjust(props.min - props.value);
        } else if (e.key === "End") {
          e.preventDefault();
          props.onAdjust(props.max - props.value);
        } else if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          props.onReset();
        }
      }}
      className="group relative z-20 -mx-[2px] flex w-1.5 shrink-0 cursor-col-resize items-stretch justify-center select-none touch-none focus:outline-none"
    >
      <span
        aria-hidden="true"
        className={`h-full transition-colors ${
          props.dragging
            ? "w-[2px] bg-accent"
            : "w-px bg-border group-hover:w-[2px] group-hover:bg-accent/50 group-focus-visible:w-[2px] group-focus-visible:bg-accent"
        }`}
      />
    </div>
  );
}

export function App() {
  const isDesktopThreads = useMediaQuery("(min-width: 768px)");
  const isDesktopResources = useMediaQuery("(min-width: 1024px)");

  const [me, setMe] = useState<MeResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [threads, setThreads] = useState<ThreadListResponse>(EMPTY_THREADS);
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(null);
  const [threadCache, setThreadCache] = useState<Record<string, ThreadSnapshot>>({});
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [sending, setSending] = useState(false);

  const [resolvedTheme, setResolvedTheme] = useState<"light" | "dark">(() =>
    typeof document !== "undefined" && document.documentElement.classList.contains("dark")
      ? "dark"
      : "light",
  );

  // Command palette state
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteQuery, setPaletteQuery] = useState("");
  const [settleRequestSeq, setSettleRequestSeq] = useState(0);
  const [composerFocusSeq, setComposerFocusSeq] = useState(0);

  // Resizable sidebars state
  const [leftSidebarOpen, setLeftSidebarOpen] = useState<boolean>(() =>
    readStoredBool(LEFT_OPEN_STORAGE_KEY, true),
  );
  const [leftWidth, setLeftWidth] = useState<number>(() =>
    readStoredWidth(LEFT_STORAGE_KEY, LEFT_DEFAULT_WIDTH, LEFT_MIN_WIDTH, LEFT_MAX_WIDTH),
  );
  const [rightMaxWidth, setRightMaxWidth] = useState<number>(() => getRightMaxWidth());
  const [rightWidth, setRightWidth] = useState<number>(() =>
    readStoredWidth(RIGHT_STORAGE_KEY, RIGHT_DEFAULT_WIDTH, RIGHT_MIN_WIDTH, getRightMaxWidth()),
  );
  const [activeDrag, setActiveDrag] = useState<"left" | "right" | null>(null);
  const dragOriginRef = useRef<{ side: "left" | "right"; startX: number; startWidth: number } | null>(
    null,
  );

  const [resourcesOpen, setResourcesOpen] = useState<boolean>(() => {
    const desktop =
      typeof window !== "undefined" ? window.matchMedia("(min-width: 1024px)").matches : true;
    return desktop ? readStoredBool(RIGHT_OPEN_STORAGE_KEY, true) : false;
  });
  const [selectedResourceId, setSelectedResourceId] = useState<string | null>(null);
  const [mobileThreadsOpen, setMobileThreadsOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [repos, setRepos] = useState<GitHubRepoSummary[]>([]);
  const wsRef = useRef<WebSocket | null>(null);

  const activeThread = selectedThreadId ? (threadCache[selectedThreadId] ?? null) : null;
  const activeDraftKey = selectedThreadId ?? "__new__";
  const draft = drafts[activeDraftKey] ?? "";

  // Persist sidebar widths & open state
  useEffect(() => {
    try {
      localStorage.setItem(LEFT_STORAGE_KEY, String(leftWidth));
    } catch {}
  }, [leftWidth]);

  useEffect(() => {
    try {
      localStorage.setItem(LEFT_OPEN_STORAGE_KEY, String(leftSidebarOpen));
    } catch {}
  }, [leftSidebarOpen]);

  useEffect(() => {
    try {
      localStorage.setItem(RIGHT_STORAGE_KEY, String(rightWidth));
    } catch {}
  }, [rightWidth]);

  useEffect(() => {
    if (!isDesktopResources) return;
    try {
      localStorage.setItem(RIGHT_OPEN_STORAGE_KEY, String(resourcesOpen));
    } catch {}
  }, [resourcesOpen, isDesktopResources]);

  // Smoothly clamp right sidebar max width on window resize
  useEffect(() => {
    const handleResize = () => {
      const nextMax = getRightMaxWidth();
      setRightMaxWidth(nextMax);
      setRightWidth((prev) => clamp(prev, RIGHT_MIN_WIDTH, nextMax));
    };
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, []);

  // Pointer drag lifecycle for both split handles
  useEffect(() => {
    if (!activeDrag) return;
    const prevUserSelect = document.body.style.userSelect;
    const prevCursor = document.body.style.cursor;
    document.body.style.userSelect = "none";
    document.body.style.cursor = "col-resize";

    const onMove = (e: PointerEvent) => {
      const origin = dragOriginRef.current;
      if (!origin) return;
      const deltaX = e.clientX - origin.startX;
      if (origin.side === "left") {
        setLeftWidth(clamp(origin.startWidth + deltaX, LEFT_MIN_WIDTH, LEFT_MAX_WIDTH));
      } else {
        setRightWidth(clamp(origin.startWidth - deltaX, RIGHT_MIN_WIDTH, getRightMaxWidth()));
      }
    };

    const onEnd = () => {
      dragOriginRef.current = null;
      setActiveDrag(null);
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onEnd);
    window.addEventListener("pointercancel", onEnd);
    return () => {
      document.body.style.userSelect = prevUserSelect;
      document.body.style.cursor = prevCursor;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onEnd);
      window.removeEventListener("pointercancel", onEnd);
    };
  }, [activeDrag]);

  const startResize = (side: "left" | "right", clientX: number) => {
    dragOriginRef.current = {
      side,
      startX: clientX,
      startWidth: side === "left" ? leftWidth : rightWidth,
    };
    setActiveDrag(side);
  };

  const refreshThreads = useCallback(async () => {
    const list = await api.listThreads();
    setThreads(list);
    return list;
  }, []);

  const refreshRepos = useCallback(async () => {
    try {
      const r = await api.listGitHubRepos();
      setRepos(r.repos);
    } catch {}
  }, []);

  const loadThread = useCallback(async (threadId: string) => {
    const { thread } = await api.getThread(threadId);
    setThreadCache((prev) => ({ ...prev, [thread.id]: thread }));
    return thread;
  }, []);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const res = await api.getMe();
        if (!active) return;
        setMe(res);
        if (res.authenticated && res.profile) {
          setResolvedTheme(applyTheme(res.profile.preferences.theme));
          const list = await api.listThreads();
          if (!active) return;
          setThreads(list);
          const first =
            list.attention[0] ?? list.working[0] ?? list.snoozed[0] ?? list.settled[0] ?? null;
          if (first) {
            setSelectedThreadId(first.id);
            const { thread } = await api.getThread(first.id);
            if (active) setThreadCache((prev) => ({ ...prev, [thread.id]: thread }));
          }
          void api
            .listGitHubRepos()
            .then((r) => active && setRepos(r.repos))
            .catch(() => {});
        }
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  // Live WebSocket subscription for the selected thread.
  useEffect(() => {
    if (!me?.authenticated || !selectedThreadId) return;
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(
      `${proto}//${window.location.host}/api/threads/${encodeURIComponent(selectedThreadId)}/ws`,
    );
    wsRef.current = ws;
    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(String(event.data)) as {
          type: string;
          payload?: ThreadSnapshot;
        };
        if (msg.type === "snapshot_updated" && msg.payload) {
          const snap = msg.payload;
          setThreadCache((prev) => ({ ...prev, [snap.id]: snap }));
          void refreshThreads();
        }
      } catch {}
    };
    return () => {
      ws.close();
      if (wsRef.current === ws) wsRef.current = null;
    };
  }, [me?.authenticated, selectedThreadId, refreshThreads]);

  const handleThemeChange = useCallback((theme: ThemeMode) => {
    setResolvedTheme(applyTheme(theme));
    void api
      .updateSettings({ theme })
      .then((r) => setMe((prev) => (prev ? { ...prev, profile: r.profile } : prev)))
      .catch(() => {});
  }, []);

  const handleToggleTheme = useCallback(() => {
    const next: ThemeMode = resolvedTheme === "dark" ? "light" : "dark";
    handleThemeChange(next);
  }, [resolvedTheme, handleThemeChange]);

  const handleNewThread = useCallback(() => {
    setSelectedThreadId(null);
    setSelectedResourceId(null);
    if (!isDesktopResources) setResourcesOpen(false);
    setMobileThreadsOpen(false);
  }, [isDesktopResources]);

  const handleToggleThreadsSidebar = useCallback(() => {
    if (isDesktopThreads) {
      setLeftSidebarOpen((prev) => !prev);
    } else {
      setMobileThreadsOpen((prev) => !prev);
    }
  }, [isDesktopThreads]);

  const openCommandPalette = useCallback((initialQuery = "") => {
    setPaletteQuery(initialQuery);
    setPaletteOpen(true);
  }, []);

  // Global keyboard-shortcut-first workspace bindings
  useEffect(() => {
    if (!me?.authenticated) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (!mod || e.altKey) return;
      const key = e.key.toLowerCase();

      if (key === "k" && !e.shiftKey) {
        e.preventDefault();
        setPaletteOpen((prev) => {
          if (!prev) setPaletteQuery("");
          return !prev;
        });
      } else if (key === "p" && !e.shiftKey) {
        e.preventDefault();
        setPaletteQuery("is:thread ");
        setPaletteOpen(true);
      } else if (key === "b" && !e.shiftKey) {
        e.preventDefault();
        handleToggleThreadsSidebar();
      } else if (e.key === "." && !e.shiftKey) {
        e.preventDefault();
        setResourcesOpen((prev) => !prev);
      } else if (key === "n" && e.shiftKey) {
        e.preventDefault();
        handleNewThread();
      } else if (e.key === "," && !e.shiftKey) {
        e.preventDefault();
        setPaletteOpen(false);
        setSettingsOpen(true);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [me?.authenticated, selectedThreadId, handleToggleThreadsSidebar, handleNewThread]);

  const handleAddMentionPrefix = useCallback(
    (prefix: string) => {
      setDrafts((prev) => {
        const current = prev[activeDraftKey] ?? "";
        const spacer = current.length > 0 && !/\s$/.test(current) ? " " : "";
        return { ...prev, [activeDraftKey]: `${current}${spacer}${prefix}` };
      });
      if (!isDesktopResources) setResourcesOpen(false);
      setComposerFocusSeq((n) => n + 1);
    },
    [activeDraftKey, isDesktopResources],
  );

  const handleSelectThread = (threadId: string) => {
    setSelectedThreadId(threadId);
    setSelectedResourceId(null);
    setMobileThreadsOpen(false);
    void loadThread(threadId);
  };

  const handleSendMessage = async (
    mode: "send" | "queue" | "steer" = "send",
    overrideText?: string,
  ) => {
    const text = (overrideText ?? draft).trim();
    if (!text) return;
    setSending(true);
    try {
      const commandId = `cmd_${Date.now()}_${Math.random().toString(16).slice(2, 10)}`;
      if (!selectedThreadId) {
        const { thread } = await api.createThread({
          initialMessage: text,
          commandId,
        });
        setThreadCache((prev) => ({ ...prev, [thread.id]: thread }));
        setSelectedThreadId(thread.id);
        if (!overrideText) setDrafts((prev) => ({ ...prev, __new__: "" }));
        await refreshThreads();
      } else {
        const res = await api.sendMessage(selectedThreadId, {
          commandId,
          text,
          mode,
        });
        setThreadCache((prev) => ({ ...prev, [res.snapshot.id]: res.snapshot }));
        if (!overrideText) setDrafts((prev) => ({ ...prev, [selectedThreadId]: "" }));
        await refreshThreads();
      }
    } finally {
      setSending(false);
    }
  };

  const handleThreadUpdate = (snapshot: ThreadSnapshot) => {
    setThreadCache((prev) => ({ ...prev, [snapshot.id]: snapshot }));
    void refreshThreads();
  };

  const handleLocalLogin = async () => {
    setLoading(true);
    try {
      await api.loginLocal("developer", "Local Developer");
      const res = await api.getMe();
      setMe(res);
      if (res.profile) {
        setResolvedTheme(applyTheme(res.profile.preferences.theme));
      }
      const list = await api.listThreads();
      setThreads(list);
      const first =
        list.attention[0] ?? list.working[0] ?? list.snoozed[0] ?? list.settled[0] ?? null;
      if (first) {
        setSelectedThreadId(first.id);
        const { thread } = await api.getThread(first.id);
        setThreadCache((prev) => ({ ...prev, [thread.id]: thread }));
      }
      void refreshRepos();
    } finally {
      setLoading(false);
    }
  };

  if (loading) {
    return (
      <div className="flex h-full items-center justify-center bg-background">
        <Spinner />
      </div>
    );
  }

  if (!me?.authenticated || !me.profile) {
    return (
      <div className="flex h-full items-center justify-center bg-background p-4">
        <Card className="w-full max-w-sm border border-border">
          <Card.Header className="space-y-1">
            <div className="flex items-center gap-2">
              <Sparkles className="size-5 text-accent" />
              <Card.Title className="text-lg">Starling</Card.Title>
            </div>
            <Card.Description className="text-xs leading-relaxed">
              Cloud-native, thread-first agent IDE. Threads are where work happens. Resources are
              what work involves.
            </Card.Description>
          </Card.Header>
          <Card.Content className="space-y-2.5">
            {me?.githubOAuthConfigured && (
              <a
                href="/auth/github/start"
                className="flex w-full items-center justify-center gap-2 rounded-lg bg-foreground px-4 py-2 text-sm font-medium text-background transition-opacity hover:opacity-90"
              >
                <GitBranch className="size-4" />
                Continue with GitHub
              </a>
            )}
            {me?.allowLocalDevLogin && (
              <Button variant="primary" fullWidth onPress={() => void handleLocalLogin()}>
                Continue in Localhost Dev Mode
              </Button>
            )}
            {!me?.githubOAuthConfigured && !me?.allowLocalDevLogin && (
              <p className="text-xs text-muted">
                Configure <code>GITHUB_CLIENT_ID</code> and <code>GITHUB_CLIENT_SECRET</code> to
                sign in.
              </p>
            )}
          </Card.Content>
        </Card>
      </div>
    );
  }

  const profile = me.profile;
  const emulatorMode = Boolean(me.emulatorMode ?? me.allowLocalDevLogin);

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-background text-foreground">
      {/* Minimal Global Top Bar (h-11) */}
      <header
        aria-label="Workspace"
        className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border bg-surface px-3 select-none"
      >
        {/* Left: Starling brand mark (sidebar toggles live inside the center Thread header) */}
        <div className="flex min-w-0 items-center gap-1.5">
          <Sparkles className="size-4 shrink-0 text-foreground" />
          <span className="truncate text-[13px] font-semibold tracking-tight text-foreground">
            Starling
          </span>
        </div>

        {/* Center/Right: Command Palette trigger pill + Theme toggle + Settings */}
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            aria-label="Open command palette"
            onClick={() => openCommandPalette("")}
            className="inline-flex h-7 items-center gap-2 rounded-lg border border-border/80 bg-background/80 px-2.5 text-xs text-muted transition-colors hover:border-border-secondary hover:text-foreground"
          >
            <Search className="size-3.5 shrink-0" />
            <span className="hidden sm:inline">Search or run command…</span>
            <kbd className="rounded border border-border/80 bg-surface px-1 py-0.25 font-mono text-[10px] text-muted">
              ⌘K
            </kbd>
          </button>

          <Tooltip>
            <Button
              size="sm"
              variant="ghost"
              isIconOnly
              aria-label={
                resolvedTheme === "dark" ? "Switch to light mode" : "Switch to dark mode"
              }
              onPress={handleToggleTheme}
              className="size-7 rounded-md text-muted hover:text-foreground"
            >
              {resolvedTheme === "dark" ? (
                <Sun className="size-3.5" />
              ) : (
                <Moon className="size-3.5" />
              )}
            </Button>
            <Tooltip.Content>
              {resolvedTheme === "dark" ? "Light mode" : "Dark mode"}
            </Tooltip.Content>
          </Tooltip>

          <Tooltip>
            <Button
              size="sm"
              variant="ghost"
              isIconOnly
              aria-label="Settings and usage"
              onPress={() => setSettingsOpen(true)}
              className="size-7 rounded-md text-muted hover:text-foreground"
            >
              <Settings className="size-3.5" />
            </Button>
            <Tooltip.Content>Settings (⌘,)</Tooltip.Content>
          </Tooltip>
        </div>
      </header>

      {/* Main 3-Pane IDE Surface */}
      <div className="relative flex min-h-0 flex-1 w-full overflow-hidden">
        {/* Transparent drag overlay prevents Preview iframe from swallowing pointer events while resizing */}
        {activeDrag !== null && (
          <div
            aria-hidden="true"
            className="fixed inset-0 z-50 cursor-col-resize select-none"
          />
        )}

        {/* Pane 1: Threads (Desktop resizable column — mounted ONLY on >=768px) */}
        {isDesktopThreads && leftSidebarOpen && (
          <>
            <div
              style={{ width: `${leftWidth}px` }}
              className="flex h-full shrink-0 overflow-hidden"
            >
              <ThreadsPane
                threads={threads}
                selectedThreadId={selectedThreadId}
                onSelectThread={handleSelectThread}
                onCreateThread={handleNewThread}
                onClose={() => setLeftSidebarOpen(false)}
              />
            </div>
            <ResizeHandle
              label="Resize threads sidebar"
              side="left"
              value={leftWidth}
              min={LEFT_MIN_WIDTH}
              max={LEFT_MAX_WIDTH}
              dragging={activeDrag === "left"}
              onPointerStart={(clientX) => startResize("left", clientX)}
              onAdjust={(delta) =>
                setLeftWidth((prev) => clamp(prev + delta, LEFT_MIN_WIDTH, LEFT_MAX_WIDTH))
              }
              onReset={() => setLeftWidth(LEFT_DEFAULT_WIDTH)}
            />
          </>
        )}

        {/* Mobile Threads Drawer — mounted ONLY on <768px */}
        {!isDesktopThreads && (
          <Drawer isOpen={mobileThreadsOpen} onOpenChange={setMobileThreadsOpen}>
            <Drawer.Backdrop>
              <Drawer.Content placement="left" className="w-[85vw] max-w-80 p-0">
                <Drawer.Dialog className="h-full p-0">
                  <ThreadsPane
                    threads={threads}
                    selectedThreadId={selectedThreadId}
                    onSelectThread={handleSelectThread}
                    onCreateThread={handleNewThread}
                    onClose={() => setMobileThreadsOpen(false)}
                  />
                </Drawer.Dialog>
              </Drawer.Content>
            </Drawer.Backdrop>
          </Drawer>
        )}

        {/* Pane 2: Selected Thread (Primary Conversation Surface) */}
        <ThreadPane
          thread={activeThread}
          draft={draft}
          onDraftChange={(val) => setDrafts((prev) => ({ ...prev, [activeDraftKey]: val }))}
          availableRepos={repos}
          sending={sending}
          onSendMessage={(mode) => void handleSendMessage(mode)}
          onInterrupt={() => {
            if (!selectedThreadId) return;
            void api.interruptThread(selectedThreadId).then((r) => handleThreadUpdate(r.thread));
          }}
          onResolveApproval={(approvalId, decision) => {
            if (!selectedThreadId) return;
            void api
              .resolveApproval(selectedThreadId, approvalId, decision)
              .then((r) => handleThreadUpdate(r.thread));
          }}
          onSnooze={(rule: SnoozeRuleInput) => {
            if (!selectedThreadId) return;
            void api.snoozeThread(selectedThreadId, rule).then((r) => handleThreadUpdate(r.thread));
          }}
          onUnsnooze={() => {
            if (!selectedThreadId) return;
            void api.unsnoozeThread(selectedThreadId).then((r) => handleThreadUpdate(r.thread));
          }}
          onSettle={(acked) => {
            if (!selectedThreadId) return;
            void api.settleThread(selectedThreadId, acked).then((r) => handleThreadUpdate(r.thread));
          }}
          onReactivate={() => {
            if (!selectedThreadId) return;
            void api.reactivateThread(selectedThreadId).then((r) => handleThreadUpdate(r.thread));
          }}
          onOpenResource={(resourceId) => {
            if (resourceId) {
              setSelectedResourceId(resourceId);
              setResourcesOpen(true);
            } else {
              setResourcesOpen((prev) => !prev);
            }
          }}
          threadsPaneOpen={isDesktopThreads ? leftSidebarOpen : mobileThreadsOpen}
          onToggleThreadsPane={handleToggleThreadsSidebar}
          resourcesPaneOpen={resourcesOpen}
          settleRequestSeq={settleRequestSeq}
          composerFocusSeq={composerFocusSeq}
        />

        {/* Pane 3: Resources & Viewer (Open by default on >=1024px, Drawer on <1024px) */}
        {resourcesOpen && isDesktopResources && (
          <>
            <ResizeHandle
              label="Resize resources sidebar"
              side="right"
              value={rightWidth}
              min={RIGHT_MIN_WIDTH}
              max={rightMaxWidth}
              dragging={activeDrag === "right"}
              onPointerStart={(clientX) => startResize("right", clientX)}
              onAdjust={(delta) =>
                setRightWidth((prev) => clamp(prev + delta, RIGHT_MIN_WIDTH, rightMaxWidth))
              }
              onReset={() =>
                setRightWidth(clamp(RIGHT_DEFAULT_WIDTH, RIGHT_MIN_WIDTH, rightMaxWidth))
              }
            />
            <div
              style={{ width: `${clamp(rightWidth, RIGHT_MIN_WIDTH, rightMaxWidth)}px` }}
              className="flex h-full shrink-0 overflow-hidden"
            >
              <ResourcesPane
                thread={activeThread}
                selectedResourceId={selectedResourceId}
                onSelectResource={setSelectedResourceId}
                onClose={() => setResourcesOpen(false)}
                onToggleRole={(resourceId: string, role: ResourceRole) => {
                  if (!activeThread) return;
                  void api
                    .setResourceRole(activeThread.id, resourceId, role)
                    .then((r) => handleThreadUpdate(r.thread));
                }}
                onSendIntent={(text) => {
                  void handleSendMessage("send", text);
                }}
                onAddMentionPrefix={handleAddMentionPrefix}
                onRefreshThread={() => {
                  if (!activeThread) return;
                  void loadThread(activeThread.id);
                  void refreshThreads();
                }}
                emulatorMode={emulatorMode}
                isResizing={activeDrag !== null}
              />
            </div>
          </>
        )}

        {!isDesktopResources && (
          <Drawer isOpen={resourcesOpen} onOpenChange={setResourcesOpen}>
            <Drawer.Backdrop>
              <Drawer.Content placement="right" className="w-[95vw] max-w-lg p-0">
                <Drawer.Dialog className="h-full p-0">
                  <ResourcesPane
                    thread={activeThread}
                    selectedResourceId={selectedResourceId}
                    onSelectResource={setSelectedResourceId}
                    onClose={() => setResourcesOpen(false)}
                    onToggleRole={(resourceId: string, role: ResourceRole) => {
                      if (!activeThread) return;
                      void api
                        .setResourceRole(activeThread.id, resourceId, role)
                        .then((r) => handleThreadUpdate(r.thread));
                    }}
                    onSendIntent={(text) => {
                      setResourcesOpen(false);
                      void handleSendMessage("send", text);
                    }}
                    onAddMentionPrefix={handleAddMentionPrefix}
                    onRefreshThread={() => {
                      if (!activeThread) return;
                      void loadThread(activeThread.id);
                      void refreshThreads();
                    }}
                    emulatorMode={emulatorMode}
                    isResizing={false}
                  />
                </Drawer.Dialog>
              </Drawer.Content>
            </Drawer.Backdrop>
          </Drawer>
        )}
      </div>

      {/* Command Palette (⌘K / ⌘P) */}
      <CommandPalette
        isOpen={paletteOpen}
        onOpenChange={setPaletteOpen}
        query={paletteQuery}
        onQueryChange={setPaletteQuery}
        threads={threads}
        activeThread={activeThread}
        resolvedTheme={resolvedTheme}
        onSelectThread={handleSelectThread}
        onCreateThread={handleNewThread}
        onOpenResource={(resourceId) => {
          setSelectedResourceId(resourceId);
          setResourcesOpen(true);
        }}
        onToggleThreadsSidebar={handleToggleThreadsSidebar}
        onToggleResourcesPane={() => {
          setResourcesOpen((prev) => !prev);
        }}
        onToggleTheme={handleToggleTheme}
        onOpenSettings={() => setSettingsOpen(true)}
        onSnooze={(rule) => {
          if (!selectedThreadId) return;
          void api.snoozeThread(selectedThreadId, rule).then((r) => handleThreadUpdate(r.thread));
        }}
        onUnsnooze={() => {
          if (!selectedThreadId) return;
          void api.unsnoozeThread(selectedThreadId).then((r) => handleThreadUpdate(r.thread));
        }}
        onSettle={() => {
          if (!selectedThreadId) return;
          setSettleRequestSeq((n) => n + 1);
        }}
        onReactivate={() => {
          if (!selectedThreadId) return;
          void api.reactivateThread(selectedThreadId).then((r) => handleThreadUpdate(r.thread));
        }}
        onSendIntent={(text) => {
          void handleSendMessage("send", text);
        }}
      />

      {/* Settings & Usage Modal */}
      <SettingsModal
        isOpen={settingsOpen}
        onOpenChange={setSettingsOpen}
        profile={profile}
        openaiSiwc={me.openaiSiwc}
        githubOAuthConfigured={me.githubOAuthConfigured}
        emulatorMode={emulatorMode}
        onProfileUpdated={(updated) =>
          setMe((prev) => (prev ? { ...prev, profile: updated } : prev))
        }
        onGitHubConnected={() => void refreshRepos()}
        onThemeChange={handleThemeChange}
        onLogout={() => {
          void api.logout().then(() => {
            setSettingsOpen(false);
            setMe((prev) => (prev ? { ...prev, authenticated: false, profile: undefined } : prev));
          });
        }}
      />
    </div>
  );
}
