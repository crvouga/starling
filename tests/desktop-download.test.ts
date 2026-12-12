import { describe, expect, it } from "vitest";
import { desktopPlatform, offersDesktopDownload, pickDownloads, type BrowserFacts } from "../src/web/desktop-download.ts";

const UA = {
  mac: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
  windows: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
  linux: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
  firefoxLinux: "Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0",
  android: "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36",
  iphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
  chromebook: "Mozilla/5.0 (X11; CrOS x86_64 15000.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
  desktopApp: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) starling-desktop/1.0.3 Chrome/142.0.0.0 Electron/45.7.0 Safari/537.36",
};

const facts = (userAgent: string, extra: Partial<BrowserFacts> = {}): BrowserFacts => ({
  hostname: "starling.codes",
  userAgent,
  maxTouchPoints: 0,
  ...extra,
});

describe("desktop download page", () => {
  it("knows which installer a desktop browser needs", () => {
    expect(desktopPlatform(facts(UA.mac))).toBe("mac");
    expect(desktopPlatform(facts(UA.windows))).toBe("windows");
    expect(desktopPlatform(facts(UA.linux))).toBe("linux");
    expect(desktopPlatform(facts(UA.firefoxLinux))).toBe("linux");
  });

  it("keeps the workspace in the browser where there is no installer", () => {
    expect(desktopPlatform(facts(UA.android))).toBeNull();
    expect(desktopPlatform(facts(UA.iphone))).toBeNull();
    expect(desktopPlatform(facts(UA.chromebook))).toBeNull();
    expect(desktopPlatform(facts(UA.mac, { maxTouchPoints: 5 }))).toBeNull(); // iPadOS
    expect(desktopPlatform(facts(UA.linux, { mobile: true }))).toBeNull();
  });

  it("is offered only in a production browser tab the user has not opted out of", () => {
    expect(offersDesktopDownload(facts(UA.linux), false)).toBe("linux");
    expect(offersDesktopDownload(facts(UA.desktopApp), false)).toBeNull(); // the app itself loads this site
    expect(offersDesktopDownload(facts(UA.linux), true)).toBeNull(); // chose "Continue in the browser"
    expect(offersDesktopDownload(facts(UA.linux, { hostname: "127.0.0.1" }), false)).toBeNull();
    expect(offersDesktopDownload(facts(UA.linux, { hostname: "staging.starling.codes" }), false)).toBeNull();
  });

  const asset = (name: string) => ({ name, browser_download_url: `https://github.com/dl/${name}` });
  const release = [
    "latest.yml",
    "latest-linux.yml",
    "Starling-1.0.12-mac-universal.dmg",
    "Starling-1.0.12-mac-universal.zip",
    "Starling-1.0.12-win-x64.exe",
    "Starling-1.0.12-win-x64.exe.blockmap",
    "Starling-1.0.12-linux-amd64.deb",
    "Starling-1.0.12-linux-x86_64.AppImage",
  ].map(asset);

  it("links each platform to its installer from the latest release", () => {
    expect(pickDownloads("mac", release)?.primary.fileName).toBe("Starling-1.0.12-mac-universal.dmg");
    expect(pickDownloads("windows", release)?.primary.fileName).toBe("Starling-1.0.12-win-x64.exe");
    const linux = pickDownloads("linux", release);
    expect(linux?.primary.fileName).toBe("Starling-1.0.12-linux-amd64.deb");
    expect(linux?.alternates.map((d) => d.fileName)).toEqual(["Starling-1.0.12-linux-x86_64.AppImage"]);
  });

  it("finds nothing to offer before a release has that platform's installer", () => {
    expect(pickDownloads("mac", [])).toBeNull();
    expect(pickDownloads("windows", release.filter((a) => !a.name.endsWith(".exe")))).toBeNull();
  });
});
