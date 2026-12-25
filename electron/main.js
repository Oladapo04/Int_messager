const { app, BrowserWindow, session, shell } = require("electron");
const path = require("path");

// The installed app shows the hosted Int-Messager, so it needs no server,
// database or secret settings on the user's computer.
const HOSTED_APP_URL = "https://int-messager.onrender.com/";
const DEV_CLIENT_URL = process.env.ELECTRON_START_URL || "http://localhost:5173";

const APP_URL = app.isPackaged ? HOSTED_APP_URL : DEV_CLIENT_URL;
const APP_ORIGIN = new URL(APP_URL).origin;
const STATUS_PAGE = path.join(__dirname, "status.html");

const ALLOWED_PERMISSIONS = new Set([
  "media",
  "notifications",
  "fullscreen",
  "clipboard-sanitized-write",
]);
const EXTERNAL_PROTOCOLS = new Set(["https:", "http:", "mailto:", "tel:"]);
const LOAD_ABORTED = -3; // Chromium reports this when a newer navigation replaces an older one.

let mainWindow = null;

function parseUrl(url) {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

function isAppUrl(url) {
  return parseUrl(url)?.origin === APP_ORIGIN;
}

function openInBrowser(url) {
  if (!EXTERNAL_PROTOCOLS.has(parseUrl(url)?.protocol)) return;
  shell.openExternal(url).catch((error) => console.error("Could not open link:", error));
}

function restrictPermissions() {
  const isAllowed = (permission, url) => ALLOWED_PERMISSIONS.has(permission) && isAppUrl(url);

  session.defaultSession.setPermissionRequestHandler((_contents, permission, callback, details) => {
    callback(isAllowed(permission, details.requestingUrl));
  });
  session.defaultSession.setPermissionCheckHandler((_contents, permission, requestingOrigin) =>
    isAllowed(permission, requestingOrigin)
  );
}

function showStatus(window, state) {
  return window.loadFile(STATUS_PAGE, { query: { state, url: APP_URL } });
}

async function openApp(window) {
  // This page stays visible until the hosted app answers, which can take
  // a minute if the server was asleep.
  await showStatus(window, "connecting");
  await window.loadURL(APP_URL);
}

function createWindow() {
  const window = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 960,
    minHeight: 640,
    title: "Int Messager",
    backgroundColor: "#0f172a",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  mainWindow = window;
  window.on("closed", () => {
    mainWindow = null;
  });

  const { webContents } = window;

  webContents.setWindowOpenHandler(({ url }) => {
    openInBrowser(url);
    return { action: "deny" };
  });

  // Only the app itself may load in this window. Other links open in the browser.
  const keepInsideApp = (event) => {
    if (!event.isMainFrame || isAppUrl(event.url)) return;
    event.preventDefault();
    openInBrowser(event.url);
  };
  webContents.on("will-navigate", keepInsideApp);
  webContents.on("will-redirect", keepInsideApp);

  webContents.on("did-fail-load", (_event, errorCode, description, url, isMainFrame) => {
    if (!isMainFrame || errorCode === LOAD_ABORTED || !isAppUrl(url)) return;
    console.error(`Could not load ${url}: ${description}`);
    showStatus(window, "offline").catch(() => {});
  });
  webContents.on("did-navigate", (_event, url, httpStatus) => {
    if (!isAppUrl(url) || httpStatus < 500) return;
    console.error(`${url} answered with status ${httpStatus}`);
    showStatus(window, "offline").catch(() => {});
  });

  // Load failures are handled by the events above.
  openApp(window).catch(() => {});

  if (!app.isPackaged) webContents.openDevTools({ mode: "detach" });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  // Windows needs this to show notifications under the app's own name.
  app.setAppUserModelId("com.intmessager.desktop");

  app.on("second-instance", () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  app.whenReady().then(() => {
    restrictPermissions();
    createWindow();

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
}
