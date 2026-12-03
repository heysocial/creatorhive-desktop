"use strict";

/*
  The bookkeeping around updates that electron-updater doesn't do: whether a
  version is really newer than this one, whether the last "Restart to Update"
  actually installed, and a log of it all on this Mac.

  Why (Nov 23, Mykel on "2.0.63"): the "Update ready" banner showed on every
  launch. The banner's version is the one *downloaded*, not the one running,
  and nothing checked that installing it had worked: when Squirrel can't
  replace the app (it isn't writable by this user, or a second, older copy is
  the one being opened) the same old app comes back, downloads the same zip
  again (it's cached, so in seconds) and offers the same restart, forever.
  Nothing reached Admin → Bugs, and the updater only logged to a console
  nobody sees.

  Now:
    - a version is offered only when it's newer than app.getVersion();
    - before installing, the version being installed is written down; at the
      next launch, still being older than it means the install failed: that is
      reported once (with where the app is and whether it's writable), and
      instead of a Restart that can't work the app offers the download;
    - electron-updater's own log goes to ~/Library/Logs/CreatorHive/updates.log.
*/

const fs = require("fs");
const path = require("path");

const LOG_MAX_BYTES = 512 * 1024;

/** [major, minor, patch, prerelease|null], or null for something that isn't a version. */
function parse(version) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(String(version ?? "").trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3]), match[4] ?? null];
}

/** semver order: < 0, 0 or > 0. A prerelease sorts before its release. Null when either isn't a version. */
function compare(a, b) {
  const x = parse(a);
  const y = parse(b);
  if (!x || !y) return null;
  for (let i = 0; i < 3; i += 1) if (x[i] !== y[i]) return x[i] - y[i];
  if (x[3] === y[3]) return 0;
  if (x[3] === null) return 1;
  if (y[3] === null) return -1;
  const xs = x[3].split(".");
  const ys = y[3].split(".");
  for (let i = 0; i < Math.max(xs.length, ys.length); i += 1) {
    if (xs[i] === undefined) return -1;
    if (ys[i] === undefined) return 1;
    const xn = /^\d+$/.test(xs[i]);
    const yn = /^\d+$/.test(ys[i]);
    if (xn && yn && Number(xs[i]) !== Number(ys[i])) return Number(xs[i]) - Number(ys[i]);
    if (xn !== yn) return xn ? -1 : 1;
    if (xs[i] !== ys[i]) return xs[i] < ys[i] ? -1 : 1;
  }
  return 0;
}

/** Strictly newer than `current`. Anything unreadable is not newer. */
function isNewer(candidate, current) {
  const order = compare(candidate, current);
  return order !== null && order > 0;
}

/*
  What the last launch tried to install, kept in userData/update-install.json:
  { version, from, at, attempts, reported? }. Written just before
  quitAndInstall (or before a quit with an update waiting, which installs it
  too), and only once Squirrel has staged the update.
*/
function createInstallRecord(file) {
  const read = () => {
    try {
      const value = JSON.parse(fs.readFileSync(file, "utf8"));
      return value && typeof value.version === "string" ? value : null;
    } catch {
      return null;
    }
  };
  const write = (value) => {
    try {
      fs.writeFileSync(file, JSON.stringify(value));
    } catch {
      // Not being able to remember only means a failed install isn't noticed.
    }
  };
  const clear = () => {
    try {
      fs.rmSync(file, { force: true });
    } catch {
      // As above.
    }
  };
  return { read, write, clear };
}

/**
 * At launch: what became of the last install.
 *   "none"      nothing was being installed;
 *   "installed" this is that version or newer (record cleared);
 *   "failed"    still older than it: the install didn't take.
 */
function installOutcome(record, currentVersion) {
  if (!record?.version) return "none";
  return isNewer(record.version, currentVersion) ? "failed" : "installed";
}

/*
  Admin → Bugs 3a86769a (Dec 3, Mykel on 2.0.80, Kiely on 2.0.77): "still
  2.0.80 after installing 2.0.81". ShipIt's own log on Mykel's Mac:

    13:14:25.973 Beginning installation            (2.0.80 had quit)
    13:14:27.866 Aborting update attempt because there are 1 running
                 instances of the target app
    13:14:27.867 Installation cancelled: App Still Running Error

  and 2.0.80 reported the failure at 13:14:29. Between quitting and the new
  version opening, ShipIt copies and checks the update (about 2 seconds),
  and if the app is opened again in that time (the Dock, Spotlight, a
  notification; closing the window quits when "keep running" is off) it
  cancels the install and leaves the old version running. The "Installation
  completed successfully" in the report was that morning's install, still in
  the log's tail.

  Opened like that, the app now finishes the install itself: the update is
  still downloaded, so Squirrel stages it again in seconds and the app
  restarts into it. Only shortly after the attempt, at most MAX_FINISHES
  times per version (a member who opened it too soon once may do it again
  while it restarts), and never when ShipIt itself failed to install it.
*/
const FINISH_INSTALL_WITHIN_MS = 10 * 60 * 1000;
const MAX_FINISHES = 2;
const SHIPIT_FAILED = /Installation error|Too many attempts|no longer exists, aborting/;

