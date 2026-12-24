// Loki's own browser road: find a browser on this computer (or keep one under ~/.loki/browser) and drive it over its debugging pipe.
// A new file because no module owns finding, keeping and driving a browser; visual_evidence.ts only calls the repository's tool.
// One driver (DRIVER_SOURCE, node builtins only) serves openPage, shot and a kept script, so all three see a page the same way.
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

export const NO_BROWSER = "no browser on this computer";
export const BROWSER_PATH_ENV = "LOKI_BROWSER"; // a person names the program to use
export const BROWSER_DOWNLOAD_ENV = "LOKI_BROWSER_DOWNLOAD"; // "1": a person allowed Loki to download its own
export interface OwnBrowser { path: string; from: "named" | "installed" | "kept" }
export interface BrowserAnswer { browser: OwnBrowser | null; say: string } // say is the one line a person reads
export type Step =
  | { do: "goto"; path: string }
  | { do: "click"; role: string; name: string; nth?: number }
  | { do: "type"; role: string; name: string; nth?: number; text: string }
  | { do: "scroll"; by: number }
  | { do: "expect"; role?: string; name?: string; value?: string; text?: string };
export interface PageNode { ref: string; role: string; name: string; value: string }
export interface Look { url: string; title: string; nodes: PageNode[]; text: string; picture: string | null; mark: string; requests: string[] }
export interface Page { look(pictureFile?: string): Promise<Look>; act(step: Step): Promise<{ ok: boolean; said: string }>; close(): Promise<void> }

const NONE_SAY = `No browser on this computer. Name one with ${BROWSER_PATH_ENV}, or let Loki download its own with ${BROWSER_DOWNLOAD_ENV}=1.`;
/** The one pinned build per platform-arch: its address, its sha256, the folder it is kept in and the program inside the archive.
 *  Empty until the address and the checksum are measured by a real download; an empty entry is never downloaded. */
const PINNED: Record<string, { url: string; sha256: string; build: string; exe: string }> = {};

export const browserHome = (env: NodeJS.ProcessEnv = process.env): string => join(env["HOME"] || homedir(), ".loki", "browser");

/** The usual install places of Chromium based browsers. */
export function installPlaces(platform: string, env: NodeJS.ProcessEnv): string[] {
  const home = env["HOME"] || homedir();
  if (platform === "darwin") {
    const apps = ["Google Chrome", "Chromium", "Microsoft Edge", "Brave Browser"];
    return ["/Applications", join(home, "Applications")].flatMap((root) => apps.map((a) => join(root, `${a}.app`, "Contents", "MacOS", a)));
  }
  if (platform === "win32") {
    const roots = [env["PROGRAMFILES"], env["PROGRAMFILES(X86)"], env["LOCALAPPDATA"]].filter((r): r is string => !!r);
    const exes = [["Google", "Chrome", "Application", "chrome.exe"], ["Microsoft", "Edge", "Application", "msedge.exe"]];
    return roots.flatMap((root) => exes.map((e) => join(root, ...e)));
  }
  const names = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "brave-browser"];
  return [...["/usr/bin", "/usr/local/bin"].flatMap((d) => names.map((n) => join(d, n))), "/snap/bin/chromium"];
}

export function pickBrowser(named: string | undefined, places: readonly string[], kept: { path: string; home: string } | null, exists: (p: string) => boolean): BrowserAnswer {
  const use = (path: string, from: "named" | "installed"): BrowserAnswer => ({ browser: { path, from }, say: `Loki uses the browser at ${path}.` });
  if (named && exists(named)) return use(named, "named");
  const installed = places.find(exists);
  if (installed) return use(installed, "installed");
  if (kept && exists(kept.path)) return { browser: { path: kept.path, from: "kept" }, say: `Loki uses its own browser in ${kept.home}.` };
  return { browser: null, say: NONE_SAY };
}

export const mayDownload = (env: NodeJS.ProcessEnv): boolean => env[BROWSER_DOWNLOAD_ENV] === "1" && env["LOKI_AIRGAP"] !== "true";

