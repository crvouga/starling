// Starling desktop: a thin window onto the live Starling web app.
//
// Why a desktop app: in a browser tab, ⌘N / ⌘T / ⌘W / Ctrl+Tab never reach the page. Here the window has
// no menu accelerators on those keys, so every workspace shortcut reaches Starling.
//
// Staying in sync with main, in two layers:
//  1. The UI is the deployed site (main.yml deploys every push to main), loaded live, never bundled.
//     A window left open is reloaded onto a new deploy at the next unobtrusive moment (see policy.js).
//  2. The shell itself updates from GitHub Releases, which desktop.yml publishes from main.

import { app, BrowserWindow, Menu, nativeTheme, net, powerMonitor, screen, shell } from "electron";
import electronUpdater from "electron-updater";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { entryBundle, openableExternally, resolveOrigin, shouldReloadForDeploy, staysInApp } from "./policy.js";

const { autoUpdater } = electronUpdater;

const ORIGIN = resolveOrigin();
const DEPLOY_CHECK_MS = 60_000;
const SHELL_UPDATE_CHECK_MS = 10 * 60_000;

/** @type {BrowserWindow | null} */
let win = null;
let shellUpdateReady = false;

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });
  app.whenReady().then(start);
  app.on("window-all-closed", () => app.quit());
}

function start() {
  Menu.setApplicationMenu(process.platform === "darwin" ? Menu.buildFromTemplate(macMenu()) : null);
  win = createWindow();
  watchDeploys(win);
  watchShellUpdates();
}

// ---------------------------------------------------------------------------
// Window
// ---------------------------------------------------------------------------

const stateFile = () => path.join(app.getPath("userData"), "window-state.json");

function savedState() {
  try {
    return JSON.parse(readFileSync(stateFile(), "utf8"));
  } catch {
    return {};
  }
}

function savedBounds() {
  try {
    const bounds = savedState().bounds;
    const visible = screen.getAllDisplays().some(({ workArea: a }) =>
      bounds.x < a.x + a.width && bounds.x + bounds.width > a.x && bounds.y < a.y + a.height && bounds.y + bounds.height > a.y,
    );
    return visible ? bounds : { width: bounds.width, height: bounds.height };
  } catch {
    return { width: 1440, height: 900 };
  }
}

function createWindow() {
  const window = new BrowserWindow({
    ...savedBounds(),
    minWidth: 480,
    minHeight: 400,
    title: "Starling",
    show: false,
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#0b0b0d" : "#ffffff", // matches --background
    // Win/Linux: no menu bar at all, so Alt (hold-to-reveal shortcut hints) never toggles one.
    autoHideMenuBar: false,
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: true,
    },
  });
  if (process.platform !== "darwin") window.removeMenu();

  window.once("ready-to-show", () => window.show());
  window.on("close", () => {
    try {
      const url = window.webContents.getURL();
      const lastUrl = url.startsWith(`${ORIGIN}/`) ? url : undefined;
      writeFileSync(stateFile(), JSON.stringify({ bounds: window.getNormalBounds(), lastUrl }));
    } catch {}
  });
  window.on("closed", () => {
    if (win === window) win = null;
  });

  const contents = window.webContents;

  // Leaving Starling (or the GitHub sign-in round trip) opens the user's browser instead.
  contents.on("will-navigate", (event, url) => {
    if (staysInApp(url, ORIGIN)) return;
    event.preventDefault();
    openExternal(url);
  });
  contents.on("will-redirect", (event, url) => {
    if (staysInApp(url, ORIGIN)) return;
    event.preventDefault();
    openExternal(url);
  });

  // "Open in browser tab" and previews: real browser tabs. A preview opens `about:blank` first and sets its
  // location once a signed URL is minted, so that case gets a hidden stand-in that forwards its first navigation.
  contents.setWindowOpenHandler(({ url }) => {
    if (url && url !== "about:blank") {
      openExternal(url);
      return { action: "deny" };
    }
    return { action: "allow", overrideBrowserWindowOptions: { show: false, webPreferences: { sandbox: true } } };
  });
  contents.on("did-create-window", (child) => {
    const forward = (event, url) => {
      event.preventDefault();
      openExternal(url);
      if (!child.isDestroyed()) child.destroy();
    };
    child.webContents.on("will-navigate", forward);
    child.webContents.on("will-redirect", forward);
    setTimeout(() => !child.isDestroyed() && child.destroy(), 30_000);
  });

  // DevTools without a menu on Win/Linux. F12 is not a Starling shortcut.
  contents.on("before-input-event", (event, input) => {
    if (input.type === "keyDown" && input.key === "F12") {
      contents.toggleDevTools();
      event.preventDefault();
    }
  });

  // Offline or the server unreachable: retry instead of leaving a blank window.
  contents.on("did-fail-load", (_event, code, _description, url, isMainFrame) => {
    if (!isMainFrame || code === -3 /* ABORTED: superseded by another navigation */) return;
    setTimeout(() => !window.isDestroyed() && window.loadURL(url || ORIGIN), 5_000);
  });

  // Reopen where the user was (also after a shell update restarts the app).
  const { lastUrl } = savedState();
  window.loadURL(typeof lastUrl === "string" && lastUrl.startsWith(`${ORIGIN}/`) ? lastUrl : ORIGIN);
  return window;
}

