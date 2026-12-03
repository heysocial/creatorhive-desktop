"use strict";

/*
  CreatorHive for Mac, 2.0.

  The window is the app's own interface (renderer/), not the website. It talks
  to the CreatorHive server only through this process (site.js), which holds
  the session cookies, and hears live updates from the Ably connection here
  (realtime.js), which keeps running while the window is closed. This process
  also owns everything macOS gives an app: menus, notifications, the Dock
  badge, the menu bar icon, opening at login and updating itself.
*/

const path = require("node:path");
const fs = require("node:fs");
const {
  app,
  BrowserWindow,
  Menu,
  Notification,
  Tray,
  dialog,
  session,
  desktopCapturer,
  globalShortcut,
  ShareMenu,
  clipboard,
  systemPreferences,
  ipcMain,
  nativeImage,
  nativeTheme,
  powerMonitor,
  shell,
} = require("electron");

/*
  An installed app never runs with Chromium's remote debugging on. With
  --remote-debugging-port (or -pipe), anything on this Mac could drive the
  signed-in app: read its pages and cookies, and use its camera, microphone
  and keychain item; the same hole the Electron fuses close for --inspect and
  ELECTRON_RUN_AS_NODE (electron-builder.yml). Checked first, before anything
  loads or any window opens. (scripts/smoke-test.sh reads the window from a
  screenshot instead.)
*/
if (app.isPackaged && ["remote-debugging-port", "remote-debugging-pipe", "remote-debugging-address"].some((name) => app.commandLine.hasSwitch(name))) {
  process.exit(1);
}
const { autoUpdater } = require("electron-updater");
// Squirrel.Mac, which electron-updater hands each download to: its events say when an update is really installable.
const nativeUpdater = require("electron").autoUpdater;
const { ORIGIN, IS_PREVIEW, RENDERER_URL, debug, devEnv } = require("./config");
const { transient } = require("./network");
const site = require("./site");
const google = require("./google");
const realtime = require("./realtime");
const media = require("./media");
const popouts = require("./popouts");
const files = require("./files");
const errors = require("./errors");
const updates = require("./updates");
const { createLinks } = require("./links");

/* Must match DESKTOP_NOTIFICATION_EVENT in the web app's lib/realtime/channels.ts. */
const DESKTOP_NOTIFICATION_EVENT = "notification:desktop";
/* Must match LIVE_POPUP_EVENT in the web app's lib/popups/types.ts. */
const LIVE_POPUP_EVENT = "popup:new";

/*
  How often to look for a new version. Every 4 hours meant a Mac left open
  all day met a release hours late, and quitting before the download finished
  started the wait over. Now: soon after launch, every 30 minutes, and on
  waking or coming back to the window when the last look is 15 minutes old.
*/
const UPDATE_CHECK_INTERVAL_MS = 30 * 60 * 1000;
const UPDATE_RECHECK_AFTER_MS = 15 * 60 * 1000;
const UPDATE_RETRY_AFTER_MS = 60 * 1000;
const BADGE_POLL_FOCUSED_MS = 30 * 1000;
const BADGE_POLL_HIDDEN_MS = 5 * 60 * 1000;
const PAUSE_MS = 60 * 60 * 1000;
const IS_MAC = process.platform === "darwin";

// For testing against a local copy of the site without touching the real app's data.
if (devEnv("CREATORHIVE_USER_DATA")) app.setPath("userData", devEnv("CREATORHIVE_USER_DATA"));

if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

/*
  creatorhive://accept-invite?token=… and creatorhive://sign-in?email=… (links.js).
  macOS hands them over through open-url, which can fire before the app is
  ready when the link is what launched it, so the listener is registered here.
*/
const links = createLinks({ isPreview: IS_PREVIEW });
app.on("open-url", (event, url) => {
  event.preventDefault();
  if (links.receive(url)) showWindow();
});
// Windows passes a link that launched the app as an argument.
{
  const launchLink = links.fromArgv(process.argv);
  if (launchLink) links.receive(launchLink);
}

// From here on, this process's errors and the windows' crashes go to Admin → Bugs (errors.js).
errors.configure(ipcMain);

media.registerScheme();

app.setAppUserModelId(IS_PREVIEW ? "com.creatorhive.desktop.preview" : "com.creatorhive.desktop");

/* ---------- Settings ---------- */

const settingsPath = () => path.join(app.getPath("userData"), "settings.json");
const DEFAULT_SETTINGS = {
  notifications: !IS_PREVIEW, pausedUntil: 0, bounds: null,
  sound: "honey", badge: "mentions", keepRunning: true, theme: "system", zoom: 1, touchId: false, bounceDock: true,
  moveDeclinedAt: 0,
};

/* Touch ID: when it's on, the window stays locked after launch, sleep or the Mac locking, until you unlock. */
let locked = false;
const touchIdAvailable = () => process.platform === "darwin" && systemPreferences.canPromptTouchID();
function lockIfNeeded() {
  if (!settings.touchId || !touchIdAvailable() || locked) return;
  locked = true;
  broadcast("app:locked", true);
}
let settings = { ...DEFAULT_SETTINGS };

function loadSettings() {
  try {
    settings = { ...DEFAULT_SETTINGS, ...JSON.parse(fs.readFileSync(settingsPath(), "utf8")) };
  } catch {
    settings = { ...DEFAULT_SETTINGS };
  }
}

function saveSettings() {
  try {
    fs.writeFileSync(settingsPath(), JSON.stringify(settings, null, 2));
  } catch (error) {
    console.error("[settings] save failed", error);
  }
}

const notificationsPaused = () => Date.now() < settings.pausedUntil;

/* Theme and text size apply to every window at once. */
function applyLook() {
  nativeTheme.themeSource = ["light", "dark"].includes(settings.theme) ? settings.theme : "system";
  const zoom = Math.min(1.4, Math.max(0.8, Number(settings.zoom) || 1));
  for (const win of BrowserWindow.getAllWindows()) win.webContents.setZoomFactor(zoom);
}

/** What the Settings window shows and changes. */
function publicSettings() {
  return {
    notifications: settings.notifications,
    pausedUntil: settings.pausedUntil,
    sound: settings.sound,
    badge: settings.badge,
    keepRunning: settings.keepRunning,
    theme: settings.theme,
    zoom: settings.zoom,
    openAtLogin: app.getLoginItemSettings().openAtLogin,
    touchId: settings.touchId,
    bounceDock: settings.bounceDock,
    touchIdAvailable: touchIdAvailable(),
  };
}

function changeSettings(patch = {}) {
  if (typeof patch.notifications === "boolean") settings.notifications = patch.notifications;
  if (Number.isFinite(patch.pausedUntil)) settings.pausedUntil = patch.pausedUntil;
  if (["honey", "system", "none"].includes(patch.sound)) settings.sound = patch.sound;
  if (["mentions", "off"].includes(patch.badge)) settings.badge = patch.badge;
  if (typeof patch.keepRunning === "boolean") settings.keepRunning = patch.keepRunning;
  if (["system", "light", "dark"].includes(patch.theme)) settings.theme = patch.theme;
  if (Number.isFinite(patch.zoom)) settings.zoom = patch.zoom;
  if (typeof patch.openAtLogin === "boolean") app.setLoginItemSettings({ openAtLogin: patch.openAtLogin });
  if (typeof patch.bounceDock === "boolean") settings.bounceDock = patch.bounceDock;
  if (typeof patch.touchId === "boolean") settings.touchId = patch.touchId && touchIdAvailable();
  saveSettings();
  applyLook();
  setUnread(unread);
  updateTray();
  return publicSettings();
}