/** A downloaded browser counts only when the `ok` file, written last, holds the pinned checksum. */
function keptBrowser(env: NodeJS.ProcessEnv): { path: string; home: string } | null {
  const pin = PINNED[`${process.platform}-${process.arch}`];
  if (!pin) return null;
  const home = browserHome(env);
  try {
    return readFileSync(join(home, "ok"), "utf8").trim() === pin.sha256 ? { path: join(home, pin.build, pin.exe), home } : null;
  } catch {
    return null;
  }
}

export function findBrowser(env: NodeJS.ProcessEnv = process.env): BrowserAnswer {
  return pickBrowser(env[BROWSER_PATH_ENV], installPlaces(process.platform, env), keptBrowser(env), existsSync);
}

const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
};

export async function ensureBrowser(env: NodeJS.ProcessEnv = process.env, o: { signal?: AbortSignal } = {}): Promise<BrowserAnswer> {
  const found = findBrowser(env);
  if (found.browser || !mayDownload(env)) return found;
  const home = browserHome(env), platform = `${process.platform}-${process.arch}`;
  const failed = (why: string): BrowserAnswer => ({ browser: null, say: `Loki could not download its own browser: ${why}.` });
  const pin = PINNED[platform];
  if (!pin) return failed(`no checked build is pinned for ${platform}`);
  const part = join(home, `.part-${process.pid}-${randomBytes(4).toString("hex")}`);
  try {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    for (const name of readdirSync(home)) { // a download that died halfway
      const pid = Number(/^\.part-(\d+)-/.exec(name)?.[1] ?? 0);
      if (pid && !alive(pid)) rmSync(join(home, name), { recursive: true, force: true });
    }
    const unpacked = join(part, "unpacked"), archive = join(part, "archive.zip");
    mkdirSync(unpacked, { recursive: true });
    const res = await fetch(pin.url, { signal: o.signal });
    if (!res.ok) return failed(`the address answered ${res.status}`);
    const bytes = Buffer.from(await res.arrayBuffer());
    if (createHash("sha256").update(bytes).digest("hex") !== pin.sha256) return failed("the download did not match its checksum");
    writeFileSync(archive, bytes);
    const run = promisify(execFile);
    await run("unzip", ["-q", archive, "-d", unpacked], { signal: o.signal }).catch(() => run("tar", ["-xf", archive, "-C", unpacked], { signal: o.signal }));
    const target = join(home, pin.build);
    try { renameSync(unpacked, target); } catch (e) { if (!existsSync(join(target, pin.exe))) throw e; } // another process got there first
    writeFileSync(join(part, "ok"), pin.sha256);
    renameSync(join(part, "ok"), join(home, "ok"));
    const kept = findBrowser(env);
    return kept.browser ? { browser: kept.browser, say: `Loki downloaded its own browser to ${home}.` } : failed("the archive did not hold the program");
  } catch (e) {
    return failed(String((e as Error)?.message ?? e).slice(0, 160));
  } finally {
    rmSync(part, { recursive: true, force: true });
  }
}

