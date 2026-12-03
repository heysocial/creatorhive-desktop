"use strict";
// node --test test/
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const updates = require("../src/main/updates");

test("an older Mac (2.0.60 to 2.0.68) is sent straight to the latest", () => {
  for (let patch = 60; patch <= 68; patch += 1) {
    assert.equal(updates.versionToFetch("2.0.70", { current: `2.0.${patch}` }), "2.0.70");
  }
});

test("a release that came out while one was ready replaces it (bug 0c2e2820: 2.0.67 offered with 2.0.69 out)", () => {
  assert.equal(updates.versionToFetch("2.0.69", { current: "2.0.66", ready: "2.0.67" }), "2.0.69");
  assert.equal(updates.versionToFetch("2.0.67", { current: "2.0.66", ready: "2.0.67" }), null);
});

test("nothing to fetch when up to date, or when the feed can't be read", () => {
  assert.equal(updates.versionToFetch("2.0.70", { current: "2.0.70" }), null);
  assert.equal(updates.versionToFetch("2.0.69", { current: "2.0.70" }), null);
  assert.equal(updates.versionToFetch(null, { current: "2.0.66" }), null);
});

test("a version given up on isn't fetched again, a newer one is", () => {
  assert.equal(updates.versionToFetch("2.0.67", { current: "2.0.66", gaveUp: "2.0.67" }), null);
  assert.equal(updates.versionToFetch("2.0.70", { current: "2.0.66", gaveUp: "2.0.67" }), "2.0.70");
});

test("install outcome", () => {
  assert.equal(updates.installOutcome(null, "2.0.66"), "none");
  assert.equal(updates.installOutcome({ version: "2.0.67" }, "2.0.66"), "failed");
  assert.equal(updates.installOutcome({ version: "2.0.67" }, "2.0.67"), "installed");
  assert.equal(updates.installOutcome({ version: "2.0.67" }, "2.0.69"), "installed");
});

test("logTail keeps whole lines from the end", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "updates-test-"));
  const file = path.join(dir, "ShipIt_stderr.log");
  assert.equal(updates.logTail(file), null);
  fs.writeFileSync(file, Array.from({ length: 200 }, (_, i) => `line ${i}`).join("\n") + "\n");
  const tail = updates.logTail(file, 100);
  assert.ok(tail.length <= 100);
  assert.ok(tail.startsWith("line "));
  assert.ok(tail.endsWith("line 199\n"));
  fs.rmSync(dir, { recursive: true, force: true });
});

test("opened again while the install was being put in place (bug 3a86769a): finished, soon after, at most twice", () => {
  const at = "2026-12-03T18:14:25.000Z";
  const now = Date.parse(at) + 4000;
  const record = { version: "2.0.81", from: "2.0.80", at, attempts: 1 };
  assert.equal(updates.interruptedInstall(record, "2.0.80", now), true);
  assert.equal(updates.interruptedInstall(record, "2.0.81", now), false);
  assert.equal(updates.interruptedInstall({ ...record, finishes: 1 }, "2.0.80", now), true);
  assert.equal(updates.interruptedInstall({ ...record, finishes: 2 }, "2.0.80", now), false);
  assert.equal(updates.interruptedInstall({ ...record, reported: true }, "2.0.80", now), false);
  assert.equal(updates.interruptedInstall(record, "2.0.80", Date.parse(at) + 11 * 60 * 1000), false);
  assert.equal(updates.interruptedInstall({ ...record, at: "garbage" }, "2.0.80", now), false);
  assert.equal(updates.interruptedInstall(null, "2.0.80", now), false);
  // Cut short by the app opening: finish it. ShipIt failing by itself: report it instead.
  const cancelled = "Aborting update attempt because there are 1 running instances of the target app\nInstallation cancelled: App Still Running Error";
  assert.equal(updates.interruptedInstall(record, "2.0.80", now, cancelled), true);
  assert.equal(updates.interruptedInstall(record, "2.0.80", now, "Installation error: Error Domain=NSOSStatusErrorDomain Code=-67068"), false);
  assert.equal(updates.interruptedInstall(record, "2.0.80", now, "Too many attempts to install, aborting update"), false);
});

test("a report shows ShipIt's lines for this install only, not an older success", () => {
  const local = (iso) => {
    const d = new Date(iso);
    const p = (n, w = 2) => String(n).padStart(w, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
  };
  const log = [
    `${local("2026-12-03T13:33:30.287Z")} ShipIt[30370:1] Installation completed successfully`,
    `${local("2026-12-03T18:03:49.222Z")} ShipIt[37307:1] Detected this as an install request`,
    `ERROR: Unrecognized attribute string flag '?'`,
    `${local("2026-12-03T18:14:25.973Z")} ShipIt[37307:1] Beginning installation`,
    `${local("2026-12-03T18:14:27.866Z")} ShipIt[37307:1] Aborting update attempt because there are 1 running instances of the target app`,
  ].join("\n");
  const since = updates.shipItSince(log, "2026-12-03T18:14:20.000Z");
  assert.ok(since.startsWith(local("2026-12-03T18:14:25.973Z")));
  assert.ok(since.includes("1 running instances"));
  assert.ok(!since.includes("completed successfully"));
  assert.match(updates.shipItSince(log, "2026-12-04T00:00:00.000Z"), /^nothing since/);
  assert.equal(updates.shipItSince(null, "2026-12-03T18:14:20.000Z"), null);
});
