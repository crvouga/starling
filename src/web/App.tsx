import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AuthenticateWithRedirectCallback,
  ClerkProvider,
  Show,
  UserButton,
  useAuth,
  useClerk,
  useUser,
} from "@clerk/react";
import { Button, Drawer, Modal, Spinner } from "@heroui/react";
import { REQUIRED_GITHUB_OAUTH_SCOPES } from "../integrations/clerk/auth.ts";
import { Bird, CircleAlert, Gauge, GitBranch, Moon, Search, Settings, Sun } from "lucide-react";
import { formatUsd } from "../domain/cost.ts";
import type { SnoozeRuleInput, ThreadSection } from "../domain/lifecycle.ts";
import type { ResourceRole } from "../domain/resources.ts";
import { DEFAULT_USER_PREFERENCES } from "../domain/types.ts";
import type { ThemeMode, UserPreferences } from "../domain/types.ts";
import type { ThreadSummary } from "../domain/thread.ts";
import type { GitHubRepoSummary } from "../integrations/github/client.ts";
import {
  createThreadMutation,
  interruptRunMutation,
  reactivateThreadMutation,
  removeResourceMutation,
  resolveApprovalMutation,
  sendMessageMutation,
  setResourceRoleMutation,
  settleThreadMutation,
  snoozeThreadMutation,
  unsnoozeThreadMutation,
  updatePreferencesMutation,
} from "../sync/mutations.ts";
import {
  getProfile,
  getThreadSnapshot,
  getThreads,
  getUsageSummary,
  type ThreadsBySectionResult,
} from "../sync/queries.ts";
import { SyncProvider, useMutation, useQuery, useSyncClient } from "../sync/react.tsx";
import type { UserProfile } from "../worker/user-store.ts";
import { api, setAuthTokenProvider, type MeResponse } from "./api.ts";
import { CommandPalette } from "./components/CommandPalette.tsx";
import { MenuProvider, useMenu, type MenuEntry } from "./components/ContextMenu.tsx";
import { ResourcesPane } from "./components/ResourcesPane.tsx";
import { SettingsModal } from "./components/SettingsModal.tsx";
import { StatusBar, type FocusZone } from "./components/StatusBar.tsx";
import { ThreadPane } from "./components/ThreadPane.tsx";
import { ThreadsPane } from "./components/ThreadsPane.tsx";
import { UsageDrawer } from "./components/UsageDrawer.tsx";
import { buildThreadMenu } from "./components/thread-menu.tsx";
import {
  useActionHandlers,
  useActionShortcut,
  useKeyboard,
  type ActionHandlers,
} from "./keyboard/keyboard-context.ts";
import { KeyboardProvider } from "./keyboard/KeyboardProvider.tsx";
import { ShortcutKeycaps } from "./keyboard/Keycaps.tsx";
import { focusPaneItem } from "./keyboard/list-navigation.ts";
import { IconButton } from "./ui/icons.tsx";

const ENV_CLERK_PUBLISHABLE_KEY =
  (import.meta.env.VITE_CLERK_PUBLISHABLE_KEY as string | undefined)?.trim() || null;

const NO_PARAMS: Record<string, never> = {};

const EMPTY_THREADS: ThreadsBySectionResult = {
  attention: [],
  working: [],
  snoozed: [],
  settled: [],
  total: 0,
};

/** Placeholder profile for the inert, empty workspace rendered behind the sign-in dialog. */
const SIGNED_OUT_PROFILE: UserProfile = {
  userId: "signed-out",
  login: "",
  name: null,
  avatarUrl: null,
  githubConnected: false,
  githubLogin: null,
  preferences: DEFAULT_USER_PREFERENCES,
};

const EMPTY_PROFILE_PARAMS = {} as Record<string, never>;
const EMPTY_THREADS_PARAMS = {};

const LEFT_DEFAULT_WIDTH = 288;
const LEFT_MIN_WIDTH = 200;
const LEFT_MAX_WIDTH = 440;
const LEFT_STORAGE_KEY = "starling:left-sidebar-width";
const LEFT_OPEN_STORAGE_KEY = "starling:left-sidebar-open";

const RIGHT_DEFAULT_WIDTH = 296;
const RIGHT_MIN_WIDTH = 200;
const RIGHT_MAX_WIDTH = 440;
const RIGHT_STORAGE_KEY = "starling:right-sidebar-width";
const RIGHT_OPEN_STORAGE_KEY = "starling:right-sidebar-open";

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(Math.round(value), min), Math.max(min, max));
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