/* ---------- Window ---------- */

let mainWindow = null;
let tray = null;
let quitting = false;
let unread = 0;
let signedIn = false;
let heySocialAccess = false;
let updateReady = null;
let updateFailed = null; // a version whose install didn't take (checkLastInstall)
const installRecord = updates.createInstallRecord(path.join(app.getPath("userData"), "update-install.json"));
const updateLog = updates.fileLogger(() => path.join(app.getPath("logs"), "updates.log"));
let viewing = null; // the conversation or channel id the person has open

function send(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

/** To the main window and every pop-out (live updates, sign-out). */
function broadcast(channel, payload) {
  send(channel, payload);
  popouts.broadcast(channel, payload);
}

function openExternally(url) {
  try {
    const { protocol } = new URL(url);
    if (protocol === "https:" || protocol === "http:" || protocol === "mailto:") void shell.openExternal(url);
  } catch {
    // Not a URL; nothing to open.
  }
}

function windowChrome() {
  if (IS_MAC) {
    // No title bar: the window buttons sit in our own top bar, and the rail and
    // sidebar show the desktop through macOS's sidebar material.
    return {
      titleBarStyle: "hiddenInset",
      trafficLightPosition: { x: 18, y: 17 },
      vibrancy: "sidebar",
      visualEffectState: "followWindow",
      backgroundColor: "#00000000",
    };
  }
  return {
    titleBarStyle: "hidden",
    titleBarOverlay: { color: "#00000000", symbolColor: nativeTheme.shouldUseDarkColors ? "#F3F1ED" : "#1F1E1C", height: 46 },
    backgroundMaterial: "mica",
    backgroundColor: "#00000000",
  };
}

function createWindow({ show }) {
  const bounds = settings.bounds ?? { width: 1320, height: 880 };
  mainWindow = new BrowserWindow({
    ...bounds,
    minWidth: 980,
    minHeight: 620,
    title: IS_PREVIEW ? "CreatorHive Preview" : "CreatorHive",
    show: false,
    ...windowChrome(),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: true,
    },
  });

  const contents = mainWindow.webContents;
  // The interface is a single page; anything that tries to leave it opens in the browser.
  contents.setWindowOpenHandler(({ url }) => {
    openExternally(url);
    return { action: "deny" };
  });
  contents.on("will-navigate", (event, url) => {
    if (RENDERER_URL && url.startsWith(RENDERER_URL)) return;
    event.preventDefault();
    openExternally(url);
  });
  // Esc inside an embedded page (the Cal.com booking pop-up) never reaches the
  // interface's own key handlers; tell it, so Esc still closes the pop-up.
  contents.on("before-input-event", (_event, input) => {
    if (input.type !== "keyDown" || input.key !== "Escape") return;
    const focused = contents.focusedFrame;
    if (focused && focused !== contents.mainFrame) send("window:escape");
  });

  mainWindow.on("enter-full-screen", () => send("window:fullscreen", true));
  mainWindow.on("leave-full-screen", () => send("window:fullscreen", false));
  mainWindow.on("focus", () => {
    checkForUpdatesSoon();
    send("window:focus", true);
    refreshBadgeSoon();
  });
  mainWindow.on("blur", () => send("window:focus", false));
  mainWindow.once("ready-to-show", () => {
    if (show) mainWindow.show();
  });

  // Closing hides: the app keeps running in the menu bar and keeps notifying.
  mainWindow.on("close", (event) => {
    if (quitting) return;
    if (!settings.keepRunning) {
      quitting = true;
      app.quit();
      return;
    }
    event.preventDefault();
    if (mainWindow.isFullScreen()) {
      mainWindow.once("leave-full-screen", () => mainWindow.hide());
      mainWindow.setFullScreen(false);
    } else {
      mainWindow.hide();
    }
  });
  const rememberBounds = () => {
    if (!mainWindow.isMinimized() && !mainWindow.isFullScreen()) {
      settings.bounds = mainWindow.getBounds();
      saveSettings();
    }
  };
  mainWindow.on("resized", rememberBounds);
  mainWindow.on("moved", rememberBounds);

  contents.on("did-finish-load", applyLook);
  if (RENDERER_URL) void mainWindow.loadURL(RENDERER_URL);
  else void mainWindow.loadFile(path.join(__dirname, "..", "..", "renderer", "dist", "index.html"));
}

/*
  A Dock click, a second launch, a notification or a link can ask for the
  window while the app is still starting, before Electron allows windows
  ("Cannot create BrowserWindow before app is ready", Admin → Bugs, Oct 28).
  Those requests wait here and run, in order, once start-up has made it.
*/
let windowStarted = false;
const waitingForWindow = [];

function whenWindowStarted(task) {
  if (windowStarted) task();
  else waitingForWindow.push(task);
}

function windowHasStarted() {
  windowStarted = true;
  for (const task of waitingForWindow.splice(0)) task();
}

/** Send once the interface has loaded, so a navigation asked for at start-up isn't lost. */
function sendWhenLoaded(channel, payload) {
  const contents = mainWindow?.webContents;
  if (contents && !contents.isDestroyed() && contents.isLoading()) contents.once("did-finish-load", () => send(channel, payload));
  else send(channel, payload);
}

