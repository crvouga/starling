# Desktop app

The Starling desktop app ([`desktop/`](../desktop/)) exists for one reason: in a browser tab, `⌘N`, `⌘T`, `⌘W`
and `Ctrl+Tab` never reach the page. The desktop window has no menu shortcut on any key Starling uses, so
every workspace shortcut works as documented. The web app already detects the desktop app (an `Electron/`
user agent, see `runsInBrowserTab` in [`src/web/keyboard/catalog.ts`](../src/web/keyboard/catalog.ts)) and
shows the primary shortcuts instead of the browser-tab alternates.

## Always in sync with main

There are two layers, and both follow `main` with no action from the user.

| Layer | What it is | How it updates |
| --- | --- | --- |
| UI | The deployed site, `https://starling.codes`, loaded live (never bundled into the app) | [`main.yml`](../.github/workflows/main.yml) deploys every push to `main`. A newly opened window gets it immediately. An open window checks every minute (and on focus and wake) whether the live `index.html` names a different entry bundle, and reloads onto it as soon as the window is in the background, minimized, or idle for 2 minutes. Drafts are in `localStorage` and the workspace in local SQLite, so a reload loses nothing. |
| Shell | The Electron window around the UI: menus, link handling, the updater | [`desktop.yml`](../.github/workflows/desktop.yml) builds every platform on each push to `main` that changes `desktop/`, and publishes one GitHub Release `desktop-v1.0.<run>` marked latest. Installed apps check every 10 minutes (and on wake), download in the background, and restart into the update while the window is in the background (AppImage, Windows, macOS) or when the user quits (deb, whose install needs an administrator prompt). The window reopens on the same page. |

Shell changes are rare. Almost everything ships through the UI layer, the same deploy as the website.

## Download page

In a desktop browser, `https://starling.codes` shows the installer for the visitor's system instead of the
workspace ([`src/web/components/DesktopDownload.tsx`](../src/web/components/DesktopDownload.tsx)). It asks the
GitHub API for the latest release and links its installer, so it appears only once a release with that
platform's installer exists, and if GitHub can't be reached the workspace loads as before. It never appears
inside the desktop app (which loads this same site), on phones, tablets or ChromeOS, on staging or local
development, or after the visitor chooses *Continue in the browser instead* (remembered in `localStorage`).

## Installers

| Platform | File | Notes |
| --- | --- | --- |
| Ubuntu, Debian | `.deb` | Recommended on Ubuntu 24.04 and later. It installs an AppArmor profile; without one Ubuntu blocks Chromium's sandbox, so an AppImage cannot start there. |
| Other Linux | `.AppImage` | `chmod +x` and run. Updates replace the file in place. |
| Windows | `.exe` | Per-user install, no administrator rights. Unsigned, so SmartScreen asks once. |
| macOS | `.dmg` | Intel and Apple silicon. See signing below. |

## Behavior

- Links that leave Starling (and *Open in browser tab*, previews) open in the default browser. The GitHub
  sign-in round trip (GitHub, Clerk) stays in the window. Only `https`, `http` and `mailto` links are ever
  handed to the operating system.
- One instance: launching again focuses the open window. Size and position are remembered.
- `F12` toggles developer tools. On macOS the menu has the standard app, Edit (copy/paste), View (zoom,
  full screen) and Window items, and nothing on `⌘N`/`⌘T`/`⌘W`/`⌘R`/`⌘[`/`⌘]`/`⌘,`.
- If Starling is unreachable the window retries every 5 seconds.

## Develop

```sh
cd desktop
npm install
npm test                 # node --test: navigation policy and deploy detection
npm start                # against https://starling.codes
npm run start:local      # against `npm run dev` at http://127.0.0.1:5173
STARLING_URL=https://staging.starling.codes npm start
npm run dist             # installers for this OS into desktop/dist
```

Ubuntu blocks the development Electron binary's sandbox the same way it blocks AppImages. Run
`npm start -- --no-sandbox` for local development only; installed `.deb` builds keep the sandbox.

## macOS signing

macOS installs shell updates only over an app signed with a Developer ID. Until these repository secrets
exist the Mac build is unsigned: it opens with right-click → Open the first time, the UI layer still updates
live, but shell updates must be installed by downloading the new `.dmg`.

| Secret | Value |
| --- | --- |
| `MAC_CSC_LINK` | Base64 of the Developer ID Application `.p12` |
| `MAC_CSC_KEY_PASSWORD` | Its password |
| `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` | For notarization |

Windows and Linux updates need no signing.