/**
 * At launch: the last install was cut short by opening the app too soon, and
 * this launch should finish it. `shipItLog`: ShipIt's lines since the attempt.
 */
function interruptedInstall(record, currentVersion, now = Date.now(), shipItLog = null) {
  if (installOutcome(record, currentVersion) !== "failed") return false;
  if (record.reported || (record.finishes ?? 0) >= MAX_FINISHES) return false;
  if (shipItLog && SHIPIT_FAILED.test(shipItLog)) return false;
  const at = Date.parse(record.at);
  return Number.isFinite(at) && now - at >= -60 * 1000 && now - at < FINISH_INSTALL_WITHIN_MS;
}

/**
 * ShipIt's log from `sinceIso` on (its lines carry this Mac's local time), so
 * a report shows what happened to this install, not an older one's success.
 */
function shipItSince(text, sinceIso) {
  if (!text) return null;
  const since = Date.parse(sinceIso);
  if (!Number.isFinite(since)) return text;
  const lines = text.split("\n");
  const start = lines.findIndex((line) => {
    const m = /^(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)(?:\.(\d+))?/.exec(line);
    return m && new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], +(m[7] ?? 0)) >= since - 60 * 1000;
  });
  return start === -1 ? `nothing since ${sinceIso}: ShipIt never started on this install` : lines.slice(start).join("\n");
}

/** A logger electron-updater can use (info/warn/error/debug), appending to `fileOf()`, kept under LOG_MAX_BYTES. */
function fileLogger(fileOf, alsoConsole = true) {
  let ready = false;
  let file = null;
  const write = (level, args) => {
    const line = `${new Date().toISOString()} [${level}] ${args.map((arg) => (arg instanceof Error ? arg.stack || arg.message : typeof arg === "string" ? arg : safeJson(arg))).join(" ")}\n`;
    if (alsoConsole) (level === "error" ? console.error : console.log)("[update]", line.trimEnd());
    try {
      if (!ready) {
        file = typeof fileOf === "function" ? fileOf() : fileOf;
        fs.mkdirSync(path.dirname(file), { recursive: true });
        ready = true;
      }
      const size = fs.existsSync(file) ? fs.statSync(file).size : 0;
      if (size > LOG_MAX_BYTES) fs.renameSync(file, `${file}.1`);
      fs.appendFileSync(file, line);
    } catch {
      // A log we can't write isn't worth breaking updates over.
    }
  };
  return {
    info: (...args) => write("info", args),
    warn: (...args) => write("warn", args),
    error: (...args) => write("error", args),
    debug: (...args) => write("debug", args),
  };
}

function safeJson(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * What checkForUpdates should download, or null. The feed's latest, when it's
 * newer than what's running, than what's already staged (so a release that
 * came out since replaces it, and the same one isn't prepared twice), and
 * than a version whose install was given up on (that one is downloaded by
 * hand).
 */
function versionToFetch(latest, { current, ready = null, gaveUp = null }) {
  if (!isNewer(latest, current)) return null;
  if (ready && !isNewer(latest, ready)) return null;
  if (gaveUp && !isNewer(latest, gaveUp)) return null;
  return latest;
}

/** The last `maxBytes` of a log file (whole lines), or null when there's none. */
function logTail(file, maxBytes = 4000) {
  try {
    const size = fs.statSync(file).size;
    if (!size) return null;
    const start = Math.max(0, size - maxBytes);
    const fd = fs.openSync(file, "r");
    try {
      const buffer = Buffer.alloc(size - start);
      fs.readSync(fd, buffer, 0, buffer.length, start);
      const text = buffer.toString("utf8");
      return start > 0 ? text.slice(text.indexOf("\n") + 1) : text;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** The .app bundle this is running from, and whether this user can replace it (Squirrel needs to). */
function bundleInfo(exePath) {
  const bundle = exePath.includes(".app/") ? exePath.slice(0, exePath.indexOf(".app/") + 4) : exePath;
  let writable = false;
  try {
    fs.accessSync(bundle, fs.constants.W_OK);
    fs.accessSync(path.dirname(bundle), fs.constants.W_OK);
    writable = true;
  } catch {
    writable = false;
  }
  return { bundle, writable };
}

module.exports = { parse, compare, isNewer, versionToFetch, logTail, createInstallRecord, installOutcome, interruptedInstall, shipItSince, fileLogger, bundleInfo };