function showWindow() {
  if (!windowStarted) return void whenWindowStarted(showWindow);
  if (!mainWindow) createWindow({ show: true });
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

/** Open a website path (from a notification or the menu bar) in the app. */
function openPath(target) {
  if (!windowStarted) return void whenWindowStarted(() => openPath(target));
  showWindow();
  if (typeof target === "string" && target.startsWith("/") && !target.startsWith("//")) sendWhenLoaded("navigate", target);
}

function command(id) {
  if (!windowStarted) return void whenWindowStarted(() => command(id));
  if (id === "settings") return void popouts.open({ kind: "settings", id: "main" }, windowChrome);
  showWindow();
  sendWhenLoaded("command", id);
}

/* ---------- Sign-in state ---------- */

function setSignedIn(next) {
  if (signedIn === next) return;
  signedIn = next;
  if (next) {
    realtime.start();
    refreshBadgeSoon();
  } else {
    realtime.stop();
    setUnread(0);
    heySocialAccess = false;
    viewing = null;
    // Signing out is the lock screen's way out; the next account starts unlocked.
    if (locked) {
      locked = false;
      broadcast("app:locked", false);
    }
    popouts.closeAll();
    send("auth:changed", null);
  }
  createAppMenu();
  updateTray();
}

/* ---------- IPC: what the interface may ask for ---------- */

function configureIpc() {
  ipcMain.handle("app:info", () => ({
    version: app.getVersion(),
    preview: IS_PREVIEW,
    platform: process.platform,
    origin: ORIGIN,
    fullscreen: mainWindow?.isFullScreen() ?? false,
  }));

  ipcMain.handle("auth:session", async () => {
    const user = await site.getSession();
    if (user === undefined) return { user: null, offline: true };
    setSignedIn(Boolean(user));
    return { user };
  });
  ipcMain.handle("auth:signIn", async (_event, { email, password } = {}) => {
    const result = await site.signIn(email, password);
    if (result.ok) setSignedIn(true);
    return result;
  });
  // The reset email (the website's Forgot password); /api/auth/* is otherwise closed to the interface.
  ipcMain.handle("auth:forgotPassword", async (_event, email) => {
    if (typeof email !== "string" || !email.trim() || email.length > 254) return { ok: false };
    try {
      const response = await site.siteFetch("/api/auth/forgot-password", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: email.trim() }) });
      return { ok: response.ok };
    } catch {
      return { ok: false };
    }
  });
  ipcMain.handle("auth:googleAvailable", () => google.googleAvailable());
  ipcMain.handle("auth:google", async () => {
    // Back to the app the moment the browser returns, before the exchange finishes.
    const result = await google.signInWithGoogle({ onReturn: showWindow });
    if (result.ok) setSignedIn(true);
    return result;
  });
  ipcMain.on("auth:googleCancel", () => google.cancelGoogle());
  ipcMain.handle("auth:signOut", async () => {
    await site.signOut();
    setSignedIn(false);
    return { ok: true };
  });

  // An app link waiting for the interface (links.js); handed over once.
  ipcMain.handle("links:take", () => links.take());
  links.onLink(() => sendWhenLoaded("links:arrived", null));

  ipcMain.handle("api:request", async (_event, request) => {
    const result = await site.apiRequest(request);
    if (result.signedOut) setSignedIn(false);
    return result;
  });

  ipcMain.on("realtime:watch", (_event, name) => realtime.watch(name));
  ipcMain.on("realtime:unwatch", (_event, name) => realtime.unwatch(name));
  ipcMain.on("realtime:ensure", (_event, names) => void realtime.ensure(names));

  ipcMain.on("app:viewing", (event, id) => {
    // Pop-outs report what they show themselves; only the main window sets this.
    if (mainWindow && event.sender !== mainWindow.webContents) return;
    const was = viewing;
    viewing = typeof id === "string" && id ? id : null;
    // File › Open in New Window only has something to pop out in a DM or channel.
    if (Boolean(was) !== Boolean(viewing)) createAppMenu();
  });
  ipcMain.on("window:popout", (_event, target) => popouts.open(target, windowChrome));
  ipcMain.handle("settings:get", () => publicSettings());
  ipcMain.handle("settings:set", (_event, patch) => changeSettings(patch));
  ipcMain.on("app:checkUpdates", () => void checkForUpdates(true));
  ipcMain.handle("api:stream", (event, request) => site.apiStream(request, (line) => {
    if (!event.sender.isDestroyed()) event.sender.send("api:stream:line", { id: request?.id, line });
  }));
  ipcMain.handle("files:uploadForm", (_event, request) => site.uploadForm(request));
  ipcMain.on("app:openMain", (_event, target) => {
    showWindow();
    if (typeof target === "string") send("navigate:view", target);
  });
  files.configure(ipcMain);
  ipcMain.handle("app:isLocked", () => locked);
  // A picture on the clipboard (a screenshot, an image copied from Preview or a browser), as PNG bytes.
  // Electron 44's clipboard is async and speaks MIME types; some Mac apps only offer TIFF, made into PNG here.
  ipcMain.handle("clipboard:image", async () => {
    for (const item of await clipboard.read()) {
      const type = item.types.includes("image/png") ? "image/png" : item.types.find((t) => t.startsWith("image/"));
      if (!type) continue;
      const bytes = Buffer.from(await (await item.getType(type)).arrayBuffer());
      if (type === "image/png") return bytes;
      const image = nativeImage.createFromBuffer(bytes);
      if (!image.isEmpty()) return image.toPNG();
    }
    return null;
  });
  ipcMain.handle("app:unlock", async () => {
    if (!locked) return true;
    try {
      await systemPreferences.promptTouchID("unlock CreatorHive");
      locked = false;
      broadcast("app:locked", false);
      return true;
    } catch {
      return false;
    }
  });
  /*
    The lock's fallback when Touch ID can't be used. Electron only offers the
    biometric prompt (not the Mac's login password), so it's the account's own
    password, checked by the website's verify-password route, which writes
    nothing. Google- and Apple-only accounts have no password to check.
  */
  ipcMain.handle("app:unlockWithPassword", async (_event, password) => {
    if (!locked) return { ok: true };
    if (typeof password !== "string" || !password || password.length > 200) return { ok: false, error: "wrong" };
    const result = await site.apiRequest({
      method: "POST",
      path: "/api/settings/account/verify-password",
      body: { password },
    });
    if (!result.ok) {
      if (result.status === 0) return { ok: false, error: "offline" };
      if (result.status === 409) return { ok: false, error: "no_password" };
      if (result.status === 429) return { ok: false, error: "too_many_attempts" };
      return { ok: false, error: "wrong" };
    }
    locked = false;
    broadcast("app:locked", false);
    return { ok: true };
  });
  // The Mac's Share menu (Messages, Mail, AirDrop, Notes…) for a link.
  ipcMain.on("app:share", (event, { url, text } = {}) => {
    if (typeof url !== "string" || !/^https:\/\//.test(url)) return;
    const menu = new ShareMenu({ urls: [url], texts: typeof text === "string" && text ? [text] : undefined });
    menu.popup({ window: BrowserWindow.fromWebContents(event.sender) ?? undefined });
  });
  ipcMain.on("app:relay", (_event, message) => {
    if (message && typeof message.topic === "string") broadcast("app:relay", message);
  });
  // ⇧⌘Space mutes the huddle from any app, only while you're in one.
  popouts.onWindowsChanged(() => {
    const accelerator = "Shift+CommandOrControl+Space";
    if (popouts.inHuddle() && !globalShortcut.isRegistered(accelerator)) {
      globalShortcut.register(accelerator, () => broadcast("app:relay", { topic: "huddle", action: "toggle-mic" }));
    } else if (!popouts.inHuddle() && globalShortcut.isRegistered(accelerator)) {
      globalShortcut.unregister(accelerator);
    }
  });
  ipcMain.on("app:heySocialAccess", (_event, value) => {
    heySocialAccess = Boolean(value);
    createAppMenu();
    updateTray();
  });
  ipcMain.on("app:openExternal", (_event, url) => openExternally(url));
  ipcMain.on("app:openSite", (_event, target) => {
    if (typeof target === "string" && target.startsWith("/") && !target.startsWith("//")) openExternally(`${ORIGIN}${target}`);
  });
  ipcMain.on("badge:refresh", () => refreshBadgeSoon());

  /*
    A native context menu. The interface describes the items; the chosen id
    comes back (or null when dismissed).
  */
  ipcMain.handle("menu:popup", (event, items) => new Promise((resolve) => {
    let chosen = null;
    const build = (list) => (Array.isArray(list) ? list : []).slice(0, 40).map((item) => {
      if (item?.type === "separator") return { type: "separator" };
      return {
        label: String(item?.label ?? ""),
        // A second, smaller line under the label (macOS 14.4 and later shows it).
        sublabel: typeof item?.sublabel === "string" ? item.sublabel : undefined,
        enabled: item?.enabled !== false,
        accelerator: typeof item?.accelerator === "string" ? item.accelerator : undefined,
        registerAccelerator: false,
        type: item?.checked === undefined ? "normal" : "checkbox",
        checked: Boolean(item?.checked),
        submenu: item?.submenu ? build(item.submenu) : undefined,
        click: () => { chosen = String(item?.id ?? ""); },
      };
    });
    const menu = Menu.buildFromTemplate(build(items));
    menu.popup({
      window: BrowserWindow.fromWebContents(event.sender) ?? undefined,
      callback: () => resolve(chosen),
    });
  }));
}

/* ---------- Notifications ---------- */

const shownByTag = new Map();

/** Already looking at the conversation this is about: say nothing, like the web. */
function isViewing(payload) {
  const data = payload?.data ?? {};
  const about = data.conversationId ?? data.channelId;
  if (about && popouts.isFocusedOn(about)) return true;
  if (!mainWindow || !mainWindow.isVisible() || !mainWindow.isFocused() || !viewing) return false;
  return viewing === about;
}

