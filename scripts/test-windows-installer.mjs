// Installs the Windows app silently, checks that it opens the live sign-in
// page, saves a screenshot, then uninstalls it. Runs on Windows only and is
// meant for the build server: it changes the installed programs.
// Usage: node scripts/test-windows-installer.mjs <installer.exe>
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const APP_ORIGIN = "https://int-messager.onrender.com";
const APP_EXE = "Int Messager.exe";
const DEBUG_PORT = 9333;
const PAGE_TIMEOUT_MS = 180_000; // The free Render server can take a minute to wake.

const installer = path.resolve(process.argv[2]);

async function waitFor(what, check, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await sleep(1000);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

function findInstallFolder() {
  const programs = path.join(process.env.LOCALAPPDATA, "Programs");
  const parents = [programs, process.env.ProgramFiles].filter((folder) => existsSync(folder));
  return parents
    .flatMap((parent) => readdirSync(parent).map((name) => path.join(parent, name)))
    .find((folder) => existsSync(path.join(folder, APP_EXE)));
}

async function connect(webSocketUrl) {
  const socket = new WebSocket(webSocketUrl);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  let lastId = 0;
  const pending = new Map();
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    pending.get(message.id)?.(message.result);
    pending.delete(message.id);
  };
  const send = (method, params = {}) =>
    new Promise((resolve) => {
      pending.set(++lastId, resolve);
      socket.send(JSON.stringify({ id: lastId, method, params }));
    });
  return { send, close: () => socket.close() };
}

console.log("Installing");
const install = spawnSync(installer, ["/S"], { stdio: "inherit" });
assert.equal(install.status, 0, "the installer failed");
const folder = findInstallFolder();
assert.ok(folder, "the installed app was not found");
console.log(`Installed in ${folder}`);

const app = spawn(path.join(folder, APP_EXE), [`--remote-debugging-port=${DEBUG_PORT}`], { stdio: "inherit" });
try {
  const page = await waitFor(
    "the app to open the live site",
    async () => {
      const response = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`).catch(() => null);
      const targets = response ? await response.json() : [];
      return targets.find(({ type, url }) => type === "page" && url.startsWith(APP_ORIGIN));
    },
    PAGE_TIMEOUT_MS
  );
  const { send, close } = await connect(page.webSocketDebuggerUrl);
  const evaluate = async (expression) =>
    (await send("Runtime.evaluate", { expression, returnByValue: true })).result.value;

  await waitFor("the sign-in form", () => evaluate(`Boolean(document.querySelector("input[type=password]"))`), 60_000);
  assert.equal(await evaluate("window.desktopApp?.isDesktop"), true, "the preload script did not run");
  await sleep(1000);
  const { data } = await send("Page.captureScreenshot");
  writeFileSync(path.join(path.dirname(installer), "screenshot.png"), Buffer.from(data, "base64"));
  console.log(`Opened "${await evaluate("document.title")}" and found the sign-in form`);
  close();
} finally {
  spawnSync("taskkill", ["/pid", String(app.pid), "/t", "/f"], { stdio: "inherit" });
}

console.log("Uninstalling");
spawnSync(path.join(folder, "Uninstall Int Messager.exe"), ["/S"], { stdio: "inherit" });
await waitFor("the uninstaller to remove the app", () => !existsSync(path.join(folder, APP_EXE)), 60_000);
console.log("Installer test passed");