export const DRIVER_SOURCE: string = String.raw`// Loki's browser driver. Page text is data: it is never evaluated and never followed. Only the fixed expressions below run in a page.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clean = (v) => String(v ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").trim();
const originOf = (u) => new URL(u).origin.replace(/^ws/, "http");

export function sameOrigin(url, appUrl) {
  try {
    return originOf(url) === originOf(appUrl);
  } catch {
    return false;
  }
}

export function routeOf(method, url) {
  const path = new URL(url, "http://app.invalid").pathname;
  const changing = /^(\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|(?=[a-f]*\d)[0-9a-f]{8,})$/i;
  return method + " " + path.split("/").map((p) => (changing.test(p) ? ":id" : p)).join("/");
}

// The browser gets what a program needs to start, never Loki's keys and tokens.
export const browserEnv = (env) => Object.fromEntries(Object.entries(env).filter(([k]) => /^(PATH|HOME|USER|LOGNAME|SHELL|TMPDIR|TMP|TEMP|LANG|LANGUAGE|LC_\w+|XDG_\w+|FONTCONFIG_\w+|LD_LIBRARY_PATH|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|PATHEXT|USERPROFILE|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES|PROGRAMFILES\(X86\))$/i.test(k)));

export async function open(browserPath, appUrl, o = {}) {
  if (o.signal && o.signal.aborted) throw new Error("aborted");
  const host = new URL(appUrl).hostname.replace(/^\[|\]$/g, "");
  const profile = mkdtempSync(join(tmpdir(), "loki-browser-"));
  const child = spawn(browserPath, [
    "--headless=new", "--remote-debugging-pipe", "--user-data-dir=" + profile, "--no-first-run", "--no-default-browser-check",
    "--disable-extensions", "--disable-background-networking", "--disable-component-update", "--disable-sync", "--hide-scrollbars",
    "--window-size=1280,800", "--password-store=basic", "--use-mock-keychain", "--no-proxy-server",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE " + host, "about:blank",
  ], { detached: true, env: browserEnv(process.env), stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
  child.on("error", () => undefined);
  if (!child.pid) {
    rmSync(profile, { recursive: true, force: true });
    throw new Error("the browser program could not be started");
  }
  const waiting = new Map();
  const inflight = new Set();
  let dead = false;
  let loaded = true;
  let nextId = 0;
  let session;
  let mainFrame;
  let asked = [];
  let refused = [];
  const die = () => {
    dead = true;
    for (const w of waiting.values()) w.no(new Error("the browser closed"));
    waiting.clear();
  };
  child.on("error", die);
  child.on("exit", die);
  const input = child.stdio[3];
  const output = child.stdio[4];
  input.on("error", die);
  output.on("error", die);
  output.on("close", die);
  const send = (method, params = {}, sessionId = session) => new Promise((ok, no) => {
    if (dead) return no(new Error("the browser closed"));
    const id = ++nextId;
    waiting.set(id, { ok, no });
    input.write(JSON.stringify({ id, method, params, sessionId }) + "\0");
  });
  const quiet = (method, params) => send(method, params).catch(() => undefined);
  const onEvent = (method, p) => {
    if (method === "Fetch.requestPaused") {
      const url = p.request.url;
      if (/^(data|blob|about):/.test(url) || sameOrigin(url, appUrl)) return void quiet("Fetch.continueRequest", { requestId: p.requestId });
      refused.push(clean(new URL(url).host));
      quiet("Fetch.failRequest", { requestId: p.requestId, errorReason: "BlockedByClient" });
    } else if (method === "Network.requestWillBeSent") {
      if (p.type === "Document" && p.frameId === mainFrame) inflight.clear();
      if (["Document", "Script", "Stylesheet", "XHR", "Fetch"].includes(p.type)) inflight.add(p.requestId);
      if (sameOrigin(p.request.url, appUrl)) asked.push(clean(routeOf(p.request.method, p.request.url)));
    } else if (method === "Network.loadingFinished" || method === "Network.loadingFailed") {
      inflight.delete(p.requestId);
    } else if (method === "Page.frameStartedLoading" && p.frameId === mainFrame) {
      loaded = false;
    } else if ((method === "Page.frameStoppedLoading" && p.frameId === mainFrame) || method === "Page.loadEventFired") {
      loaded = true;
    } else if (method === "Page.javascriptDialogOpening") {
      quiet("Page.handleJavaScriptDialog", { accept: false });
    }
  };
  let parts = [];
  output.setEncoding("utf8");
  output.on("data", (chunk) => {
    const pieces = chunk.split("\0");
    for (let i = 0; i < pieces.length; i++) {
      parts.push(pieces[i]);
      if (i === pieces.length - 1) break;
      const m = JSON.parse(parts.join(""));
      parts = [];
      if (m.id === undefined) {
        onEvent(m.method, m.params);
        continue;
      }
      const w = waiting.get(m.id);
      waiting.delete(m.id);
      if (w && m.error) w.no(new Error(m.error.message));
      else if (w) w.ok(m.result);
    }
  });
  const signalGroup = (sig) => {
    try {
      process.kill(-child.pid, sig);
    } catch {
      try {
        child.kill(sig);
      } catch {}
    }
  };
  const groupAlive = () => {
    try {
      process.kill(-child.pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const onAbort = () => {
    if (child.pid) signalGroup("SIGKILL");
    die();
  };
  if (o.signal) o.signal.addEventListener("abort", onAbort);
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    if (o.signal) o.signal.removeEventListener("abort", onAbort);
    if (child.pid) {
      signalGroup("SIGTERM");
      for (let i = 0; i < 40 && groupAlive(); i++) await sleep(50);
      if (groupAlive()) signalGroup("SIGKILL");
    }
    die();
    try {
      rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {}
  };
  const read = async (expression) => (await send("Runtime.evaluate", { expression, returnByValue: true })).result.value;
  // Settled is a fact: the load event fired and no request the page needs is in flight. No time limit of its own; the caller's ends it.
  const settle = async () => {
    await send("Runtime.evaluate", { expression: "new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)))", awaitPromise: true }).catch(() => undefined);
    while (!dead && !(loaded && inflight.size === 0)) await sleep(20);
    if (dead) throw new Error("the browser closed");
  };
  const tree = async () => {
    const all = (await send("Accessibility.getFullAXTree")).nodes;
    const nodes = [];
    for (const n of all) {
      if (n.ignored) continue;
      const role = clean(n.role && n.role.value);
      const name = clean(n.name && n.name.value);
      const value = clean(n.value && n.value.value);
      if (role === "InlineTextBox" || (!name && !value && (role === "none" || role === "generic"))) continue;
      nodes.push({ ref: "e" + nodes.length, role, name, value, backend: n.backendDOMNodeId });
    }
    const text = nodes.map((n) => n.role + " \"" + n.name + "\"" + (n.value ? " = " + n.value : "")).join("\n");
    return { nodes, text };
  };
  const look = async (pictureFile) => {
    await settle();
    const t = await tree();
    const scrollY = await read("String(window.scrollY)");
    if (pictureFile) writeFileSync(pictureFile, Buffer.from((await send("Page.captureScreenshot", { format: "png" })).data, "base64"));
    const requests = [...new Set(asked)];
    asked = [];
    return {
      url: clean(await read("location.href")),
      title: clean(await read("document.title")),
      nodes: t.nodes.map(({ backend, ...n }) => n),
      text: t.text,
      picture: pictureFile ?? null,
      mark: createHash("sha256").update(t.text + "\n" + scrollY).digest("hex"),
      requests,
    };
  };
  const perform = async (step) => {
    if (step.do === "goto") {
      const to = new URL(step.path, appUrl).href;
      if (!sameOrigin(to, appUrl)) return { ok: false, said: "refused " + clean(new URL(to).host) };
      loaded = false;
      const r = await send("Page.navigate", { url: to });
      if (!r.loaderId || r.errorText) loaded = true;
      await settle();
      return r.errorText ? { ok: false, said: "could not open " + clean(step.path) + ": " + clean(r.errorText) } : { ok: true, said: "opened " + clean(step.path) };
    }
    if (step.do === "scroll") {
      await read("window.scrollBy(0, " + JSON.stringify(Number(step.by) || 0) + ")");
      await settle();
      return { ok: true, said: "scrolled" };
    }
    await settle();
    const t = await tree();
    if (step.do === "expect") {
      const byNode = step.role !== undefined || step.name !== undefined || step.value !== undefined;
      const node = !byNode || t.nodes.some((n) => (step.role === undefined || n.role === step.role) && (step.name === undefined || n.name === step.name) && (step.value === undefined || n.value === step.value));
      const words = step.text === undefined || t.text.includes(step.text);
      const ok = (byNode || step.text !== undefined) && node && words;
      return { ok, said: ok ? "seen" : "not seen" };
    }
    const target = t.nodes.filter((n) => n.role === step.role && n.name === step.name)[step.nth ?? 0];
    if (!target || target.backend === undefined) return { ok: false, said: "no " + clean(step.role) + " \"" + clean(step.name) + "\"" };
    const at = { backendNodeId: target.backend };
    if (step.do === "type") {
      await send("DOM.focus", at);
      await send("Input.insertText", { text: String(step.text) });
    } else if (step.do === "click") {
      await send("DOM.scrollIntoViewIfNeeded", at);
      const q = (await send("DOM.getBoxModel", at)).model.content;
      const point = { x: (q[0] + q[2] + q[4] + q[6]) / 4, y: (q[1] + q[3] + q[5] + q[7]) / 4 };
      await send("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
      await send("Input.dispatchMouseEvent", { type: "mousePressed", button: "left", clickCount: 1, ...point });
      await send("Input.dispatchMouseEvent", { type: "mouseReleased", button: "left", clickCount: 1, ...point });
    } else {
      return { ok: false, said: "unknown step" };
    }
    await settle();
    return { ok: true, said: step.do === "type" ? "typed" : "pressed" };
  };
  const act = async (step) => {
    let out;
    try {
      out = await perform(step);
    } catch (e) {
      out = { ok: false, said: clean(e.message) };
    }
    const hosts = [...new Set(refused)];
    refused = [];
    return { ok: out.ok, said: [out.said, ...hosts.map((h) => "refused " + h)].join("; ") };
  };
  try {
    await quiet("Browser.setDownloadBehavior", { behavior: "deny" }); // a page writes no file on this computer
    const { targetId } = await send("Target.createTarget", { url: "about:blank" });
    mainFrame = targetId;
    session = (await send("Target.attachToTarget", { targetId, flatten: true })).sessionId;
    for (const domain of ["Page", "Network", "Accessibility", "DOM"]) await send(domain + ".enable");
    await send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
    // The page starts on the app itself, so a session and a kept script begin at the same place.
    if (!o.blank) await act({ do: "goto", path: appUrl });
  } catch (e) {
    await close();
    throw e;
  }
  return { look, act, close, alive: () => !dead };
}

export const look = (page, pictureFile) => page.look(pictureFile);
export const act = (page, step) => page.act(step);
export const close = (page) => page.close();

// 0: every expect held. 1: an expect did not hold or an element was not found. 3: the browser is missing or it closed.
export async function replay(steps) {
  const env = process.env;
  let page;
  try {
    if (!env.LOOK_BROWSER || !env.APP_URL) throw new Error("no browser or no app address was given");
    page = await open(env.LOOK_BROWSER, env.APP_URL);
  } catch (e) {
    console.log("the browser did not start: " + clean(e.message));
    return 3;
  }
  let code = 0;
  try {
    for (const step of steps) {
      const r = await page.act(step);
      console.log(clean(step.do) + " " + clean(step.role ?? step.path ?? "") + " " + clean(step.name ?? step.text ?? "") + ": " + r.said);
      if (!r.ok) {
        code = page.alive() ? 1 : 3;
        break;
      }
    }
    if (env.RECORD_DIR && page.alive()) await page.look(join(env.RECORD_DIR, "end.png")).catch((e) => console.log("no picture: " + clean(e.message)));
  } finally {
    await page.close();
  }
  return code;
}
`;