/*
  Something a person did carries `sender` (the website's lib/push.ts): their
  name leads, what they did sits beneath as the subtitle, and their photo is
  the notification's picture — WhatsApp's and Messages' look, as far as macOS
  lets an app go (the CreatorHive icon stays on the left). The photo is a
  small PNG from /api/push/avatar, fetched once per URL; slow or missing,
  the notification shows without it rather than waiting.
*/
const avatarImages = new Map();

async function senderImage(url) {
  if (typeof url !== "string" || !url.startsWith(ORIGIN)) return null;
  if (avatarImages.has(url)) return avatarImages.get(url);
  try {
    // A dropped connection gets one quick second try; a timeout doesn't (the banner has waited enough).
    const get = () => fetch(url, { signal: AbortSignal.timeout(2500) });
    const response = await get().catch(async (error) => {
      if (!transient(error) || error?.name === "TimeoutError") throw error;
      await new Promise((resolve) => setTimeout(resolve, 250));
      return fetch(url, { signal: AbortSignal.timeout(1500) });
    });
    if (!response.ok) return null;
    const image = nativeImage.createFromBuffer(Buffer.from(await response.arrayBuffer()));
    if (image.isEmpty()) return null;
    if (avatarImages.size > 200) avatarImages.clear();
    avatarImages.set(url, image);
    return image;
  } catch {
    return null;
  }
}

/*
  Live popups (renderer/src/shell/LivePopups.tsx): the card in the top right of
  the main window when something happens while CreatorHive is open. The same
  switches as a notification — Notifications on, not paused — and never on
  the lock screen, which would show who and what.
*/
const popupsShowing = () => Boolean(
  settings.notifications && !notificationsPaused() && !locked
  && mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && !mainWindow.isMinimized(),
);

function showPopup(popup) {
  if (!popup || typeof popup.id !== "string" || !popupsShowing()) return;
  send("popup:show", popup);
}

/*
  A push that is only true until a moment carries `expiresAt` (the website's
  lib/push/lifetime.ts): an event reminder, "starts in 10 minutes", expires
  when the event starts. One that reaches the Mac after that — it was asleep,
  or offline, and the connection caught up on wake — is not shown, and one on
  screen is taken away when the moment passes (on wake, if it passed asleep).
*/
function expiresInMs(payload) {
  if (typeof payload?.expiresAt !== "string") return null;
  const at = Date.parse(payload.expiresAt);
  return Number.isNaN(at) ? null : at - Date.now();
}

function showNotification(payload) {
  if (!payload || typeof payload.title !== "string") return;
  const expiresIn = expiresInMs(payload);
  if (expiresIn !== null && expiresIn <= 0) {
    debug("notification skipped: expired", payload.title);
    if (payload.tag) shownByTag.get(payload.tag)?.close();
    return;
  }
  const sender = payload.sender && typeof payload.sender.name === "string" ? payload.sender : null;
  if (sender && !locked && !payload.senderImageTried) {
    void senderImage(sender.avatar).then((image) => showNotification({ ...payload, senderImageTried: true, senderImage: image }));
    return;
  }
  if (!settings.notifications || notificationsPaused() || isViewing(payload)) {
    debug("notification skipped", payload.title);
    return;
  }
  // CreatorHive is in front: its popup says this, so no banner as well. In the background, the banner as always.
  if (payload.popup === true && popupsShowing() && mainWindow.isFocused()) {
    debug("notification shown as a popup", payload.title);
    return;
  }
  if (!Notification.isSupported()) return;

  // A DM (or a mention in a channel) can be answered from the banner, as in Messages.
  const data = payload.data ?? {};
  const replyTarget = typeof data.conversationId === "string" ? { kind: "dms", id: data.conversationId }
    : typeof data.channelId === "string" && /mention|thread|reply/.test(String(data.type ?? "")) ? { kind: "channels", id: data.channelId, parent: data.parentMessageId ?? data.threadId ?? null }
    : null;
  // Locked with Touch ID: say something arrived, not who or what, and no Reply (as iPhone does with previews hidden).
  const hidden = locked;
  const person = sender && !hidden;
  const notification = new Notification({
    title: hidden ? (IS_PREVIEW ? "CreatorHive Preview" : "CreatorHive") : person ? sender.name : payload.title,
    ...(person && typeof payload.subtitle === "string" && payload.subtitle ? { subtitle: payload.subtitle } : {}),
    ...(person && payload.senderImage ? { icon: payload.senderImage } : {}),
    // One stack per conversation, post or thread in Notification Center, as on iPhone.
    ...(typeof data.threadKey === "string" ? { groupId: data.threadKey } : payload.tag ? { groupId: payload.tag } : {}),
    body: hidden ? (data.conversationId || data.channelId ? "New message" : "New notification") : typeof payload.body === "string" ? payload.body : "",
    hasReply: Boolean(replyTarget) && !hidden,
    replyPlaceholder: "Reply…",
    silent: settings.sound === "none",
    // The honey chime is macOS's Glass until the app ships its own sound.
    sound: settings.sound === "honey" ? "Glass" : undefined,
  });
  notification.on("click", () => openPath(payload.url));
  notification.on("reply", (_event, reply) => {
    if (!replyTarget || typeof reply !== "string" || !reply.trim()) return;
    // The banner came before the lock: nothing is sent until CreatorHive is unlocked.
    if (locked) return void new Notification({ title: "Your reply wasn't sent", body: "Unlock CreatorHive to reply." }).show();
    void site.apiRequest({
      method: "POST",
      path: `/api/${replyTarget.kind}/${replyTarget.id}/messages`,
      body: { body: reply, clientMutationId: require("node:crypto").randomUUID(), ...(replyTarget.parent ? { parentMessageId: replyTarget.parent } : {}) },
    }).then((result) => {
      if (!result.ok) new Notification({ title: "Your reply wasn't sent", body: "Open CreatorHive to try again." }).show();
      else void site.apiRequest({ method: "POST", path: "/api/messages/read", body: replyTarget.kind === "dms" ? { conversationId: replyTarget.id } : { channelId: replyTarget.id } }).then(refreshBadgeSoon);
    });
  });
  notification.on("close", () => {
    if (payload.tag && shownByTag.get(payload.tag) === notification) shownByTag.delete(payload.tag);
  });
  // macOS refused it (an image it couldn't attach, say): show it again without the photo.
  if (person && payload.senderImage) {
    notification.on("failed", (_event, error) => {
      debug("notification with photo failed, showing without", error);
      showNotification({ ...payload, senderImage: null });
    });
  }
  // A tag replaces the earlier notification for the same thing, as on iPhone.
  if (payload.tag) {
    shownByTag.get(payload.tag)?.close();
    shownByTag.set(payload.tag, notification);
  }
  notification.show();
  if (expiresIn !== null) setTimeout(() => notification.close(), Math.min(expiresIn, 24 * 60 * 60 * 1000)).unref?.();
  // Like Slack: one bounce of the Dock icon, when CreatorHive isn't the app in front.
  if (IS_MAC && settings.bounceDock && !BrowserWindow.getFocusedWindow()) app.dock?.bounce("informational");
}

function configureRealtime() {
  realtime.on("message", (message) => {
    if (message.channel.startsWith("user:")) {
      if (message.name === DESKTOP_NOTIFICATION_EVENT) showNotification(message.data);
      if (message.name === LIVE_POPUP_EVENT) showPopup(message.data);
      // Every signal on this channel can move the unread count.
      refreshBadgeSoon();
    }
    broadcast("realtime:message", message);
  });
  realtime.on("state", (state) => broadcast("realtime:state", state));
  realtime.on("connected", () => void refreshBadge());
  realtime.on("signedOut", () => setSignedIn(false));
}