function openExternal(url) {
  if (openableExternally(url)) void shell.openExternal(url);
}

/**
 * macOS needs an app menu for copy/paste and the standard app items. It deliberately has no New, Close
 * Window (⌘W), Reload (⌘R), Back/Forward (⌘[ ⌘]) or Settings (⌘,) items: those keys belong to Starling.
 */
function macMenu() {
  return [
    {
      label: app.name,
      submenu: [
        { role: "about" },
        { type: "separator" },
        { role: "hide" },
        { role: "hideOthers" },
        { role: "unhide" },
        { type: "separator" },
        { role: "quit" },
      ],
    },
    {
      label: "Edit",
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "pasteAndMatchStyle" },
        { role: "selectAll" },
      ],
    },
    {
      label: "View",
      submenu: [
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
        { role: "toggleDevTools" },
      ],
    },
    { label: "Window", submenu: [{ role: "minimize" }, { role: "zoom" }, { type: "separator" }, { role: "front" }] },
  ];
}

// ---------------------------------------------------------------------------
// Layer 1: the deployed UI
// ---------------------------------------------------------------------------

/** Reload onto a new deploy of main once the user won't notice, so a long-lived window never runs stale code. */
function watchDeploys(window) {
  let live = null;

  const loadedBundle = () =>
    window.webContents
      .executeJavaScript(
        `document.querySelector('script[type="module"][src*="/assets/index-"]')?.getAttribute("src") ?? null`,
      )
      .catch(() => null);

  const maybeReload = async () => {
    if (window.isDestroyed() || window.webContents.isLoading()) return;
    const loaded = await loadedBundle();
    const reload = shouldReloadForDeploy({
      loaded,
      live,
      focused: window.isFocused(),
      visible: window.isVisible() && !window.isMinimized(),
      idleSeconds: powerMonitor.getSystemIdleTime(),
    });
    if (reload) window.webContents.reloadIgnoringCache();
  };

  const check = async () => {
    try {
      const response = await net.fetch(`${ORIGIN}/?desktop-deploy-check=${Date.now()}`, {
        cache: "no-store",
        headers: { "cache-control": "no-cache" },
      });
      if (response.ok) live = entryBundle(await response.text()) ?? live;
    } catch {
      return; // offline; try again next tick
    }
    await maybeReload();
  };

  setInterval(check, DEPLOY_CHECK_MS);
  window.on("blur", () => void maybeReload());
  window.on("hide", () => void maybeReload());
  window.on("minimize", () => void maybeReload());
  window.on("focus", () => void check()); // coming back after a while: look right away
  powerMonitor.on("resume", () => void check());
}

// ---------------------------------------------------------------------------
// Layer 2: the shell
// ---------------------------------------------------------------------------

function watchShellUpdates() {
  if (!app.isPackaged) return;
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on("error", (error) => console.error("[updater]", error?.message ?? error));
  autoUpdater.on("update-downloaded", () => {
    shellUpdateReady = true;
    installWhenUnnoticed();
  });

  const check = () => {
    installWhenUnnoticed(); // a focused window that has gone idle
    void autoUpdater.checkForUpdates().catch(() => {});
  };
  check();
  setInterval(check, SHELL_UPDATE_CHECK_MS);
  powerMonitor.on("resume", check);
  app.on("browser-window-blur", installWhenUnnoticed);
}

/**
 * Restart into a downloaded shell update while the window is in the background (it reopens where it was).
 * A deb install needs an administrator prompt, so there the update waits for the user to quit instead.
 */
function installWhenUnnoticed() {
  if (!shellUpdateReady) return;
  if (process.platform === "linux" && !process.env.APPIMAGE) return;
  if (win && win.isFocused() && powerMonitor.getSystemIdleTime() < 120) return;
  autoUpdater.quitAndInstall(true, true);
}