/** Writes the driver once under browserHome, named by its own hash, so a kept script and Loki import the same file. */
export function driverFile(env: NodeJS.ProcessEnv = process.env): string {
  const home = browserHome(env);
  const file = join(home, `driver-${createHash("sha256").update(DRIVER_SOURCE).digest("hex").slice(0, 12)}.mjs`);
  try {
    if (readFileSync(file, "utf8") === DRIVER_SOURCE) return file;
  } catch { /* not written yet */ }
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}-${randomBytes(4).toString("hex")}`;
  writeFileSync(temp, DRIVER_SOURCE, { mode: 0o600 });
  renameSync(temp, file);
  return file;
}

interface Driver { open(path: string, appUrl: string, o?: { signal?: AbortSignal; blank?: boolean }): Promise<Page> }
const driver = async (): Promise<Driver> => (await import(pathToFileURL(driverFile()).href)) as Driver;

export async function openPage(browser: OwnBrowser, appUrl: string, o: { signal?: AbortSignal } = {}): Promise<Page> {
  return (await driver()).open(browser.path, appUrl, o);
}

/** One picture of one address. Resolves false on any error, on abort, and when `ms` runs out. */
export async function shot(browser: OwnBrowser, url: string, file: string, ms: number, signal?: AbortSignal): Promise<boolean> {
  if (ms <= 0 || signal?.aborted) return false;
  const stop = new AbortController();
  const onAbort = (): void => stop.abort();
  const timer = setTimeout(onAbort, ms);
  signal?.addEventListener("abort", onAbort);
  let page: Page | null = null;
  try {
    page = await (await driver()).open(browser.path, url, { signal: stop.signal, blank: true });
    if (!(await page.act({ do: "goto", path: url })).ok) return false;
    await page.look(file);
    return !stop.signal.aborted;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    await page?.close();
  }
}