/* ---------- Badge ---------- */

let badgeTimer = null;

function refreshBadgeSoon() {
  clearTimeout(badgeTimer);
  badgeTimer = setTimeout(() => void refreshBadge(), 750);
}

async function refreshBadge() {
  if (!signedIn) return;
  const result = await site.apiRequest({ path: "/api/notifications/badge" });
  if (result.signedOut) return setSignedIn(false);
  if (result.ok && Number.isFinite(result.data?.badge)) setUnread(result.data.badge);
}

function setUnread(count) {
  unread = Math.max(0, Math.floor(count));
  app.setBadgeCount(settings.badge === "off" ? 0 : unread);
  updateTray();
}

function scheduleBadgePoll() {
  // The window is only destroyed while the app quits; stop polling then
  // instead of touching it ("Object has been destroyed", bug c73aeecd).
  if (mainWindow?.isDestroyed()) return;
  const focused = mainWindow?.isVisible() && mainWindow.isFocused();
  setTimeout(() => {
    void refreshBadge();
    scheduleBadgePoll();
  }, focused ? BADGE_POLL_FOCUSED_MS : BADGE_POLL_HIDDEN_MS);
}

/* ---------- Menu bar icon ---------- */

function trayImage() {
  const name = unread > 0 ? "trayUnreadTemplate.png" : "trayTemplate.png";
  const image = nativeImage.createFromPath(path.join(__dirname, "..", "..", "assets", name));
  image.setTemplateImage(true);
  return image;
}

function updateTray() {
  if (!tray) return;
  const appName = IS_PREVIEW ? "CreatorHive Preview" : "CreatorHive";
  tray.setImage(trayImage());
  tray.setToolTip(unread > 0 ? `${appName} — ${unread} unread` : appName);

  const loginItem = app.getLoginItemSettings();
  const paused = notificationsPaused();
  const template = [
    { label: `Open ${appName}`, click: showWindow },
    {
      label: unread > 0 ? `Unread: ${unread}` : "No unread messages",
      enabled: unread > 0 && signedIn,
      click: () => command("go:dms"),
    },
    { type: "separator" },
    { label: "New message", enabled: signedIn, click: () => command("new-message") },
    // The community feed itself, from wherever the window was.
    { label: "CreatorHive community", enabled: signedIn, click: () => openPath("/") },
    ...(heySocialAccess ? [{ label: "Hey Social Inc.", click: () => command("workspace:hs") }] : []),
    { type: "separator" },
    {
      label: "Open at login",
      type: "checkbox",
      checked: loginItem.openAtLogin,
      click: (item) => {
        app.setLoginItemSettings({ openAtLogin: item.checked });
        updateTray();
      },
    },
    {
      label: "Show notifications",
      type: "checkbox",
      checked: settings.notifications,
      click: (item) => {
        settings.notifications = item.checked;
        saveSettings();
        updateTray();
      },
    },
    {
      label: paused ? "Resume notifications" : "Pause notifications for 1 hour",
      enabled: settings.notifications,
      click: () => {
        settings.pausedUntil = paused ? 0 : Date.now() + PAUSE_MS;
        saveSettings();
        updateTray();
        if (!paused) setTimeout(updateTray, PAUSE_MS + 1000);
      },
    },
    { type: "separator" },
    updateReady
      ? { label: "Restart to Update", sublabel: `Version ${updateReady} is ready`, click: installUpdate }
      : updateFailed
        ? { label: `Download CreatorHive ${updateFailed}…`, sublabel: `Version ${app.getVersion()}`, click: downloadUpdateByHand }
        : { label: "Check for updates…", sublabel: `Version ${app.getVersion()}`, click: () => void checkForUpdates(true) },
    { label: `Quit ${appName}`, accelerator: "CommandOrControl+Q", click: () => app.quit() },
  ];
  tray.setContextMenu(Menu.buildFromTemplate(template));
}

function createTray() {
  tray = new Tray(trayImage());
  updateTray();
}

/* ---------- App menu ---------- */

