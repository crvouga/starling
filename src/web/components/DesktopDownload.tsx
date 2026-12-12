import { Button, Spinner } from "@heroui/react";
import { Bird, Download } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import {
  BROWSER_CHOSEN_KEY,
  DESKTOP_RELEASES_API,
  DESKTOP_RELEASES_PAGE,
  offersDesktopDownload,
  pickDownloads,
  type DesktopDownloads,
  type DesktopPlatform,
  type ReleaseAsset,
} from "../desktop-download.ts";

/** Wait this long for GitHub before giving up and showing the workspace. */
const RELEASE_LOOKUP_TIMEOUT_MS = 4_000;

interface LatestRelease {
  readonly tag_name?: string;
  readonly assets?: readonly ReleaseAsset[];
}

type Gate =
  | { readonly kind: "workspace" }
  | { readonly kind: "checking"; readonly platform: DesktopPlatform }
  | { readonly kind: "download"; readonly platform: DesktopPlatform; readonly version: string; readonly downloads: DesktopDownloads };

function choseBrowser(): boolean {
  try {
    return localStorage.getItem(BROWSER_CHOSEN_KEY) === "1";
  } catch {
    return false;
  }
}

function initialGate(): Gate {
  const nav = navigator as Navigator & { userAgentData?: { mobile?: boolean } };
  const platform = offersDesktopDownload(
    {
      hostname: window.location.hostname,
      userAgent: nav.userAgent,
      maxTouchPoints: nav.maxTouchPoints ?? 0,
      mobile: nav.userAgentData?.mobile,
    },
    choseBrowser(),
  );
  return platform ? { kind: "checking", platform } : { kind: "workspace" };
}

/**
 * In a desktop browser on starling.codes, shows the desktop app download instead of the workspace, as soon
 * as a release with an installer for this platform exists. Anything unexpected (no release yet, GitHub
 * unreachable or rate-limited) falls back to the workspace, so the site never becomes a dead end.
 */
export function DesktopDownloadGate(props: { readonly children: ReactNode }) {
  const [gate, setGate] = useState<Gate>(initialGate);
  const platform = gate.kind === "checking" ? gate.platform : null;

  useEffect(() => {
    if (!platform) return;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), RELEASE_LOOKUP_TIMEOUT_MS);
    fetch(DESKTOP_RELEASES_API, { signal: controller.signal, headers: { accept: "application/vnd.github+json" } })
      .then((response): Promise<LatestRelease> =>
        response.ok ? response.json() : Promise.reject(new Error(String(response.status))),
      )
      .then((release) => {
        const downloads = pickDownloads(platform, release.assets ?? []);
        const version = (release.tag_name ?? "").replace(/^desktop-v/, "");
        setGate(downloads ? { kind: "download", platform, version, downloads } : { kind: "workspace" });
      })
      .catch(() => setGate({ kind: "workspace" }))
      .finally(() => clearTimeout(timeout));
    return () => {
      clearTimeout(timeout);
      controller.abort();
    };
  }, [platform]);

  if (gate.kind === "workspace") return <>{props.children}</>;
  if (gate.kind === "checking") {
    return (
      <div className="flex h-full items-center justify-center bg-background">
        <Spinner />
      </div>
    );
  }
  return (
    <DesktopDownloadPage
      platform={gate.platform}
      version={gate.version}
      downloads={gate.downloads}
      onUseBrowser={() => {
        try {
          localStorage.setItem(BROWSER_CHOSEN_KEY, "1");
        } catch {}
        setGate({ kind: "workspace" });
      }}
    />
  );
}

function DesktopDownloadPage(props: {
  readonly platform: DesktopPlatform;
  readonly version: string;
  readonly downloads: DesktopDownloads;
  readonly onUseBrowser: () => void;
}) {
  const { primary, alternates } = props.downloads;
  const [started, setStarted] = useState(false);
  const mod = props.platform === "mac" ? "⌘" : "Ctrl+";
  return (
    <main className="flex h-full w-full items-center justify-center overflow-y-auto bg-background p-6 text-foreground">
      <div className="flex w-full max-w-lg flex-col gap-6">
        <div className="flex items-center gap-3">
          <Bird className="size-8" />
          <h1 className="text-2xl font-semibold">Starling for desktop</h1>
        </div>
        <p className="text-base leading-relaxed text-muted">
          Starling runs as a desktop app so every keyboard shortcut works: a browser keeps{" "}
          <kbd>{mod}N</kbd>, <kbd>{mod}T</kbd>, <kbd>{mod}W</kbd> and <kbd>Ctrl+Tab</kbd> for itself. The app updates itself
          and always runs the latest Starling.
        </p>
        <div className="flex flex-col gap-2">
          <Button
            size="lg"
            variant="primary"
            fullWidth
            className="btn-solid"
            onPress={() => {
              setStarted(true);
              window.location.assign(primary.url);
            }}
          >
            <Download />
            <span>{primary.label}</span>
          </Button>
          <p className="text-center text-sm text-muted">
            Version {props.version}
            {alternates.map((alt) => (
              <span key={alt.url}>
                {" · "}
                <a className="underline" href={alt.url}>
                  {alt.label}
                </a>
              </span>
            ))}
            {" · "}
            <a className="underline" href={DESKTOP_RELEASES_PAGE} target="_blank" rel="noreferrer">
              All downloads
            </a>
          </p>
        </div>
        <section
          aria-label="Install"
          className={`rounded-xl border border-border bg-surface p-4 text-sm leading-relaxed ${started ? "" : "text-muted"}`}
        >
          <InstallSteps platform={props.platform} fileName={primary.fileName} />
        </section>
        <button type="button" className="self-center text-sm text-muted underline" onClick={props.onUseBrowser}>
          Continue in the browser instead
        </button>
      </div>
    </main>
  );
}

function InstallSteps(props: { readonly platform: DesktopPlatform; readonly fileName: string }) {
  switch (props.platform) {
    case "linux":
      return (
        <ol className="list-decimal space-y-2 pl-5">
          <li>
            Install it:
            <pre className="mt-1 overflow-x-auto rounded-lg bg-surface-secondary p-2 text-xs">
              <code>sudo apt install ~/Downloads/{props.fileName}</code>
            </pre>
          </li>
          <li>Open Starling from your applications and sign in with GitHub.</li>
        </ol>
      );
    case "windows":
      return (
        <ol className="list-decimal space-y-2 pl-5">
          <li>Run the installer. If Windows SmartScreen appears, choose More info, then Run anyway.</li>
          <li>Starling opens when it is installed. Sign in with GitHub.</li>
        </ol>
      );
    case "mac":
      return (
        <ol className="list-decimal space-y-2 pl-5">
          <li>Open the downloaded file and drag Starling to Applications.</li>
          <li>
            Open Starling. If macOS says it cannot verify the developer, open System Settings, Privacy &amp; Security,
            and choose Open Anyway.
          </li>
          <li>Sign in with GitHub.</li>
        </ol>
      );
  }
}