function newClientId(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(16).slice(2, 10)}`;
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

const SSO_CALLBACK_PATH = "/sso-callback";

/**
 * GitHub is the only supported sign-in method: the button starts Clerk's GitHub OAuth
 * flow directly (no email/password or other providers) and is styled with Starling's
 * theme tokens so it follows light/dark mode.
 */
function GitHubSignInButton() {
  const clerk = useClerk();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const start = async () => {
    const signIn = clerk.client?.signIn;
    if (!signIn) {
      setError("Sign-in is still loading. Try again in a moment.");
      return;
    }
    setPending(true);
    setError(null);
    try {
      await signIn.authenticateWithRedirect({
        strategy: "oauth_github",
        redirectUrl: SSO_CALLBACK_PATH,
        redirectUrlComplete: "/",
      });
    } catch (err) {
      setPending(false);
      setError(err instanceof Error ? err.message : "Could not start GitHub sign-in.");
    }
  };

  return (
    <div className="flex w-full flex-col gap-2">
      <Button
        size="lg"
        variant="primary"
        fullWidth
        isDisabled={pending}
        onPress={() => void start()}
        className="btn-solid"
      >
        <GitBranch />
        <span>{pending ? "Redirecting to GitHub…" : "Continue with GitHub"}</span>
      </Button>
      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Mandatory blocking sign-in dialog. It is rendered over the real Starling workspace
 * (empty and inert, with no user) so signed-out visitors see the actual UI underneath.
 * Users must log in with GitHub (or Localhost Dev Mode when explicitly enabled on
 * localhost without Clerk keys) to use the app.
 */
function LoginRequiredModal(props: {
  readonly mode: "clerk" | "local_dev" | "unconfigured";
  readonly allowLocalDevLogin: boolean;
  readonly onLocalLogin?: () => void;
  readonly signingIn?: boolean;
}) {
  return (
    <div className="relative h-full w-full overflow-hidden bg-background text-foreground">
      {/* Real, empty, non-interactive workspace behind the mandatory sign-in dialog */}
      <div aria-hidden="true" inert className="h-full w-full select-none">
        <SyncProvider userId={null}>
          <StarlingWorkspace
            initialProfile={null}
            authMode={props.mode}
            emulatorMode={false}
            onSignOut={async () => {}}
          />
        </SyncProvider>
      </div>

      <Modal isOpen>
        <Modal.Backdrop variant="blur" isDismissable={false} isKeyboardDismissDisabled>
          <Modal.Container placement="center">
            <Modal.Dialog
              aria-label="Sign in required"
              className="w-full max-w-md border border-border bg-surface shadow-xl"
            >
              <Modal.Header className="space-y-2">
                <div className="flex items-center gap-2.5">
                  <Bird className="size-6 text-foreground" />
                  <Modal.Heading className="text-xl font-semibold md:text-lg">
                    Sign in to continue
                  </Modal.Heading>
                </div>
                <p className="text-base leading-relaxed text-muted md:text-sm">
                  GitHub is the only way to sign in to Starling. Signing in authorizes your GitHub
                  repositories and unlocks built-in Cloudflare Workers AI and cloud sandboxes.
                </p>
              </Modal.Header>
              <Modal.Body className="flex flex-col items-center gap-3 pb-5">
                {props.mode === "clerk" ? (
                  <GitHubSignInButton />
                ) : props.allowLocalDevLogin && props.onLocalLogin ? (
                  <Button
                    size="lg"
                    variant="primary"
                    fullWidth
                    isDisabled={props.signingIn}
                    onPress={props.onLocalLogin}
                    className="btn-solid"
                  >
                    <GitBranch />
                    <span>
                      {props.signingIn ? "Signing in…" : "Continue in Localhost Dev Mode"}
                    </span>
                  </Button>
                ) : (
                  <div className="w-full rounded-xl border border-border bg-surface-secondary p-3 text-sm text-muted">
                    Configure <code>CLERK_PUBLISHABLE_KEY</code> and <code>CLERK_SECRET_KEY</code>{" "}
                    (with GitHub OAuth enabled in Clerk) to sign in.
                  </div>
                )}
              </Modal.Body>
            </Modal.Dialog>
          </Modal.Container>
        </Modal.Backdrop>
      </Modal>
    </div>
  );
}

export function App() {
  const [bootstrap, setBootstrap] = useState<MeResponse | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    api
      .getMe()
      .then((res) => {
        if (!active) return;
        setBootstrap(res);
        if (res.authenticated && res.profile) {
          applyTheme(res.profile.preferences.theme);
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const clerkPublishableKey = ENV_CLERK_PUBLISHABLE_KEY ?? bootstrap?.clerkPublishableKey ?? null;

  if (loading && !clerkPublishableKey) {
    return (
      <div className="flex h-full items-center justify-center bg-background">
        <Spinner />
      </div>
    );
  }

  // Primary production path: Clerk + GitHub OAuth
  if (clerkPublishableKey) {
    return (
      <ClerkProvider publishableKey={clerkPublishableKey} afterSignOutUrl="/">
        <ClerkAuthenticatedShell
          workersAiModel={bootstrap?.workersAiModel}
          emulatorMode={Boolean(bootstrap?.emulatorMode)}
        />
      </ClerkProvider>
    );
  }

  // Localhost Dev/Emulator fallback (only when ALLOW_LOCAL_DEV_LOGIN=true and Clerk keys are unset)
  return <LocalDevAuthShell initialMe={bootstrap} onMeChange={setBootstrap} />;
}

function ClerkAuthenticatedShell(props: {
  readonly workersAiModel?: string;
  readonly emulatorMode: boolean;
}) {
  const { isLoaded, isSignedIn, userId, getToken } = useAuth();
  const clerk = useClerk();
  const { user } = useUser();
  const [me, setMe] = useState<MeResponse | null>(null);
  const [loadingProfile, setLoadingProfile] = useState(false);
  const [meError, setMeError] = useState<string | null>(null);
  const [retrySeq, setRetrySeq] = useState(0);

  const getTokenStable = useCallback(() => getToken(), [getToken]);

  // Clerk's GitHub connection cannot be configured with extra scopes, so they are requested
  // here: re-authorizing the linked GitHub account (or linking it) with the full scope list.
  const reauthorizeGitHub = useCallback(async () => {
    if (!user) return;
    const additionalScopes = [...REQUIRED_GITHUB_OAUTH_SCOPES];
    const redirectUrl = window.location.href;
    const account = user.externalAccounts.find((a) => a.provider === "github");
    const result = account
      ? await account.reauthorize({ additionalScopes, redirectUrl })
      : await user.createExternalAccount({ strategy: "oauth_github", additionalScopes, redirectUrl });
    const target = result.verification?.externalVerificationRedirectURL;
    if (target) window.location.href = target.href;
  }, [user]);

  useEffect(() => {
    if (!isLoaded) return;
    if (!isSignedIn || !userId) {
      setAuthTokenProvider(null);
      setMe(null);
      return;
    }
    setAuthTokenProvider(getTokenStable);
    let active = true;
    setLoadingProfile(true);
    setMeError(null);
    api
      .getMe()
      .then((res) => {
        if (!active) return;
        setMe(res);
        if (!res.authenticated || !res.profile) {
          setMeError(
            res.authError
              ? `The server rejected your session: ${res.authError}`
              : "The server did not accept your session.",
          );
          return;
        }
        applyTheme(res.profile.preferences.theme);
      })
      .catch((err: unknown) => {
        if (!active) return;
        setMeError(err instanceof Error ? err.message : "Could not reach the server.");
      })
      .finally(() => {
        if (active) setLoadingProfile(false);
      });
    return () => {
      active = false;
    };
  }, [isLoaded, isSignedIn, userId, getTokenStable, retrySeq]);

  if (!isLoaded) {
    return (
      <div className="flex h-full items-center justify-center bg-background">
        <Spinner />
      </div>
    );
  }

  if (window.location.pathname === SSO_CALLBACK_PATH) {
    return (
      <div className="flex h-full items-center justify-center bg-background">
        <Spinner />
        <AuthenticateWithRedirectCallback
          signInFallbackRedirectUrl="/"
          signUpFallbackRedirectUrl="/"
        />
      </div>
    );
  }

  return (
    <>
      <Show when="signed-out">
        <LoginRequiredModal mode="clerk" allowLocalDevLogin={false} />
      </Show>
      <Show when="signed-in">
        {meError && !loadingProfile ? (
          <div className="flex h-full flex-col items-center justify-center gap-4 bg-background p-6 text-center">
            <p className="text-lg text-foreground">Starling could not load your workspace.</p>
            <p className="max-w-md text-base text-muted">{meError}</p>
            <div className="flex gap-2">
              <Button size="lg" variant="primary" className="btn-solid" onPress={() => setRetrySeq((n) => n + 1)}>
                Retry
              </Button>
              <Button
                size="lg"
                variant="secondary"
                onPress={() => {
                  setAuthTokenProvider(null);
                  void clerk.signOut();
                }}
              >
                Sign out
              </Button>
            </div>
          </div>
        ) : loadingProfile || !me?.authenticated || !me.profile || !userId ? (
          <div className="flex h-full items-center justify-center bg-background">
            <Spinner />
          </div>
        ) : (
          <SyncProvider
            userId={userId}
            workersAiModel={me.workersAiModel ?? props.workersAiModel}
            getAuthToken={getTokenStable}
          >
            <StarlingWorkspace
              initialProfile={me.profile}
              authMode="clerk"
              workersAiModel={me.workersAiModel ?? props.workersAiModel}
              missingGitHubScopes={me.missingGitHubScopes}
              githubAuthError={me.githubAuthError}
              emulatorMode={props.emulatorMode}
              renderAccountControl={() => <UserButton />}
              onReauthorizeGitHub={reauthorizeGitHub}
              onSignOut={async () => {
                setAuthTokenProvider(null);
                await clerk.signOut();
              }}
            />
          </SyncProvider>
        )}
      </Show>
    </>
  );
}

function LocalDevAuthShell(props: {
  readonly initialMe: MeResponse | null;
  readonly onMeChange: (next: MeResponse | null) => void;
}) {
  const [signingIn, setSigningIn] = useState(false);

  const handleLocalLogin = async () => {
    setSigningIn(true);
    try {
      await api.loginLocal("developer", "Local Developer");
      const res = await api.getMe();
      props.onMeChange(res);
      if (res.profile) {
        applyTheme(res.profile.preferences.theme);
      }
    } finally {
      setSigningIn(false);
    }
  };

  if (!props.initialMe?.authenticated || !props.initialMe.profile) {
    return (
      <LoginRequiredModal
        mode={props.initialMe?.allowLocalDevLogin ? "local_dev" : "unconfigured"}
        allowLocalDevLogin={Boolean(props.initialMe?.allowLocalDevLogin)}
        onLocalLogin={() => void handleLocalLogin()}
        signingIn={signingIn}
      />
    );
  }

  return (
    <SyncProvider
      userId={props.initialMe.profile.userId}
      workersAiModel={props.initialMe.workersAiModel}
    >
      <StarlingWorkspace
        initialProfile={props.initialMe.profile}
        authMode="local_dev"
        workersAiModel={props.initialMe.workersAiModel}
        missingGitHubScopes={props.initialMe.missingGitHubScopes}
        githubAuthError={props.initialMe.githubAuthError}
        emulatorMode={Boolean(props.initialMe.emulatorMode ?? props.initialMe.allowLocalDevLogin)}
        onSignOut={async () => {
          await api.logout();
          props.onMeChange(
            props.initialMe
              ? { ...props.initialMe, authenticated: false, profile: undefined }
              : null,
          );
        }}
      />
    </SyncProvider>
  );
}

type WorkspaceProps = {
  /** `null` renders the empty signed-out workspace (no sync, no network) behind the sign-in dialog. */
  readonly initialProfile: UserProfile | null;
  readonly authMode: "clerk" | "local_dev" | "unconfigured";
  readonly workersAiModel?: string;
  readonly missingGitHubScopes?: readonly string[];
  readonly githubAuthError?: string | null;
  readonly emulatorMode: boolean;
  readonly renderAccountControl?: () => React.ReactNode;
  /** Re-requests the required GitHub scopes in place; without it the banner signs the user out. */
  readonly onReauthorizeGitHub?: () => Promise<void>;
  readonly onSignOut: () => Promise<void>;
};

/** Keyboard-first IDE shell: global shortcuts, hold-to-reveal hints, and context menus wrap the workspace. */
function StarlingWorkspace(props: WorkspaceProps) {
  return (
    <KeyboardProvider>
      <MenuProvider>
        <WorkspaceShell {...props} />
      </MenuProvider>
    </KeyboardProvider>
  );
}

function afterPaint(fn: () => void): void {
  requestAnimationFrame(() => requestAnimationFrame(fn));
}

/** Focuses a pane's best row right away when the pane is already mounted, otherwise once it has rendered. */
function focusPane(label: "Threads" | "Resources"): void {
  const find = () => document.querySelector<HTMLElement>(`aside[aria-label="${label}"]`);
  if (!focusPaneItem(find())) afterPaint(() => focusPaneItem(find()));
}

function WorkspaceShell(props: WorkspaceProps) {
  const syncClient = useSyncClient();
  const keyboard = useKeyboard();
  const settingsShortcut = useActionShortcut("app.settings");
  const menu = useMenu();
  const isDesktopSidebars = useMediaQuery("(min-width: 768px)");

  // ---- Pure Local-First Reactive SQLite Queries (Zero REST Domain Fetching!) ----
  const signedOut = props.initialProfile === null;
  const fallbackProfile = props.initialProfile ?? SIGNED_OUT_PROFILE;
  const profile = useQuery(getProfile, EMPTY_PROFILE_PARAMS, fallbackProfile) ?? fallbackProfile;
  const threads = useQuery(getThreads, EMPTY_THREADS_PARAMS, EMPTY_THREADS);

  // ---- Pure Presentation UI State ----
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(null);
  const userClearedSelectionRef = useRef(false);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [resolvedTheme, setResolvedTheme] = useState<"light" | "dark">(() =>
    resolveThemeMode(fallbackProfile.preferences.theme),
  );
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteQuery, setPaletteQuery] = useState("");
  const [settleRequestSeq, setSettleRequestSeq] = useState(0);
  const [composerFocusSeq, setComposerFocusSeq] = useState(0);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [usageOpen, setUsageOpen] = useState(false);
  const [repos, setRepos] = useState<GitHubRepoSummary[]>([]);
  const [repoAuthError, setRepoAuthError] = useState<string | null>(props.githubAuthError ?? null);
  const [focusZone, setFocusZone] = useState<FocusZone>(null);
  const [pendingSettleId, setPendingSettleId] = useState<string | null>(null);
  const [revealSeq, setRevealSeq] = useState(0);
  const zenRestoreRef = useRef<{ left: boolean; right: boolean } | null>(null);

  // Symmetric resizable left (Threads) & right (Resources) sidebars — both open by default on desktop, closed by default on mobile
  const [leftSidebarOpen, setLeftSidebarOpen] = useState<boolean>(() =>
    readStoredBool(LEFT_OPEN_STORAGE_KEY, true),
  );
  const [leftWidth, setLeftWidth] = useState<number>(() =>
    readStoredWidth(LEFT_STORAGE_KEY, LEFT_DEFAULT_WIDTH, LEFT_MIN_WIDTH, LEFT_MAX_WIDTH),
  );
  const [rightSidebarOpen, setRightSidebarOpen] = useState<boolean>(() =>
    readStoredBool(RIGHT_OPEN_STORAGE_KEY, true),
  );
  const [rightWidth, setRightWidth] = useState<number>(() =>
    readStoredWidth(RIGHT_STORAGE_KEY, RIGHT_DEFAULT_WIDTH, RIGHT_MIN_WIDTH, RIGHT_MAX_WIDTH),
  );
  const [mobileThreadsOpen, setMobileThreadsOpen] = useState(false);
  const [mobileResourcesOpen, setMobileResourcesOpen] = useState(false);
  const [activeDrag, setActiveDrag] = useState<"left" | "right" | null>(null);
  const dragOriginRef = useRef<{
    side: "left" | "right";
    startX: number;
    startWidth: number;
  } | null>(null);

  // Active thread & usage summary read straight from local SQLite WASM (<1ms, zero network request!)
  const activeThread = useQuery(getThreadSnapshot, { threadId: selectedThreadId }, null);
  const usageSummary = useQuery(getUsageSummary, NO_PARAMS, null);

  // ---- Optimistic Local-First SQLite Mutations ----
  const createThreadMut = useMutation(createThreadMutation);
  const sendMessageMut = useMutation(sendMessageMutation);
  const interruptMut = useMutation(interruptRunMutation);
  const resolveApprovalMut = useMutation(resolveApprovalMutation);
  const snoozeMut = useMutation(snoozeThreadMutation);
  const unsnoozeMut = useMutation(unsnoozeThreadMutation);
  const settleMut = useMutation(settleThreadMutation);
  const reactivateMut = useMutation(reactivateThreadMutation);
  const setRoleMut = useMutation(setResourceRoleMutation);
  const removeResourceMut = useMutation(removeResourceMutation);
  const updatePrefsMut = useMutation(updatePreferencesMutation);

  const handleUpdatePreferences = useCallback(
    async (patch: Partial<UserPreferences>) => {
      await updatePrefsMut.mutate({
        ...patch,
        issueAutomationRepos: patch.issueAutomationRepos
          ? [...patch.issueAutomationRepos]
          : undefined,
        issueAutomationTrustedActors: patch.issueAutomationTrustedActors
          ? [...patch.issueAutomationTrustedActors]
          : undefined,
      });
    },
    [updatePrefsMut],
  );

  const sending = createThreadMut.pending || sendMessageMut.pending || resolveApprovalMut.pending;
  const activeDraftKey = selectedThreadId ?? "__new__";
  const draft = drafts[activeDraftKey] ?? "";

  // Auto-select first replicated thread on initial load unless user explicitly clicked New Thread
  useEffect(() => {
    if (selectedThreadId || userClearedSelectionRef.current) return;
    const first =
      threads.attention[0] ??
      threads.working[0] ??
      threads.snoozed[0] ??
      threads.settled[0] ??
      null;
    if (first) setSelectedThreadId(first.id);
  }, [selectedThreadId, threads]);

  // Apply replicated theme preference automatically across tabs/devices
  useEffect(() => {
    setResolvedTheme(applyTheme(profile.preferences.theme));
  }, [profile.preferences.theme]);

  const refreshRepos = useCallback(async () => {
    if (signedOut) return;
    try {
      const r = await api.listGitHubRepos();
      setRepos(r.repos);
      if (r.authError !== undefined) {
        setRepoAuthError(r.authError);
      }
    } catch {}
  }, [signedOut]);

  useEffect(() => {
    void refreshRepos();
  }, [refreshRepos, profile.githubConnected]);

  // Persist sidebar preferences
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
    try {
      localStorage.setItem(RIGHT_OPEN_STORAGE_KEY, String(rightSidebarOpen));
    } catch {}
  }, [rightSidebarOpen]);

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
        setRightWidth(clamp(origin.startWidth - deltaX, RIGHT_MIN_WIDTH, RIGHT_MAX_WIDTH));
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

  const handleThemeChange = useCallback(
    (theme: ThemeMode) => {
      setResolvedTheme(applyTheme(theme));
      void updatePrefsMut.mutate({ theme }).catch(() => {});
    },
    [updatePrefsMut],
  );

  const handleToggleTheme = useCallback(() => {
    handleThemeChange(resolvedTheme === "dark" ? "light" : "dark");
  }, [resolvedTheme, handleThemeChange]);

  const focusComposer = useCallback(() => {
    setMobileResourcesOpen(false);
    setMobileThreadsOpen(false);
    setComposerFocusSeq((n) => n + 1);
  }, []);

  const handleNewThread = useCallback(() => {
    userClearedSelectionRef.current = true;
    setSelectedThreadId(null);
    setMobileResourcesOpen(false);
    setMobileThreadsOpen(false);
    setComposerFocusSeq((n) => n + 1);
  }, []);

  const handleToggleThreadsSidebar = useCallback(() => {
    if (isDesktopSidebars) {
      setLeftSidebarOpen((prev) => !prev);
    } else {
      setMobileResourcesOpen(false);
      setMobileThreadsOpen((prev) => !prev);
    }
  }, [isDesktopSidebars]);

  const handleToggleResourcesSidebar = useCallback(() => {
    if (isDesktopSidebars) {
      setRightSidebarOpen((prev) => !prev);
    } else {
      setMobileThreadsOpen(false);
      setMobileResourcesOpen((prev) => !prev);
    }
  }, [isDesktopSidebars]);

  const openCommandPalette = useCallback((initialQuery = "") => {
    setPaletteQuery(initialQuery);
    setPaletteOpen(true);
  }, []);

  // ---- Keyboard-first navigation helpers ----
  const orderedThreads = useMemo<readonly ThreadSummary[]>(
    () => [...threads.attention, ...threads.working, ...threads.snoozed, ...threads.settled],
    [threads],
  );

  const handleSelectThread = useCallback((threadId: string) => {
    userClearedSelectionRef.current = false;
    setSelectedThreadId(threadId);
    setMobileThreadsOpen(false);
  }, []);

  /** Selection driven by keyboard/palette: also reveals the row in the Threads list. */
  const navigateToThread = useCallback(
    (threadId: string) => {
      handleSelectThread(threadId);
      setRevealSeq((n) => n + 1);
    },
    [handleSelectThread],
  );

  const openThreadAndCompose = useCallback(
    (threadId: string) => {
      handleSelectThread(threadId);
      focusComposer();
    },
    [handleSelectThread, focusComposer],
  );

  const selectAdjacentThread = useCallback(
    (delta: 1 | -1) => {
      if (orderedThreads.length === 0) return;
      const index = orderedThreads.findIndex((t) => t.id === selectedThreadId);
      const next =
        index < 0
          ? delta > 0
            ? 0
            : orderedThreads.length - 1
          : Math.min(Math.max(index + delta, 0), orderedThreads.length - 1);
      const target = orderedThreads[next];
      if (target) navigateToThread(target.id);
    },
    [orderedThreads, selectedThreadId, navigateToThread],
  );

  const selectNextAttentionThread = useCallback(() => {
    const list = threads.attention;
    if (list.length === 0) return;
    const index = list.findIndex((t) => t.id === selectedThreadId);
    const target = list[(index + 1) % list.length];
    if (target) navigateToThread(target.id);
  }, [threads.attention, selectedThreadId, navigateToThread]);

  const focusThreadsPane = useCallback(() => {
    if (isDesktopSidebars) setLeftSidebarOpen(true);
    else {
      setMobileResourcesOpen(false);
      setMobileThreadsOpen(true);
    }
    focusPane("Threads");
  }, [isDesktopSidebars]);

  const focusResourcesPane = useCallback(() => {
    if (isDesktopSidebars) setRightSidebarOpen(true);
    else {
      setMobileThreadsOpen(false);
      setMobileResourcesOpen(true);
    }
    focusPane("Resources");
  }, [isDesktopSidebars]);

  const openAddResourceMenu = useCallback(() => {
    if (isDesktopSidebars) setRightSidebarOpen(true);
    else {
      setMobileThreadsOpen(false);
      setMobileResourcesOpen(true);
    }
    afterPaint(() =>
      document.querySelector<HTMLElement>('[data-shortcut="resources.add"]')?.click(),
    );
  }, [isDesktopSidebars]);

  const toggleZenMode = useCallback(() => {
    if (!isDesktopSidebars) return;
    if (leftSidebarOpen || rightSidebarOpen) {
      zenRestoreRef.current = { left: leftSidebarOpen, right: rightSidebarOpen };
      setLeftSidebarOpen(false);
      setRightSidebarOpen(false);
    } else {
      const restore = zenRestoreRef.current ?? { left: true, right: true };
      setLeftSidebarOpen(restore.left);
      setRightSidebarOpen(restore.right);
      zenRestoreRef.current = null;
    }
  }, [isDesktopSidebars, leftSidebarOpen, rightSidebarOpen]);

  const snoozeThread = useCallback(
    (threadId: string, rule: SnoozeRuleInput) => {
      void snoozeMut.mutate({
        threadId,
        rule:
          rule.kind === "until_time"
            ? { kind: "until_time", wakeAtMs: rule.wakeAtMs, reason: rule.reason }
            : {
                kind: "until_event",
                eventTypes: [...rule.eventTypes],
                resourceId: rule.resourceId,
                reason: rule.reason,
              },
      });
    },
    [snoozeMut],
  );

  // Settling opens the obligations dialog in the Thread pane, so make sure the target thread is the open one.
  const requestSettleFor = useCallback(
    (threadId: string) => {
      if (threadId === selectedThreadId) {
        setSettleRequestSeq((n) => n + 1);
        return;
      }
      setPendingSettleId(threadId);
      handleSelectThread(threadId);
    },
    [selectedThreadId, handleSelectThread],
  );

  useEffect(() => {
    if (pendingSettleId && activeThread?.id === pendingSettleId) {
      setPendingSettleId(null);
      setSettleRequestSeq((n) => n + 1);
    }
  }, [pendingSettleId, activeThread?.id]);

  const getThreadMenu = useCallback(
    (thread: ThreadSummary): MenuEntry[] =>
      buildThreadMenu({
        title: thread.title,
        section: thread.section,
        onOpen: () => openThreadAndCompose(thread.id),
        onSettle: () => requestSettleFor(thread.id),
        onReopen: () => void reactivateMut.mutate({ threadId: thread.id }),
        onSnooze: (rule) => snoozeThread(thread.id, rule),
        onWake: () => void unsnoozeMut.mutate({ threadId: thread.id }),
      }),
    [openThreadAndCompose, requestSettleFor, reactivateMut, snoozeThread, unsnoozeMut],
  );

  const viewMenuEntries = useCallback(
    (): MenuEntry[] => [
      {
        id: "toggle-threads",
        label: "Toggle Threads sidebar",
        shortcut: "mod+b",
        onSelect: handleToggleThreadsSidebar,
      },
      {
        id: "toggle-resources",
        label: "Toggle Resources pane",
        shortcut: "mod+.",
        onSelect: handleToggleResourcesSidebar,
      },
      { id: "zen", label: "Toggle Zen mode", shortcut: "mod+\\", onSelect: toggleZenMode },
      { id: "sep-view", type: "separator" },
      { id: "theme", label: "Toggle Light/Dark theme", shortcut: "mod+shift+l", onSelect: handleToggleTheme },
      { id: "shortcuts", label: "Keyboard shortcuts", shortcut: "?", onSelect: () => keyboard.setSheetOpen(true) },
      { id: "usage", label: "Usage & limits", shortcut: "mod+shift+u", onSelect: () => setUsageOpen(true) },
      { id: "settings", label: "Open Settings", shortcut: "mod+,", onSelect: () => setSettingsOpen(true) },
    ],
    [handleToggleThreadsSidebar, handleToggleResourcesSidebar, toggleZenMode, handleToggleTheme, keyboard],
  );

  const activeSection: ThreadSection | null = activeThread
    ? ((activeThread.lifecycle.section as string) === "ready"
        ? "attention"
        : activeThread.lifecycle.section)
    : null;

  const threadContextMenu = useMemo<MenuEntry[]>(() => {
    if (!activeThread || !activeSection) return viewMenuEntries();
    return [
      ...buildThreadMenu({
        title: activeThread.title,
        section: activeSection,
        onSettle: () => setSettleRequestSeq((n) => n + 1),
        onReopen: () => void reactivateMut.mutate({ threadId: activeThread.id }),
        onSnooze: (rule) => snoozeThread(activeThread.id, rule),
        onWake: () => void unsnoozeMut.mutate({ threadId: activeThread.id }),
        onNewThread: handleNewThread,
      }),
      { id: "sep-view", type: "separator" },
      ...viewMenuEntries(),
    ];
  }, [activeThread, activeSection, viewMenuEntries, reactivateMut, snoozeThread, unsnoozeMut, handleNewThread]);

  const hasActiveRun = Boolean(
    activeThread?.runs.some(
      (r) => r.status === "running" || r.status === "queued" || r.status === "waiting_approval",
    ),
  );
  const pendingApproval = activeThread?.approvals.find((a) => a.status === "pending") ?? null;
  const canSettle = activeSection !== null && activeSection !== "settled";

  const actionHandlers: ActionHandlers = {
    "palette.open": {
      run: () =>
        setPaletteOpen((prev) => {
          if (!prev) setPaletteQuery("");
          return !prev;
        }),
    },
    "threads.switcher": { run: () => openCommandPalette("is:thread ") },
    "pane.focusThreads": { run: focusThreadsPane },
    "pane.focusThread": { run: focusComposer },
    "pane.focusResources": { run: focusResourcesPane },
    "thread.prev": { run: () => selectAdjacentThread(-1) },
    "thread.next": { run: () => selectAdjacentThread(1) },
    "thread.nextAttention": {
      run: selectNextAttentionThread,
      enabled: threads.attention.length > 0,
    },
    "thread.new": { run: handleNewThread },
    "thread.settle": {
      run: () => {
        if (selectedThreadId) requestSettleFor(selectedThreadId);
      },
      enabled: Boolean(selectedThreadId) && canSettle,
    },
    "thread.reopen": {
      run: () => {
        if (selectedThreadId) void reactivateMut.mutate({ threadId: selectedThreadId });
      },
      enabled: Boolean(selectedThreadId) && activeSection === "settled",
    },
    "thread.snooze": {
      run: () =>
        document.querySelector<HTMLElement>('[data-shortcut="thread.snooze"]')?.click(),
      enabled: Boolean(selectedThreadId) && canSettle && activeSection !== "snoozed",
    },
    "thread.wake": {
      run: () => {
        if (selectedThreadId) void unsnoozeMut.mutate({ threadId: selectedThreadId });
      },
      enabled: Boolean(selectedThreadId) && activeSection === "snoozed",
    },
    "run.stop": {
      run: () => {
        if (selectedThreadId) void interruptMut.mutate({ threadId: selectedThreadId });
      },
      enabled: hasActiveRun,
    },
    "approval.approve": {
      run: () => {
        if (selectedThreadId && pendingApproval) {
          void resolveApprovalMut.mutate({
            threadId: selectedThreadId,
            approvalId: pendingApproval.id,
            decision: "approved",
          });
        }
      },
      enabled: Boolean(pendingApproval),
    },
    "approval.deny": {
      run: () => {
        if (selectedThreadId && pendingApproval) {
          void resolveApprovalMut.mutate({
            threadId: selectedThreadId,
            approvalId: pendingApproval.id,
            decision: "denied",
          });
        }
      },
      enabled: Boolean(pendingApproval),
    },
    "resources.add": { run: openAddResourceMenu },
    "view.toggleThreads": { run: handleToggleThreadsSidebar },
    "view.toggleResources": { run: handleToggleResourcesSidebar },
    "view.zen": { run: toggleZenMode, enabled: isDesktopSidebars },
    "view.theme": { run: handleToggleTheme },
    "view.hints": { run: () => keyboard.setHintsPinned(!keyboard.hintsPinned) },
    "app.usage": {
      run: () => {
        setPaletteOpen(false);
        setSettingsOpen(false);
        setUsageOpen(true);
      },
    },
    "app.settings": {
      run: () => {
        setPaletteOpen(false);
        setUsageOpen(false);
        setSettingsOpen(true);
      },
    },
    "app.shortcuts": { run: () => keyboard.setSheetOpen(!keyboard.sheetOpen) },
  };
  // The signed-out shell is an inert backdrop for the sign-in dialog: no workspace shortcuts.
  useActionHandlers(signedOut ? {} : actionHandlers);

  // Track which pane owns keyboard focus so the status bar can show contextual shortcuts.
  useEffect(() => {
    const compute = () => {
      const el = document.activeElement as HTMLElement | null;
      if (!el || el === document.body) {
        setFocusZone(null);
        return;
      }
      if (el.tagName === "TEXTAREA" && el.getAttribute("aria-label") === "Message composer") {
        setFocusZone("composer");
        return;
      }
      const zone = el.closest<HTMLElement>("[data-zone]")?.dataset.zone;
      setFocusZone(
        zone === "threads" ? "threads" : zone === "resources" ? "resources" : zone === "thread" ? "conversation" : null,
      );
    };
    const onFocusOut = () => window.setTimeout(compute, 0);
    document.addEventListener("focusin", compute);
    document.addEventListener("focusout", onFocusOut);
    return () => {
      document.removeEventListener("focusin", compute);
      document.removeEventListener("focusout", onFocusOut);
    };
  }, []);

  const handleAddMentionPrefix = useCallback(
    (prefix: string) => {
      setDrafts((prev) => {
        const current = prev[activeDraftKey] ?? "";
        const spacer = current.length > 0 && !/\s$/.test(current) ? " " : "";
        return { ...prev, [activeDraftKey]: `${current}${spacer}${prefix}` };
      });
      setMobileResourcesOpen(false);
      setComposerFocusSeq((n) => n + 1);
    },
    [activeDraftKey],
  );

  const handleSendMessage = async (
    mode: "send" | "queue" | "steer" = "send",
    overrideText?: string,
  ) => {
    const text = (overrideText ?? draft).trim();
    if (!text) return;

    try {
      if (!selectedThreadId) {
        // A new thread is two typed mutations: createThread (User DO), then sendMessage (that thread's DO).
        // Both apply to local SQLite instantly; the replica submits them in order and we navigate right away.
        const threadId = newClientId("thr");
        const messageId = newClientId("msg");
        const runId = newClientId("run");
        userClearedSelectionRef.current = false;
        setSelectedThreadId(threadId);
        if (!overrideText) setDrafts((prev) => ({ ...prev, __new__: "" }));
        const created = createThreadMut.mutate({
          threadId,
          effort: profile.preferences.defaultEffort,
        });
        const sent = sendMessageMut.mutate({
          threadId,
          messageId,
          runId,
          text,
        });
        await Promise.all([created, sent]);
      } else {
        const messageId = newClientId("msg");
        const runId = newClientId("run");
        const queuedId = newClientId("qcmd");
        if (!overrideText) setDrafts((prev) => ({ ...prev, [selectedThreadId]: "" }));
        await sendMessageMut.mutate({
          threadId: selectedThreadId,
          messageId,
          runId,
          queuedId,
          text,
          mode,
        });
      }
    } catch (err) {
      // The replica already rolled the optimistic rows back; hand the text back to the composer.
      const key = selectedThreadId ?? "__new__";
      if (!overrideText) setDrafts((prev) => ({ ...prev, [key]: prev[key] || text }));
      console.error("Message was not accepted", err);
    }
  };

  const handleFullSignOut = useCallback(() => {
    void syncClient
      .wipeAndDisconnect(true)
      .then(() => props.onSignOut())
      .then(() => {
        setSettingsOpen(false);
      });
  }, [syncClient, props]);

  const effectiveGitHubError = repoAuthError ?? props.githubAuthError ?? null;

  const budgetStatus = usageSummary?.budgetStatus ?? "ok";
  const spentUsd = usageSummary?.committedUsd ?? 0;
  const capUsd = usageSummary?.monthlyBudgetUsd ?? profile.preferences.monthlyBudgetUsd;
  const usagePct = capUsd > 0 ? Math.min(Math.round((spentUsd / capUsd) * 100), 100) : 0;
  const meterTone =
    budgetStatus === "exceeded"
      ? "bg-danger-soft/30 text-danger hover:bg-danger-soft/50"
      : budgetStatus === "warning"
        ? "bg-warning-soft/30 text-warning hover:bg-warning-soft/50"
        : "text-muted hover:bg-default/60 hover:text-foreground";
  const meterBarTone =
    budgetStatus === "exceeded"
      ? "bg-danger"
      : budgetStatus === "warning"
        ? "bg-warning"
        : "bg-foreground/75";

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-background text-foreground">
      {/* Global top bar: brand left; usage meter, palette, theme, settings, account right */}
      <header
        aria-label="Workspace"
        onContextMenu={(e) => menu.openFromEvent(e, viewMenuEntries(), "Workspace actions")}
        className="safe-top flex h-14 shrink-0 items-center justify-between gap-2 border-b border-border bg-surface pr-2 pl-4 select-none md:h-12"
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <Bird className="size-6 shrink-0 text-foreground md:size-5" />
          <span className="truncate text-lg font-semibold tracking-tight text-foreground md:text-[0.9375rem]">
            Starling
          </span>
        </div>

        <div className="flex shrink-0 items-center">
          <Button
            size="lg"
            variant="ghost"
            aria-label="Usage and budget"
            data-testid="topbar-usage-meter"
            data-shortcut="app.usage"
            onPress={() => setUsageOpen(true)}
            className={`shrink-0 gap-1.5 rounded-xl px-2 text-xs font-medium whitespace-nowrap tabular-nums md:px-2.5 ${meterTone}`}
          >
            <Gauge className="size-4 shrink-0" aria-hidden="true" />
            <span>
              {formatUsd(spentUsd, { compact: true })} / {formatUsd(capUsd, { decimals: 2 })}
            </span>
            <span
              aria-hidden="true"
              className="hidden h-1.5 w-10 overflow-hidden rounded-full bg-default sm:block"
            >
              <span
                className={`block h-full rounded-full transition-all duration-300 ${meterBarTone}`}
                style={{ width: `${usagePct}%` }}
              />
            </span>
          </Button>

          <Button
            size="lg"
            variant="ghost"
            aria-label="Open command palette"
            data-shortcut="palette.open"
            onPress={() => openCommandPalette("")}
            className="gap-2 rounded-xl px-3 text-muted hover:text-foreground max-md:size-11 max-md:min-w-0 max-md:px-0"
          >
            <Search />
            <ShortcutKeycaps shortcut="mod+k" className="max-md:hidden" />
          </Button>

          <IconButton
            label={resolvedTheme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
            tooltip={resolvedTheme === "dark" ? "Light mode" : "Dark mode"}
            icon={resolvedTheme === "dark" ? Sun : Moon}
            shortcutId="view.theme"
            onPress={handleToggleTheme}
          />

          <IconButton
            label="Settings and usage"
            tooltip={`Settings (${settingsShortcut})`}
            icon={Settings}
            shortcutId="app.settings"
            onPress={() => setSettingsOpen(true)}
          />

          {props.renderAccountControl && (
            <div className="ml-1 flex items-center">{props.renderAccountControl()}</div>
          )}
        </div>
      </header>

      {/* GitHub authorization revoked, expired, or missing scopes — needs the user */}
      {(effectiveGitHubError || (props.missingGitHubScopes?.length ?? 0) > 0) && (
        <div
          role="alert"
          className="flex items-center justify-between gap-3 border-b border-warning/30 bg-warning-soft/30 py-1.5 pr-2 pl-4 text-sm text-foreground md:text-xs"
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <CircleAlert aria-hidden="true" className="size-4 shrink-0 text-warning" />
            <span className="truncate">
              {effectiveGitHubError ??
                `GitHub authorization missing scope(s): ${props.missingGitHubScopes?.join(", ")}.`}
            </span>
          </div>
          <Button
            size="lg"
            variant="secondary"
            onPress={() =>
              props.onReauthorizeGitHub ? void props.onReauthorizeGitHub() : handleFullSignOut()
            }
            className="shrink-0"
          >
            Re-authorize
          </Button>
        </div>
      )}

      {/* Monthly budget threshold alert — warning (>=80%) or exceeded (>=100%) */}
      {usageSummary && (usageSummary.budgetStatus === "warning" || usageSummary.budgetStatus === "exceeded") && (
        <div
          role="alert"
          data-testid="budget-alert-banner"
          className={`flex items-center justify-between gap-3 border-b py-1.5 pr-2 pl-4 text-sm text-foreground md:text-xs ${
            usageSummary.budgetStatus === "exceeded"
              ? "border-danger/30 bg-danger-soft/30"
              : "border-warning/30 bg-warning-soft/30"
          }`}
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <CircleAlert
              aria-hidden="true"
              className={`size-4 shrink-0 ${
                usageSummary.budgetStatus === "exceeded" ? "text-danger" : "text-warning"
              }`}
            />
            <span className="truncate">
              {usageSummary.budgetStatus === "exceeded"
                ? `Monthly budget limit reached (${formatUsd(usageSummary.committedUsd, { compact: true })} / ${formatUsd(usageSummary.monthlyBudgetUsd, { decimals: 2 })}). New agent runs and cloud sandboxes are paused.`
                : `Approaching monthly budget limit (${formatUsd(usageSummary.committedUsd, { compact: true })} / ${formatUsd(usageSummary.monthlyBudgetUsd, { decimals: 2 })} · ${usageSummary.budgetUtilizationPct}% used).`}
            </span>
          </div>
          <Button
            size="sm"
            variant="secondary"
            onPress={() => setUsageOpen(true)}
            className="shrink-0"
          >
            View usage &amp; limits
          </Button>
        </div>
      )}

      {/* Main 3-Pane IDE Surface: Threads | Thread | Resources */}
      <div className="relative flex min-h-0 flex-1 w-full overflow-hidden">
        {activeDrag !== null && (
          <div aria-hidden="true" className="fixed inset-0 z-50 cursor-col-resize select-none" />
        )}

        {/* Pane 1: Threads (Desktop resizable column) */}
        {isDesktopSidebars && leftSidebarOpen && (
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
                onOpenThread={openThreadAndCompose}
                getThreadMenu={getThreadMenu}
                onExit={focusComposer}
                revealSeq={revealSeq}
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

        {/* Mobile Threads Drawer */}
        {!isDesktopSidebars && (
          <Drawer isOpen={mobileThreadsOpen} onOpenChange={setMobileThreadsOpen}>
            <Drawer.Backdrop>
              <Drawer.Content placement="left">
                <Drawer.Dialog className="h-full w-[88vw] max-w-96 rounded-none p-0">
                  <ThreadsPane
                    threads={threads}
                    selectedThreadId={selectedThreadId}
                    onSelectThread={handleSelectThread}
                    onCreateThread={handleNewThread}
                    onClose={() => setMobileThreadsOpen(false)}
                    onOpenThread={openThreadAndCompose}
                    getThreadMenu={getThreadMenu}
                    onExit={focusComposer}
                    revealSeq={revealSeq}
                  />
                </Drawer.Dialog>
              </Drawer.Content>
            </Drawer.Backdrop>
          </Drawer>
        )}

        {/* Pane 2: Selected Thread */}
        <ThreadPane
          thread={activeThread}
          draft={draft}
          onDraftChange={(val) => setDrafts((prev) => ({ ...prev, [activeDraftKey]: val }))}
          availableRepos={repos}
          sending={sending}
          onSendMessage={(mode) => void handleSendMessage(mode)}
          onInterrupt={() => {
            if (!selectedThreadId) return;
            void interruptMut.mutate({ threadId: selectedThreadId });
          }}
          onResolveApproval={(approvalId, decision) => {
            if (!selectedThreadId) return;
            void resolveApprovalMut.mutate({
              threadId: selectedThreadId,
              approvalId,
              decision,
            });
          }}
          onSnooze={(rule: SnoozeRuleInput) => {
            if (!selectedThreadId) return;
            void snoozeMut.mutate({
              threadId: selectedThreadId,
              rule:
                rule.kind === "until_time"
                  ? {
                      kind: "until_time",
                      wakeAtMs: rule.wakeAtMs,
                      reason: rule.reason,
                    }
                  : {
                      kind: "until_event",
                      eventTypes: [...rule.eventTypes],
                      resourceId: rule.resourceId,
                      reason: rule.reason,
                    },
            });
          }}
          onUnsnooze={() => {
            if (!selectedThreadId) return;
            void unsnoozeMut.mutate({ threadId: selectedThreadId });
          }}
          onSettle={(acknowledgedObligations) => {
            if (!selectedThreadId) return;
            void settleMut.mutate({
              threadId: selectedThreadId,
              acknowledgedObligations: [...acknowledgedObligations],
            });
          }}
          onReactivate={() => {
            if (!selectedThreadId) return;
            void reactivateMut.mutate({ threadId: selectedThreadId });
          }}
          threadsPaneOpen={isDesktopSidebars ? leftSidebarOpen : mobileThreadsOpen}
          onToggleThreadsPane={handleToggleThreadsSidebar}
          resourcesPaneOpen={isDesktopSidebars ? rightSidebarOpen : mobileResourcesOpen}
          onToggleResourcesPane={handleToggleResourcesSidebar}
          settleRequestSeq={settleRequestSeq}
          composerFocusSeq={composerFocusSeq}
          onOpenUsage={() => setUsageOpen(true)}
          contextMenuItems={threadContextMenu}
        />

        {/* Pane 3: Resources (Desktop resizable column — exact right-hand mirror of Threads sidebar) */}
        {isDesktopSidebars && rightSidebarOpen && (
          <>
            <ResizeHandle
              label="Resize resources sidebar"
              side="right"
              value={rightWidth}
              min={RIGHT_MIN_WIDTH}
              max={RIGHT_MAX_WIDTH}
              dragging={activeDrag === "right"}
              onPointerStart={(clientX) => startResize("right", clientX)}
              onAdjust={(delta) =>
                setRightWidth((prev) => clamp(prev + delta, RIGHT_MIN_WIDTH, RIGHT_MAX_WIDTH))
              }
              onReset={() => setRightWidth(RIGHT_DEFAULT_WIDTH)}
            />
            <div
              style={{ width: `${rightWidth}px` }}
              className="flex h-full shrink-0 overflow-hidden"
            >
              <ResourcesPane
                thread={activeThread}
                onClose={() => setRightSidebarOpen(false)}
                onToggleRole={(resourceId: string, role: ResourceRole) => {
                  if (!activeThread) return;
                  void setRoleMut.mutate({
                    threadId: activeThread.id,
                    resourceId,
                    role,
                  });
                }}
                onRemoveResource={(resourceId: string) => {
                  if (!activeThread) return;
                  void removeResourceMut.mutate({
                    threadId: activeThread.id,
                    resourceId,
                  });
                }}
                onSendIntent={(text) => {
                  void handleSendMessage("send", text);
                }}
                onAddMentionPrefix={handleAddMentionPrefix}
                emulatorMode={props.emulatorMode}
                onExit={focusComposer}
              />
            </div>
          </>
        )}

        {/* Mobile Resources Drawer (exact right-hand mirror of Mobile Threads Drawer) */}
        {!isDesktopSidebars && (
          <Drawer isOpen={mobileResourcesOpen} onOpenChange={setMobileResourcesOpen}>
            <Drawer.Backdrop>
              <Drawer.Content placement="right">
                <Drawer.Dialog className="h-full w-[88vw] max-w-96 rounded-none p-0">
                  <ResourcesPane
                    thread={activeThread}
                    onClose={() => setMobileResourcesOpen(false)}
                    onToggleRole={(resourceId: string, role: ResourceRole) => {
                      if (!activeThread) return;
                      void setRoleMut.mutate({
                        threadId: activeThread.id,
                        resourceId,
                        role,
                      });
                    }}
                    onRemoveResource={(resourceId: string) => {
                      if (!activeThread) return;
                      void removeResourceMut.mutate({
                        threadId: activeThread.id,
                        resourceId,
                      });
                    }}
                    onSendIntent={(text) => {
                      setMobileResourcesOpen(false);
                      void handleSendMessage("send", text);
                    }}
                    onAddMentionPrefix={handleAddMentionPrefix}
                    emulatorMode={props.emulatorMode}
                    onExit={focusComposer}
                  />
                </Drawer.Dialog>
              </Drawer.Content>
            </Drawer.Backdrop>
          </Drawer>
        )}
      </div>

      <StatusBar
        zone={focusZone}
        threadSection={activeSection}
        model={props.workersAiModel}
        usage={usageSummary}
        onOpenUsage={() => setUsageOpen(true)}
      />

      {/* Command Palette (⌘K / ⌘P) */}
      <CommandPalette
        isOpen={paletteOpen}
        onOpenChange={setPaletteOpen}
        query={paletteQuery}
        onQueryChange={setPaletteQuery}
        threads={threads}
        activeThread={activeThread}
        resolvedTheme={resolvedTheme}
        handlers={actionHandlers}
        onSelectThread={navigateToThread}
        onSnooze={(rule) => {
          if (selectedThreadId) snoozeThread(selectedThreadId, rule);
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
        authMode={props.authMode}
        workersAiModel={props.workersAiModel}
        missingGitHubScopes={props.missingGitHubScopes}
        githubAuthError={effectiveGitHubError}
        onUpdatePreferences={handleUpdatePreferences}
        onSelectThread={(threadId) => {
          navigateToThread(threadId);
          setSettingsOpen(false);
        }}
        onThemeChange={handleThemeChange}
        onLogout={handleFullSignOut}
      />

      {/* First-class Usage & Limits Drawer */}
      <UsageDrawer
        isOpen={usageOpen}
        onOpenChange={setUsageOpen}
        profile={profile}
        onUpdatePreferences={handleUpdatePreferences}
        onSelectThread={(threadId) => {
          navigateToThread(threadId);
          setUsageOpen(false);
        }}
      />
    </div>
  );
}