function createAppMenu() {
  const go = (label, accelerator, id, enabled = signedIn) => ({ label, accelerator, enabled, click: () => command(id) });
  const template = [
    ...(IS_MAC ? [{
      label: app.name,
      submenu: [
        { role: "about" },
        updateReady
          ? { label: "Restart to Update", click: installUpdate }
          : updateFailed
            ? { label: `Download CreatorHive ${updateFailed}…`, click: downloadUpdateByHand }
            : { label: "Check for Updates…", click: () => void checkForUpdates(true) },
        { type: "separator" },
        { label: "Settings…", accelerator: "CommandOrControl+,", enabled: signedIn, click: () => command("settings") },
        { type: "separator" },
        { role: "services" },
        { type: "separator" },
        { role: "hide" },
        { role: "hideOthers" },
        { role: "unhide" },
        { type: "separator" },
        { label: "Sign Out", enabled: signedIn, click: () => command("sign-out") },
        { role: "quit" },
      ],
    }] : []),
    {
      label: "File",
      submenu: [
        go("New Message", "CommandOrControl+N", "new-message"),
        go("New Post", "Shift+CommandOrControl+N", "new-post"),
        { type: "separator" },
        go("Open in New Window", "Shift+CommandOrControl+O", "popout", signedIn && Boolean(viewing)),
        { type: "separator" },
        go("New Deal", "Alt+CommandOrControl+N", "new-deal"),
        go("Export Deals…", "Shift+CommandOrControl+E", "export"),
        { type: "separator" },
        { role: "close" },
      ],
    },
    { role: "editMenu" },
    {
      label: "View",
      submenu: [
        go("Toggle Sidebar", "Shift+CommandOrControl+D", "toggle-sidebar"),
        { type: "separator" },
        ...(app.isPackaged ? [] : [{ role: "reload" }, { role: "toggleDevTools" }, { type: "separator" }]),
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    {
      label: "Go",
      submenu: [
        go("Back", "CommandOrControl+[", "back"),
        go("Forward", "CommandOrControl+]", "forward"),
        { type: "separator" },
        go("Search…", "CommandOrControl+K", "quick-open"),
        { type: "separator" },
        go("Home", "CommandOrControl+1", "go:home"),
        go("DMs", "CommandOrControl+2", "go:dms"),
        go("Hub", "CommandOrControl+3", "go:hub"),
        go("Learn", "CommandOrControl+4", "go:learn"),
        go("Activity", "CommandOrControl+5", "go:activity"),
        { type: "separator" },
        go("CreatorHive", "Control+CommandOrControl+1", "workspace:ch"),
        // Students never see the team's workspace, not even greyed out.
        ...(heySocialAccess ? [go("Hey Social Inc.", "Control+CommandOrControl+2", "workspace:hs")] : []),
      ],
    },
    { role: "windowMenu" },
    {
      role: "help",
      submenu: [
        go("Keyboard Shortcuts", "CommandOrControl+/", "shortcuts", true),
        { label: "CreatorHive Support", click: () => openExternally(`${ORIGIN}/support`) },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/* ---------- Updates ---------- */

/*
  Admin → Bugs 0c2e2820 (Nov 26, a team member on 2.0.66): "Update didn't
  install: still 2.0.66 after installing 2.0.67", from a writable app in
  /Applications. Its own logs stay on that Mac, so the exact cause there
  isn't known; two things that produce exactly that report were wrong:

    - "Update ready" came too early. electron-updater says an update is
      downloaded as soon as its own download finishes, but Squirrel (which
      does the install) then fetches that zip, unpacks it and checks its
      signature: seconds on a fast Mac, longer on a slow one. Quitting in that
      gap installs nothing, yet the app had already noted "installing 2.0.67",
      so the next launch reported a failed install. (Reproduced with 2.0.66:
      quit right after the banner, still 2.0.66.) Now an update counts as
      ready only once Squirrel says it has staged it.
    - Once one update was ready, the app stopped checking. Left open from
      2.0.67's release until after 2.0.69's, it still offered 2.0.67. Now it
      keeps checking, and a newer release replaces the one that's ready.

  A failed install is tried once more before the app gives up on that version
  and offers the download; each failure is reported with the end of
  Squirrel's own log (ShipIt), so the reason is in Admin → Bugs.
*/
const MAX_INSTALL_ATTEMPTS = 2;
const shipItLog = () => path.join(app.getPath("home"), "Library", "Caches", "com.creatorhive.desktop.ShipIt", "ShipIt_stderr.log");

let updatePreparing = null; // downloaded by electron-updater, not yet staged by Squirrel
let installRemembered = false;
let finishing = null; // { record, timer }: this launch cut an install short and is finishing it (startFinishingInstall)
const FINISH_INSTALL_TIMEOUT_MS = 90 * 1000;

/*
  Squirrel has staged `version`: from now, Restart (or quitting) installs it.
  Remembered here, not only announced: a window that wasn't showing the
  workspace at that moment (sign-in, the lock, a reload) asks for it when it
  loads, and the menus offer the restart.
*/
function markUpdateReady(version) {
  // Only a version newer than this one is an update (see updates.js).
  if (!updates.isNewer(version, app.getVersion())) {
    updateLog.warn(`downloaded ${version} is not newer than ${app.getVersion()}; not offered`);
    return;
  }
  // Installing this one already failed for good: don't offer a restart that brings the same app back.
  if (updateFailed && updates.compare(version, updateFailed) <= 0) {
    updateLog.warn(`${version} downloaded again, but installing it failed before; offering the download instead`);
    return;
  }
  updateLog.info(`${version} is staged and ready to install`);
  updateReady = version;
  if (finishing && !updates.isNewer(finishing.record.version, version)) {
    clearTimeout(finishing.timer);
    finishing = null;
    updateLog.info(`finishing the install: restarting into ${version}`);
    installUpdate();
    return;
  }
  updateTray();
  createAppMenu();
  updateLog.info(`telling the window: ${mainWindow && !mainWindow.isDestroyed() ? (mainWindow.webContents.isLoading() ? "loading" : "loaded") : "no window"}`);
  send("update:ready", version);
}
ipcMain.handle("update:status", () => {
  updateLog.info(`window asked for the update status: ${updateReady ?? "none ready"}`);
  return updateReady;
});
ipcMain.on("update:banner-shown", (_event, version) => updateLog.info(`banner shown for ${String(version).slice(0, 40)}`));

/*
  Opened while the last install was still being put in place, which cancels
  it (updates.js, bug 3a86769a): instead of reporting a failure and offering
  the same restart later, stage it again now, with the window kept hidden,
  and restart into it (not when ShipIt logged a real failure: that's
  reported as before). Decided before the window is made. Anything that goes
  wrong (an error, nothing staged within FINISH_INSTALL_TIMEOUT_MS) shows the
  window and falls back to checkLastInstall, which reports it as before.
*/
function startFinishingInstall() {
  if (!IS_MAC || !app.isPackaged || !inApplications()) return false;
  const record = installRecord.read();
  const shipIt = record ? updates.shipItSince(updates.logTail(shipItLog()), record.at) : null;
  if (!updates.interruptedInstall(record, app.getVersion(), Date.now(), shipIt)) return false;
  const seconds = Math.round((Date.now() - Date.parse(record.at)) / 1000);
  updateLog.warn(`opened ${seconds}s after starting to install ${record.version}, before it was in place (still ${app.getVersion()}): finishing it`);
  // The cut-short attempt doesn't count; `finishes` keeps this to MAX_FINISHES per version.
  const finishes = (record.finishes ?? 0) + 1;
  installRecord.write({ ...record, attempts: (record.attempts ?? 1) - 1, finishes });
  finishing = { record: { ...record, finishes }, timer: setTimeout(() => stopFinishingInstall("timed out"), FINISH_INSTALL_TIMEOUT_MS) };
  return true;
}

function stopFinishingInstall(reason) {
  if (!finishing) return;
  clearTimeout(finishing.timer);
  updateLog.warn(`couldn't finish installing ${finishing.record.version}: ${reason}`);
  installRecord.write(finishing.record);
  finishing = null;
  checkLastInstall();
  showWindow();
}

/*
  The last launch's "Restart to Update" (or a quit with one waiting), checked
  now we're running again: still older than what was installed means Squirrel
  staged it but couldn't put it in place. Each failure is reported with
  ShipIt's log. The first time, the update is simply prepared again and
  offered again; after MAX_INSTALL_ATTEMPTS the member is told once and
  offered the download.
*/
function checkLastInstall() {
  const record = installRecord.read();
  const outcome = updates.installOutcome(record, app.getVersion());
  if (outcome === "none") return;
  if (outcome === "installed") {
    updateLog.info(`installed ${app.getVersion()} (was ${record.from})`);
    installRecord.clear();
    return;
  }
  const attempts = Math.max(1, record.attempts ?? 1);
  const givingUp = attempts >= MAX_INSTALL_ATTEMPTS;
  if (givingUp) updateFailed = record.version;
  if (record.reported) return;
  const { bundle, writable } = updates.bundleInfo(app.getPath("exe"));
  const detail = `still ${app.getVersion()} after installing ${record.version} (from ${record.from}); app at ${bundle}, ${writable ? "writable" : "not writable by this user"}`;
  updateLog.error(`install failed (try ${attempts} of ${MAX_INSTALL_ATTEMPTS}): ${detail}`);
  errors.report({
    kind: "error",
    message: `Update didn't install (try ${attempts} of ${MAX_INSTALL_ATTEMPTS}): ${detail}`,
    stack: updates.shipItSince(updates.logTail(shipItLog()), record.at) ?? "ShipIt_stderr.log: none",
    route: "Updates",
  });
  installRecord.write({ ...record, reported: true });
  if (!givingUp) {
    updateLog.info(`preparing ${record.version} (or anything newer) again`);
    return;
  }
  setTimeout(() => {
    void dialog.showMessageBox({
      type: "warning",
      message: `CreatorHive ${record.version} couldn't be installed.`,
      detail: writable
        ? `You're still on ${app.getVersion()}. Download the new version and drag it into Applications, replacing the old one.`
        : `You're still on ${app.getVersion()}: this Mac's user can't replace the app where it is. Download the new version and drag it into Applications (you may be asked for an administrator's password).`,
      buttons: ["Download", "Not Now"],
      defaultId: 0,
      cancelId: 1,
    }).then(({ response }) => { if (response === 0) void shell.openExternal(`${ORIGIN}/download/mac`); });
  }, 2500);
  createAppMenu();
  updateTray();
}

/* Written before installing, so the next launch can tell whether it worked. Once per launch. */
function rememberInstall() {
  if (!updateReady || installRemembered) return;
  installRemembered = true;
  const previous = installRecord.read();
  const same = previous?.version === updateReady;
  const attempts = same ? (previous.attempts ?? 1) + 1 : 1;
  installRecord.write({ version: updateReady, from: app.getVersion(), at: new Date().toISOString(), attempts, ...(same && previous.finishes ? { finishes: previous.finishes } : {}) });
  updateLog.info(`installing ${updateReady} over ${app.getVersion()} (try ${attempts})`);
}

function configureUpdates() {
  if (!app.isPackaged) {
    // Test only, never in the installed app: pretend an update has downloaded.
    if (devEnv("CREATORHIVE_FAKE_UPDATE")) setTimeout(() => markUpdateReady(devEnv("CREATORHIVE_FAKE_UPDATE")), 3000);
    return;
  }
  // The preview follows its own prerelease channel; the real app never sees it.
  if (IS_PREVIEW) {
    autoUpdater.allowPrerelease = true;
    autoUpdater.channel = "preview";
  }
  autoUpdater.logger = updateLog;
  if (!finishing) checkLastInstall();
  // Run from the disk image or Downloads, Squirrel can't replace the app
  // ("Cannot update while running on a read-only volume"): don't look until
  // it's been moved to Applications (offerMoveToApplications below).
  if (!inApplications()) {
    debug("not in Applications; update checks off");
    return;
  }
  // checkForUpdates decides what to download (updates.versionToFetch). Must
  // stay on: it's what hands the download to Squirrel, and installs on Quit.
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on("update-downloaded", (info) => {
    updatePreparing = info.version;
    updateLog.info(`${info.version} downloaded; Squirrel is preparing it`);
  });
  // Squirrel itself (electron's autoUpdater): only now is the update installable.
  nativeUpdater.on("update-downloaded", () => {
    const version = updatePreparing;
    updatePreparing = null;
    downloadingUpdate = false;
    if (version) markUpdateReady(version);
  });
  nativeUpdater.on("error", (error) => {
    const message = error?.message ?? String(error);
    const version = updatePreparing;
    updatePreparing = null;
    downloadingUpdate = false;
    stopFinishingInstall(message);
    if (!version) return;
    // The next regular check prepares it again.
    errors.report({
      kind: "error",
      message: `Update couldn't be prepared: ${version} over ${app.getVersion()}: ${message}`,
      stack: updates.logTail(shipItLog()) ?? "ShipIt_stderr.log: none",
      route: "Updates",
    });
  });
  autoUpdater.on("error", (error) => {
    downloadingUpdate = false;
    updateLog.error(error?.message ?? String(error));
    stopFinishingInstall(error?.message ?? String(error));
  });
  setTimeout(() => void checkForUpdates(false), finishing ? 0 : 10 * 1000);
  setInterval(() => void checkForUpdates(false), UPDATE_CHECK_INTERVAL_MS);
  powerMonitor.on("resume", checkForUpdatesSoon);
}

let lastUpdateCheck = 0;
let downloadingUpdate = false;

/* Waking up or coming back to the window: look again unless we looked recently or a download is under way. */
function checkForUpdatesSoon() {
  if (!app.isPackaged || downloadingUpdate) return;
  if (Date.now() - lastUpdateCheck < UPDATE_RECHECK_AFTER_MS) return;
  void checkForUpdates(false);
}

/*
  Looks even when an update is ready: a release that came out since replaces
  it (the staged one stays installable until the newer one is staged).
*/
async function checkForUpdates(fromMenu, isRetry = false) {
  if (!app.isPackaged) {
    if (fromMenu) void dialog.showMessageBox({ message: "Updates are only checked in the installed app." });
    return;
  }
  if (!inApplications()) {
    if (fromMenu) void offerMoveToApplications({ asked: true });
    return;
  }
  if (!fromMenu && downloadingUpdate) return;
  lastUpdateCheck = Date.now();
  try {
    const result = await autoUpdater.checkForUpdates();
    const latest = result?.updateInfo?.version ?? null;
    const fetch = downloadingUpdate
      ? null
      : updates.versionToFetch(latest, { current: app.getVersion(), ready: updateReady, gaveUp: updateFailed });
    if (fetch) {
      updateLog.info(`latest is ${latest}${updateReady ? ` (${updateReady} is ready)` : ""}; downloading it`);
      downloadingUpdate = true;
      watchDownload(autoUpdater.downloadUpdate(), isRetry);
    } else if (!downloadingUpdate) {
      stopFinishingInstall(`nothing to download (latest ${latest})`);
    }
    if (!fromMenu) return;
    void dialog.showMessageBox({
      message: fetch || downloadingUpdate
        ? `${app.name} ${fetch ?? latest} is downloading. You'll be asked to restart when it's ready.`
        : updateReady
          ? `${app.name} ${updateReady} is ready. Choose Restart to Update to install it.`
          : updateFailed && latest && !updates.isNewer(latest, updateFailed)
            ? `${app.name} ${updateFailed} couldn't be installed here. Download it and drag it into Applications.`
            : `You're on the latest version (${app.getVersion()}).`,
    });
  } catch (error) {
    if (fromMenu) {
      void dialog.showMessageBox({
        type: "warning",
        message: "Couldn't check for updates.",
        detail: "Check your internet connection and try again.",
      });
    }
    console.error("[update] check failed", error?.message ?? error);
    stopFinishingInstall(`check failed: ${error?.message ?? error}`);
    if (!fromMenu && !isRetry) retryUpdateCheckOnce(error);
  }
}

/*
  The download's promise: nothing else catches it, so a download cut off
  mid-way (net::ERR_HTTP2_PROTOCOL_ERROR from GitHub's CDN, Admin → Bugs
  01e98c3e) was an unhandled rejection. The "error" event above already logs
  it; here it's caught, and a dropped connection is tried again once, a
  minute later. Anything else waits for the next regular check.
*/
function watchDownload(downloadPromise, isRetry) {
  if (!downloadPromise || typeof downloadPromise.catch !== "function") return;
  downloadPromise.catch((error) => {
    downloadingUpdate = false;
    console.error("[update] download failed", error?.message ?? error);
    if (!isRetry) retryUpdateCheckOnce(error);
  });
}

let updateRetryTimer = null;

/* One more try after a dropped connection; a retry that fails too waits for the next regular check. */
function retryUpdateCheckOnce(error) {
  if (!transient(error) || updateRetryTimer) return;
  updateRetryTimer = setTimeout(() => {
    updateRetryTimer = null;
    void checkForUpdates(false, true);
  }, UPDATE_RETRY_AFTER_MS);
}

function installUpdate() {
  if (!app.isPackaged) return void console.log("[update] restart to update", updateReady);
  if (!updateReady) return;
  quitting = true;
  rememberInstall();
  autoUpdater.quitAndInstall();
}
ipcMain.on("update:install", installUpdate);

function downloadUpdateByHand() {
  void shell.openExternal(`${ORIGIN}/download/mac`);
}

/* ---------- Applications folder ---------- */

/*
  Admin → Bugs d2d06b4f (2.0.28): opened straight from the disk image or from
  Downloads (where macOS runs it from a read-only copy), the app can never
  update itself. At launch it offers to move itself to Applications and
  relaunch from there. "Not Now" is remembered: it asks again on a launch at
  least MOVE_ASK_AGAIN_MS later, not every time. Check for Updates asks
  straight away.
*/
const MOVE_ASK_AGAIN_MS = 3 * 24 * 60 * 60 * 1000;

/** /Applications or ~/Applications (Electron checks both). Development and other platforms count as in. */
function inApplications() {
  if (!IS_MAC || !app.isPackaged) return true;
  try {
    return app.isInApplicationsFolder();
  } catch {
    return true;
  }
}

async function offerMoveToApplications({ asked = false } = {}) {
  if (inApplications()) return;
  if (!asked && Date.now() - (settings.moveDeclinedAt || 0) < MOVE_ASK_AGAIN_MS) return;
  const parent = mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() ? mainWindow : undefined;
  const options = {
    type: "info",
    message: `Move ${app.name} to your Applications folder so it can update automatically`,
    detail: `${app.name} is running from ${app.getAppPath().includes("/Volumes/") ? "the disk image" : "outside Applications"}, so it can't install new versions. It will move itself and reopen; you stay signed in.`,
    buttons: ["Move to Applications", "Not Now"],
    defaultId: 0,
    cancelId: 1,
  };
  const { response } = await (parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options));
  if (response !== 0) {
    settings.moveDeclinedAt = Date.now();
    saveSettings();
    return;
  }
  try {
    // Moves the app (replacing an older copy already in Applications), then quits and relaunches from there.
    quitting = true;
    if (!app.moveToApplicationsFolder({ conflictHandler: () => true })) quitting = false;
  } catch (error) {
    quitting = false;
    console.error("[move] failed", error?.message ?? error);
    void dialog.showMessageBox({
      type: "warning",
      message: `Couldn't move ${app.name} to Applications.`,
      detail: `Quit ${app.name}, then drag it from the disk image or Downloads into the Applications folder in Finder and open it from there.`,
    });
  }
}

/* ---------- Text menu ---------- */

/*
  The Mac's own right-click menu for text, in the main window and every
  pop-out: spelling, Look Up, Cut, Copy, Paste. The interface's own menus
  (on a message, a channel) cancel the page's contextmenu, so this never
  shows over them.
*/
function textMenu(contents, params) {
  const { isEditable, selectionText, misspelledWord, dictionarySuggestions, editFlags, linkURL } = params;
  const selected = selectionText.trim();
  if (!isEditable && !selected && !/^(https?|mailto):/.test(linkURL)) return;
  const template = [];
  if (isEditable && misspelledWord) {
    for (const suggestion of dictionarySuggestions.slice(0, 5)) {
      template.push({ label: suggestion, click: () => contents.replaceMisspelling(suggestion) });
    }
    if (dictionarySuggestions.length === 0) template.push({ label: "No Guesses Found", enabled: false });
    template.push(
      { label: "Learn Spelling", click: () => contents.session.addWordToSpellCheckerDictionary(misspelledWord) },
      { type: "separator" },
    );
  }
  if (selected && IS_MAC) {
    template.push(
      { label: `Look Up “${selected.length > 24 ? `${selected.slice(0, 24)}…` : selected}”`, click: () => contents.showDefinitionForSelection() },
      { type: "separator" },
    );
  }
  if (/^(https?|mailto):/.test(linkURL)) {
    template.push({ label: "Copy Link", click: () => clipboard.writeText(linkURL) }, { type: "separator" });
  }
  if (isEditable) template.push({ role: "cut", enabled: editFlags.canCut });
  if (isEditable || selected) template.push({ role: "copy", enabled: editFlags.canCopy });
  if (isEditable) template.push({ role: "paste", enabled: editFlags.canPaste }, { type: "separator" }, { role: "selectAll", enabled: editFlags.canSelectAll });
  if (template.at(-1)?.type === "separator") template.pop();
  Menu.buildFromTemplate(template).popup({ window: BrowserWindow.fromWebContents(contents) ?? undefined });
}

app.on("web-contents-created", (_event, contents) => {
  contents.on("context-menu", (_e, params) => textMenu(contents, params));
});

/* ---------- Lifecycle ---------- */

app.on("second-instance", (_event, argv) => {
  const link = links.fromArgv(argv);
  if (link) links.receive(link);
  showWindow();
});
app.on("activate", showWindow);
app.on("before-quit", () => {
  quitting = true;
  // autoInstallOnAppQuit installs a waiting update now.
  if (app.isPackaged && updateReady) rememberInstall();
  realtime.stop();
});
// Closing the window never quits; only Quit does.
app.on("window-all-closed", () => {});

/*
  What a page may ask the Mac for. Electron grants every request unless told
  otherwise, so an embedded page (a lesson's video, a link preview) could ask
  for the microphone or the screen and get it with no prompt. Only the app's
  own interface — the bundle on disk, or Vite's server when developing — gets
  the camera, microphone, screen, clipboard and notifications; anything
  embedded may only go fullscreen (lesson videos); the rest is refused.
*/
const OWN_PERMISSIONS = new Set([
  "media", "display-capture", "clipboard-sanitized-write", "clipboard-read",
  "notifications", "fullscreen", "speaker-selection",
]);

function isOwnInterface(url) {
  if (!url) return false;
  if (url.startsWith("file://")) return true;
  if (!RENDERER_URL) return false;
  try {
    return new URL(url).origin === new URL(RENDERER_URL).origin;
  } catch {
    return false;
  }
}

function permitted(permission, requestingUrl) {
  if (isOwnInterface(requestingUrl)) return OWN_PERMISSIONS.has(permission);
  return permission === "fullscreen";
}

function configurePermissions() {
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    const allowed = permitted(permission, details?.requestingUrl ?? contents?.getURL());
    if (!allowed) debug("permission refused", permission, details?.requestingUrl);
    callback(allowed);
  });
  session.defaultSession.setPermissionCheckHandler((_contents, permission, requestingOrigin, details) =>
    permitted(permission, details?.requestingUrl ?? requestingOrigin));
}

app.whenReady().then(async () => {
  loadSettings();
  applyLook();
  media.handle();
  configurePermissions();
  // Huddle screen sharing: the Mac's own picker where it has one, else the main screen.
  session.defaultSession.setDisplayMediaRequestHandler((_request, callback) => {
    desktopCapturer.getSources({ types: ["screen", "window"] }).then((sources) => {
      callback({ video: sources.find((s) => s.id.startsWith("screen:")) ?? sources[0], audio: "loopback" });
    }).catch(() => callback({}));
  }, { useSystemPicker: true });
  // YouTube refuses to play embeds without a Referer; the lesson player sends the site's.
  session.defaultSession.webRequest.onBeforeSendHeaders({ urls: ["https://www.youtube.com/*", "https://www.youtube-nocookie.com/*"] }, (details, callback) => {
    callback({ requestHeaders: { ...details.requestHeaders, Referer: `${ORIGIN}/` } });
  });
  site.configureUserAgent();
  // The website's "Open your invite" opens this app (links.js). A packaged app
  // registers its scheme through Info.plist too; this also covers a copy that
  // was moved after its first launch.
  if (app.isPackaged) app.setAsDefaultProtocolClient(links.scheme);
  configureIpc();
  configureRealtime();
  createAppMenu();
  createTray();

  const openedAtLogin = app.getLoginItemSettings().wasOpenedAtLogin;
  // Opened while an update was still installing: no window, finish it first.
  const finishingInstall = startFinishingInstall();
  createWindow({ show: !openedAtLogin && !finishingInstall });
  windowHasStarted();
  // Signed in from before (or from 1.x)? Start listening even with the window hidden.
  const user = await site.getSession();
  if (user) setSignedIn(true);
  scheduleBadgePoll();
  configureUpdates();
  // After the window, so the question appears over it.
  setTimeout(() => void offerMoveToApplications(), 1500);

  lockIfNeeded();
  powerMonitor.on("lock-screen", lockIfNeeded);
  powerMonitor.on("suspend", lockIfNeeded);
  // After sleep the socket is stale; reconnect and correct the count.
  powerMonitor.on("resume", () => {
    realtime.reconnect();
    refreshBadgeSoon();
  });
});
