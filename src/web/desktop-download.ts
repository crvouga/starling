/**
 * In a desktop browser, starling.codes is a download page for the desktop app (`desktop/`), where every
 * keyboard shortcut reaches Starling. The desktop app loads this same site, so it always gets the workspace.
 * Phones, tablets, ChromeOS, local development and staging keep the workspace in the browser.
 */

export const DESKTOP_RELEASES_API = "https://api.github.com/repos/crvouga/starling/releases/latest";
export const DESKTOP_RELEASES_PAGE = "https://github.com/crvouga/starling/releases/latest";
/** Only production: the desktop app loads production, and tests and staging need the workspace in a tab. */
export const DESKTOP_DOWNLOAD_HOSTS: readonly string[] = ["starling.codes"];
export const BROWSER_CHOSEN_KEY = "starling:desktop:use-browser";

export type DesktopPlatform = "mac" | "windows" | "linux";

export interface BrowserFacts {
  readonly hostname: string;
  readonly userAgent: string;
  /** `navigator.maxTouchPoints`: iPadOS reports itself as a Mac and gives itself away with touch. */
  readonly maxTouchPoints: number;
  /** `navigator.userAgentData.mobile` where the browser provides it. */
  readonly mobile?: boolean | undefined;
}

export function isDesktopApp(userAgent: string): boolean {
  return /\bElectron\//.test(userAgent);
}

/** The installer platform for this browser, or null when there is no installer for it. */
export function desktopPlatform(facts: BrowserFacts): DesktopPlatform | null {
  const ua = facts.userAgent;
  if (facts.mobile || /Android|iPhone|iPad|iPod|Mobile|CrOS/i.test(ua)) return null;
  if (/Windows NT/i.test(ua)) return "windows";
  if (/Macintosh|Mac OS X/i.test(ua)) return facts.maxTouchPoints > 1 ? null : "mac";
  if (/Linux|X11/i.test(ua)) return "linux";
  return null;
}

/** Whether this visit gets the download page instead of the workspace (before knowing a release exists). */
export function offersDesktopDownload(facts: BrowserFacts, choseBrowser: boolean): DesktopPlatform | null {
  if (choseBrowser || isDesktopApp(facts.userAgent)) return null;
  if (!DESKTOP_DOWNLOAD_HOSTS.includes(facts.hostname)) return null;
  return desktopPlatform(facts);
}

export interface ReleaseAsset {
  readonly name: string;
  readonly browser_download_url: string;
}

export interface DesktopDownload {
  readonly label: string;
  readonly url: string;
  readonly fileName: string;
}

export interface DesktopDownloads {
  readonly primary: DesktopDownload;
  readonly alternates: readonly DesktopDownload[];
}

const PLATFORM_FILES: Record<DesktopPlatform, readonly { readonly label: string; readonly test: RegExp }[]> = {
  mac: [{ label: "Download for macOS", test: /-mac-universal\.dmg$/ }],
  windows: [{ label: "Download for Windows", test: /-win-x64\.exe$/ }],
  linux: [
    { label: "Download for Ubuntu / Debian (.deb)", test: /-linux-amd64\.deb$/ },
    { label: "AppImage (other Linux)", test: /-linux-x86_64\.AppImage$/ },
  ],
};

/** The installers in a release for `platform`, or null when the release has none (not published yet). */
export function pickDownloads(platform: DesktopPlatform, assets: readonly ReleaseAsset[]): DesktopDownloads | null {
  const found = PLATFORM_FILES[platform].flatMap(({ label, test }) => {
    const asset = assets.find((a) => test.test(a.name));
    return asset ? [{ label, url: asset.browser_download_url, fileName: asset.name }] : [];
  });
  const [primary, ...alternates] = found;
  return primary ? { primary, alternates } : null;
}
