// Loki's own browser road: find a browser on this computer and drive it over its debugging pipe.
// A new file because no module owns finding and driving a browser; visual_evidence.ts only calls the repository's tool.
// One driver (DRIVER_SOURCE, node builtins only) serves openPage, visit and a kept script, so all three see a page the same way.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const NO_BROWSER = "no browser on this computer";
export const BROWSER_PATH_ENV = "LOKI_BROWSER"; // a person names the program to use
export interface OwnBrowser { path: string; from: "named" | "installed" }
export interface BrowserAnswer { browser: OwnBrowser | null; say: string } // say is the one line a person reads
export type Step =
  | { do: "goto"; path: string }
  | { do: "click"; role: string; name: string; nth?: number }
  | { do: "type"; role: string; name: string; nth?: number; text: string }
  | { do: "scroll"; by: number }
  | { do: "expect"; role?: string; name?: string; value?: string; text?: string };
export interface PageNode { ref: string; role: string; name: string; value: string }
export interface Look { url: string; title: string; nodes: PageNode[]; text: string; picture: string | null; mark: string; requests: string[] }
/** One window width of a page. wide: the page itself is wider than the window; cut: text that ends behind the edge of its box or of the window. */
export interface WidthReading { width: number; wide: { name: string; to: number } | null; cut: { name: string; text: string }[]; empty: boolean; rows?: number } // rows: table rows, list items and articles in sight, menus, headers and footers aside
/** What a page showed while it was open. errors: thrown or printed as an error; failed: requests to the app itself that it answered with a fault of its own (500 and up);
 *  absent: paths of the page's own files (script, style, picture, font) the app does not have; refused: other hosts, which this browser never opens, and sockets
 *  nobody answered. waiting: a request was still open when the page was read. phone is null when the page did not open. at: the path the browser ended on, after any redirect. */
export interface PageReading { at?: string; absent?: string[]; waiting?: boolean; opened: boolean; said: string; status: number | null; errors: string[]; failed: string[]; refused: { host: string; type: string }[]; desktop: WidthReading | null; phone: WidthReading | null }
/** One thing an automatic accessibility check found. element: where on the page, as a selector; no text of the page. */
export interface AccessFinding { rule: string; element: string; detail: string }
/** unjudged: texts whose contrast cannot be computed (pictures, gradients, see-through or positioned layers). unstyled: a style sheet was not loaded, so contrast was
 *  not judged at all. writes: requests that would change something, which were refused. */
export interface AccessPage { at: string; status: number | null; type: string; findings: AccessFinding[]; unjudged: number; unstyled: boolean; refused: number; writes: number }
export interface Page { access(): Promise<AccessPage>; look(pictureFile?: string): Promise<Look>; act(step: Step): Promise<{ ok: boolean; said: string }>; close(): Promise<void>; report(): Promise<Omit<PageReading, "opened" | "said">>; words(): Promise<string> }

const NONE_SAY = `No browser on this computer. Name one with ${BROWSER_PATH_ENV}, or install one that is built on Chromium.`;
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

export function pickBrowser(named: string | undefined, places: readonly string[], exists: (p: string) => boolean): BrowserAnswer {
  const use = (path: string, from: "named" | "installed"): BrowserAnswer => ({ browser: { path, from }, say: `Loki uses the browser at ${path}.` });
  if (named && exists(named)) return use(named, "named");
  const installed = places.find(exists);
  if (installed) return use(installed, "installed");
  return { browser: null, say: NONE_SAY };
}

export function findBrowser(env: NodeJS.ProcessEnv = process.env): BrowserAnswer {
  return pickBrowser(env[BROWSER_PATH_ENV], installPlaces(process.platform, env), existsSync);
}

export const DRIVER_SOURCE: string = String.raw`// Loki's browser driver. Page text is data: it is never evaluated and never followed. Only the fixed expressions below run in a page.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clean = (v) => String(v ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").trim();
const DRAWN = new Set(["placeholder", "value", "alt", "title", "label"]); // attributes a browser draws as text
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

// Read in the page. What scrolls, moves, ends in an ellipsis or sits in a box that cuts its content is made that way, so it is left out: a page counts as wide when
// nothing on the way to its widest part says what happens to what does not fit, and a text as cut when its own box cuts it.
const measure = () => {
  const doc = document.documentElement;
  const body = document.body;
  const width = doc.clientWidth;
  const css = (e) => getComputedStyle(e);
  const clips = (e) => /hidden|clip/.test(css(e).overflowX);
  const set = (e) => css(e).overflowX !== "visible"; // somebody decided what happens to what does not fit
  const top = (e) => e === doc || e === body;
  const name = (e) => e.tagName.toLowerCase() + (e.id ? "#" + e.id : "") + [...e.classList].slice(0, 2).map((c) => "." + c).join("");
  const seen = (e) => {
    const r = e.getBoundingClientRect();
    const s = css(e);
    return r.width > 1 && r.height > 1 && s.visibility === "visible" && s.opacity !== "0";
  };
  const up = (e) => {
    const out = [];
    for (let p = e; p; p = p.parentElement) out.push(p);
    return out;
  };
  const all = body ? [...body.querySelectorAll("*")] : [];
  let wide = null;
  if (body && !set(doc) && !set(body) && doc.scrollWidth > width + 1) {
    let most = width + 1;
    for (const e of all) {
      const right = e.getBoundingClientRect().right + scrollX;
      if (right <= most || !seen(e) || up(e).some((p) => !top(p) && (set(p) || css(p).transform !== "none"))) continue;
      most = right;
      wide = { name: name(e), to: doc.scrollWidth };
    }
  }
  const cut = [];
  for (const e of all) {
    const own = [...e.childNodes].filter((n) => n.nodeType === 3 && n.data.trim());
    if (!own.length || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|OPTION|TEXTAREA)$/.test(e.tagName) || !seen(e)) continue;
    const s = css(e);
    if (!clips(e) || e.clientWidth <= 1 || s.textOverflow === "ellipsis" || up(e).some((p) => css(p).transform !== "none" || (!top(p) && p !== e && set(p)))) continue;
    const range = document.createRange();
    range.setStartBefore(own[0]);
    range.setEndAfter(own[own.length - 1]);
    const at = range.getBoundingClientRect();
    const edge = e.getBoundingClientRect().left + e.clientLeft + e.clientWidth;
    if (at.right > edge + 1 && at.left < edge - 1) cut.push({ name: name(e), text: own.map((n) => n.data).join(" ").replace(/\s+/g, " ").trim().slice(0, 60) });
  }
  const drawn = all.some((e) => /^(IMG|SVG|CANVAS|VIDEO|IFRAME|OBJECT|EMBED|INPUT|BUTTON|SELECT|TEXTAREA)$/i.test(e.tagName) && seen(e));
  const rows = all.filter((e) => e.matches("tbody tr, li, article, [role=row], [role=listitem]") && !e.closest("nav, header, footer, aside, [role=navigation]") && seen(e)).length;
  return { width, wide, cut, empty: !body || (!body.innerText.trim() && !drawn), rows };
};

// A short selector for one element: its id, or its place under the nearest element that has one.
const where = (e) => {
  const parts = [];
  for (let p = e; p && p.nodeType === 1; p = p.parentElement) {
    const tag = p.tagName.toLowerCase();
    if (p.id) { parts.unshift(tag + "#" + p.id); break; }
    let n = 1;
    for (let b = p.previousElementSibling; b; b = b.previousElementSibling) if (b.tagName === p.tagName) n++;
    parts.unshift(tag === "html" || tag === "body" ? tag : tag + ":nth-of-type(" + n + ")");
    if (tag === "body") break;
  }
  return parts.join(" > ");
};

// Read in the page: what a program can decide without judgment. Contrast is computed only for a plain colour on plain colours; every other text is counted as unjudged.
const audit = (where) => {
  const findings = [];
  const add = (rule, element, detail) => findings.push({ rule, element, detail });
  const root = document.documentElement;
  if (!root.getAttribute("lang")) add("page-language", "html", "the page does not say what language it is in");
  if (!document.title.trim()) add("page-title", "head > title", "the page has no title");
  const view = document.querySelector("meta[name=viewport]");
  if (view && /user-scalable\s*=\s*(no|0)|maximum-scale\s*=\s*(0|1(\.\d+)?)(?![\d.])/i.test(view.content)) add("zoom", "meta[name=viewport]", "the page stops a reader from zooming to 200%");
  const colour = (v) => {
    const m = /^rgba?\(([\d.]+), ([\d.]+), ([\d.]+)(?:, ([\d.]+))?\)$/.exec(v);
    return m ? { c: [+m[1], +m[2], +m[3]], a: m[4] === undefined ? 1 : +m[4] } : null;
  };
  const light = (c) => {
    const [r, g, b] = c.map((v) => (v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const behind = (e) => {
    let found = null;
    for (let p = e; p; p = p.parentElement) {
      const s = getComputedStyle(p);
      if (+s.opacity < 1 || s.filter !== "none") return null;
      if (found) continue;
      if (s.backgroundImage !== "none") return null;
      const b = colour(s.backgroundColor);
      if (!b || (b.a > 0 && b.a < 1)) return null;
      if (b.a === 1) found = b.c;
      else if (/absolute|fixed|sticky/.test(s.position)) return null;
    }
    return found || (/dark/.test(getComputedStyle(root).colorScheme) ? null : [255, 255, 255]);
  };
  let unjudged = 0;
  for (const e of document.body ? [document.body, ...document.body.querySelectorAll("*")] : []) {
    if (/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|OPTION)$/.test(e.tagName) || ![...e.childNodes].some((n) => n.nodeType === 3 && n.data.trim())) continue;
    const s = getComputedStyle(e);
    const r = e.getBoundingClientRect();
    if (r.width <= 1 || r.height <= 1 || s.visibility !== "visible" || e.closest(":disabled, [aria-disabled=true]")) continue;
    const fg = colour(s.color);
    const bg = behind(e);
    if (!fg || !bg || fg.a < 1 || s.textShadow !== "none") { unjudged++; continue; }
    const [hi, lo] = [light(fg.c), light(bg)].sort((a, b) => b - a);
    const ratio = (hi + 0.05) / (lo + 0.05);
    const need = parseFloat(s.fontSize) >= 24 || (parseFloat(s.fontSize) >= 18.66 && +s.fontWeight >= 700) ? 3 : 4.5;
    if (ratio < need) add("contrast", where(e), "text contrast is " + (Math.floor(ratio * 100) / 100) + " to 1, below " + need + " to 1");
  }
  return { at: location.pathname, type: document.contentType, findings, unjudged };
};

// Roles that a screen reader announces by name: with none, a person cannot tell what the thing is.
const NAMED = new Set(["button", "link", "textbox", "searchbox", "combobox", "listbox", "checkbox", "radio", "switch", "slider", "spinbutton", "menuitem", "tab", "img", "image", "heading"]);

// The browser gets what a program needs to start, never Loki's keys and tokens. It also makes a socket under TMPDIR, and a socket's path has a short
// limit: under a long TMPDIR it closed at once and no page was read, so it is then given /tmp.
export const browserEnv = (env) => {
  const kept = Object.fromEntries(Object.entries(env).filter(([k]) => /^(PATH|HOME|USER|LOGNAME|SHELL|TMPDIR|TMP|TEMP|LANG|LANGUAGE|LC_\w+|XDG_\w+|FONTCONFIG_\w+|LD_LIBRARY_PATH|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|PATHEXT|USERPROFILE|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES|PROGRAMFILES\(X86\))$/i.test(k)));
  if (process.platform !== "win32" && (kept.TMPDIR ?? "").length > 60) kept.TMPDIR = "/tmp";
  return kept;
};

export async function open(browserPath, appUrl, o = {}) {
  if (o.signal && o.signal.aborted) throw new Error("aborted");
  const host = new URL(appUrl).hostname.replace(/^\[|\]$/g, "");
  const profile = mkdtempSync(join(o.home || tmpdir(), "loki-browser-"));
  const child = spawn(browserPath, [
    "--headless=new", "--remote-debugging-pipe", "--user-data-dir=" + profile, "--no-first-run", "--no-default-browser-check",
    "--disable-extensions", "--disable-background-networking", "--disable-component-update", "--disable-sync", "--hide-scrollbars",
    "--window-size=1280,800", "--disable-features=IsolateSandboxedIframes", "--password-store=basic", "--use-mock-keychain", "--no-proxy-server",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE " + host, "about:blank",
  ], { detached: true, env: browserEnv(process.env), stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
  child.on("error", () => undefined);
  if (!child.pid) {
    rmSync(profile, { recursive: true, force: true });
    throw new Error("the browser program could not be started");
  }
  const waiting = new Map();
  const inflight = new Map(); // request id: its type
  const sockets = new Map();
  let moved = Date.now();
  let dead = false;
  let loaded = true;
  let nextId = 0;
  let session;
  let mainFrame;
  let asked = [];
  let refused = [];
  const asks = new Map();
  const trouble = { status: null, errors: [], failed: [], absent: [], refused: [], waiting: false };
  const wrong = (list, text) => {
    const t = clean(text).slice(0, 400);
    if (t && !list.includes(t)) list.push(t);
  };
  const first = (v) => String(v ?? "").split("\n")[0];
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
    if (method.startsWith("Network.")) moved = Date.now();
    if (method === "Fetch.requestPaused") {
      const url = p.request.url;
      if (o.reads && !/^(GET|HEAD|OPTIONS)$/.test(p.request.method)) {
        trouble.refused.push({ host: clean(new URL(url).host), type: "write" });
        return void quiet("Fetch.failRequest", { requestId: p.requestId, errorReason: "BlockedByClient" });
      }
      if (/^(data|blob|about):/.test(url) || sameOrigin(url, appUrl)) return void quiet("Fetch.continueRequest", { requestId: p.requestId });
      refused.push(clean(new URL(url).host));
      trouble.refused.push({ host: clean(new URL(url).host), type: p.resourceType });
      quiet("Fetch.failRequest", { requestId: p.requestId, errorReason: "BlockedByClient" });
    } else if (method === "Network.requestWillBeSent") {
      if (p.type === "Document" && p.frameId === mainFrame) inflight.clear();
      if (["Document", "Script", "Stylesheet", "XHR", "Fetch"].includes(p.type)) inflight.set(p.requestId, p.type);
      asks.set(p.requestId, sameOrigin(p.request.url, appUrl) ? { said: clean(routeOf(p.request.method, p.request.url)), path: clean(new URL(p.request.url).pathname) } : null);
      if (sameOrigin(p.request.url, appUrl)) asked.push(clean(routeOf(p.request.method, p.request.url)));
    } else if (method === "Network.responseReceived") {
      if (p.type === "Document" && p.frameId === mainFrame) trouble.status = p.response.status;
      else if (!asks.get(p.requestId)) return;
      else if (p.response.status >= 500) wrong(trouble.failed, asks.get(p.requestId).said + " answered " + p.response.status);
      else if ([404, 410].includes(p.response.status) && ["Script", "Stylesheet", "Image", "Font", "Media"].includes(p.type)) wrong(trouble.absent, asks.get(p.requestId).path); // a 404 to a call is an answer
    } else if (method === "Network.loadingFinished" || method === "Network.loadingFailed") {
      inflight.delete(p.requestId);
    } else if (method === "Network.webSocketCreated") {
      sockets.set(p.requestId, clean(new URL(p.url).host));
    } else if (method === "Network.webSocketHandshakeResponseReceived") {
      if (p.response.status === 101) sockets.delete(p.requestId);
    } else if (method === "Runtime.exceptionThrown") {
      const d = p.exceptionDetails;
      wrong(trouble.errors, d.exception && d.exception.description ? first(d.exception.description) : d.text + " " + first(d.exception && d.exception.value));
    } else if (method === "Runtime.consoleAPICalled" && p.type === "error") {
      wrong(trouble.errors, p.args.map((a) => first(a.value ?? a.description)).join(" "));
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
  // A dead process that nobody has collected yet still answers the signal above, and where process 1 collects slowly (a container without an init) that was
  // over a second after every visit. Where /proc says what each one is, only a running one counts.
  const running = () => {
    if (!groupAlive()) return false;
    try {
      return readdirSync("/proc").some((d) => {
        if (!/^\d+$/.test(d)) return false;
        try {
          const s = readFileSync("/proc/" + d + "/stat", "latin1"), f = s.slice(s.lastIndexOf(")") + 2).split(" ");
          return f[2] === String(child.pid) && f[0] !== "Z" && f[0] !== "X";
        } catch {
          return false;
        }
      });
    } catch {
      return true;
    }
  };
  const onAbort = () => {
    if (child.pid) signalGroup("SIGKILL");
    die();
  };
  if (o.signal) o.signal.addEventListener("abort", onAbort);
  let closed = false;
  // The process ends with the browser still open: nothing of it stays.
  const onExit = () => {
    if (child.pid) signalGroup("SIGKILL");
    try {
      rmSync(profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    } catch {}
  };
  process.prependOnceListener("exit", onExit); // before whoever clears the folder the browser writes in
  const close = async () => {
    if (closed) return;
    closed = true;
    process.off("exit", onExit);
    if (o.signal) o.signal.removeEventListener("abort", onAbort);
    // Ended at once, not asked to quit: its profile is a folder of its own that is removed next, so there is nothing to save, and a browser asked to quit
    // takes its time about it after every visit.
    if (child.pid) {
      signalGroup("SIGKILL");
      for (let i = 0; i < 200 && running(); i++) await sleep(10);
    }
    die();
    // Bun can keep the debugger pipes alive when the browser exits during the first write.
    input.destroy(); output.destroy();
    try {
      rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {}
  };
  const read = async (expression) => (await send("Runtime.evaluate", { expression, returnByValue: true })).result.value;
  // Settled is a fact: the load event fired and no request the page needs is in flight. No time limit of its own; the caller's ends it.
  const settle = async () => {
    await send("Runtime.evaluate", { expression: "new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)))", awaitPromise: true }).catch(() => undefined);
    while (!dead && !(loaded && inflight.size === 0)) {
      // A page that is watched is read once it has loaded and only calls are open that nothing moved on for a second: a call the server keeps open has no end.
      if (o.watch && loaded && Date.now() - moved > 1000 && [...inflight.values()].every((t) => t === "XHR" || t === "Fetch")) {
        inflight.clear();
        trouble.waiting = true;
      }
      await sleep(20);
    }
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
  // The one place that reads what a page can draw as text, in every frame and shadow root: laid out text (generated content too), the values of fields, the
  // choices of a list, and the attributes a browser draws. As it is written, as it is drawn, and as a reader copies it. An element that is not laid out is not read.
  const words = async () => {
    const shot = await send("DOMSnapshot.captureSnapshot", { computedStyles: [] });
    const out = [await read("document.title"), await read("document.body ? document.body.innerText : ''")];
    for (const d of shot.documents) {
      const field = new Map((d.nodes.inputValue?.index ?? []).map((n, i) => [n, d.nodes.inputValue.value[i]]));
      const area = new Map((d.nodes.textValue?.index ?? []).map((n, i) => [n, d.nodes.textValue.value[i]]));
      const laid = new Set(d.layout.nodeIndex);
      for (const at of d.layout.text) if (at >= 0) out.push(shot.strings[at]);
      (d.nodes.parentIndex ?? []).forEach((up, n) => { // a parent stands before its children
        if (!laid.has(n) && !(laid.has(up) && /^(SELECT|OPTGROUP|OPTION)$/i.test(shot.strings[d.nodes.nodeName[up]] ?? ""))) return;
        laid.add(n);
        const own = d.nodes.attributes?.[n] ?? [];
        for (const at of [d.nodes.nodeValue?.[n], field.get(n), area.get(n), ...own.filter((_, i) => i % 2 === 1 && DRAWN.has(shot.strings[own[i - 1]]))]) if (at >= 0) out.push(shot.strings[at]);
      });
    }
    return out.join("\n");
  };
  const report = async () => {
    await settle();
    const desktop = await read("(" + measure + ")()");
    await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await settle();
    await settle(); // a page that lays itself out again on a resize asks for its own frame first
    const phone = await read("(" + measure + ")()");
    for (const host of sockets.values()) trouble.refused.push({ host, type: "WebSocket" });
    return { ...trouble, at: clean(await read("location.pathname")), desktop, phone };
  };
  const access = async () => {
    await settle();
    const page = await read("(" + audit + ")(" + where + ")");
    for (const n of (await tree()).nodes) {
      if (!NAMED.has(n.role) || n.name || n.backend === undefined) continue;
      const at = await send("DOM.resolveNode", { backendNodeId: n.backend }).catch(() => null);
      if (!at || !at.object.objectId) continue;
      const element = (await send("Runtime.callFunctionOn", { objectId: at.object.objectId, functionDeclaration: "function () { return (" + where + ")(this.nodeType === 1 ? this : this.parentElement); }", returnByValue: true })).result.value;
      const picture = n.role === "img" || n.role === "image";
      page.findings.push({ rule: picture ? "image-text" : "name", element: clean(element), detail: picture ? "a picture with no text in its place" : "a " + n.role + " with no name a screen reader can say" });
    }
    const stopped = trouble.refused.filter((r) => r.type !== "write");
    const unstyled = stopped.some((r) => r.type === "Stylesheet") || trouble.absent.some((p) => /\.css$/i.test(p));
    return {
      ...page, at: clean(page.at), type: clean(page.type), status: trouble.status, unstyled, refused: stopped.length, writes: trouble.refused.length - stopped.length,
      findings: page.findings.map((f) => ({ ...f, element: clean(f.element).slice(0, 300) })).filter((f) => !(unstyled && f.rule === "contrast")),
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
    if (o.watch) await send("Runtime.enable");
    await send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
    if (o.reads) {
      // A socket and a service worker's own requests are not paused above, so a page that may only be read gets neither.
      await send("Network.setBypassServiceWorker", { bypass: true });
      await send("Page.addScriptToEvaluateOnNewDocument", { source: "for (const k of ['WebSocket', 'WebTransport', 'SharedWorker', 'Worker', 'RTCPeerConnection']) Object.defineProperty(window, k, { value: undefined });" });
    }
    // The page starts on the app itself, so a session and a kept script begin at the same place.
    if (!o.blank) await act({ do: "goto", path: appUrl });
  } catch (e) {
    await close();
    throw e;
  }
  return { access, look, act, close, report, words, alive: () => !dead };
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

interface Driver { open(path: string, appUrl: string, o?: { signal?: AbortSignal; blank?: boolean; watch?: boolean; home?: string; reads?: boolean }): Promise<Page> }
const driver = async (): Promise<Driver> => (await import(pathToFileURL(driverFile()).href)) as Driver;

export async function openPage(browser: OwnBrowser, appUrl: string, o: { signal?: AbortSignal } = {}): Promise<Page> {
  return (await driver()).open(browser.path, appUrl, o);
}

/** One address opened once: its picture when a file is named, and what it showed. home: the folder the browser keeps its own files in while it is open. A browser that closes by itself (a busy
 *  computer) has read nothing, so another one is opened once, in the same wait. Null on any error of the browser, on abort, and when `ms` runs out, and `tell` gets the reason.
 *  `saw` gets every text the page held, before and after its picture and at both widths; it is no part of the reading. */
export async function visit(browser: OwnBrowser, url: string, file: string | null, ms: number, signal?: AbortSignal, home?: string, tell?: (why: string) => void, saw?: (text: string) => void): Promise<PageReading | null> {
  const stop = new AbortController(), onAbort = (): void => stop.abort(), timer = setTimeout(onAbort, Math.max(0, ms));
  signal?.addEventListener("abort", onAbort);
  const ended = (): boolean => signal?.aborted === true || stop.signal.aborted || ms <= 0;
  let why = "";
  try {
    for (let n = 0; n < 2 && !ended(); n++) {
      let page: Page | null = null;
      try {
        page = await (await driver()).open(browser.path, url, { signal: stop.signal, blank: true, watch: true, ...(home ? { home } : {}) });
        const went = await page.act({ do: "goto", path: url });
        const text = async (): Promise<void> => { if (went.ok && saw) saw(await page!.words()); };
        if (went.ok && file) { await text(); await page.look(file); }
        await text();
        const seen = await page.report();
        await text();
        if (!ended()) return { opened: went.ok, said: went.said, ...seen, ...(went.ok ? {} : { desktop: null, phone: null }) };
      } catch (e) { why = String((e as Error)?.message ?? e).replace(/\s+/g, " ").slice(0, 120); } finally { await page?.close(); }
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
  tell?.(signal?.aborted ? "the look was stopped" : ended() ? `the page was not read within ${Math.round(ms / 1000)} seconds` : `Loki's browser failed twice: ${why}`);
  return null;
}

/** One page opened for reading only and checked for what a program can find. Requests that change something are refused. Null when the page could not be read
 *  within `ms`, and `tell` gets the reason. */
export async function visitForAccess(browser: OwnBrowser, url: string, ms: number, tell?: (why: string) => void): Promise<AccessPage | null> {
  const stop = new AbortController(), timer = setTimeout(() => stop.abort(), Math.max(0, ms));
  let page: Page | null = null;
  try {
    page = await (await driver()).open(browser.path, url, { signal: stop.signal, blank: true, watch: true, reads: true });
    const went = await page.act({ do: "goto", path: url });
    if (!went.ok) { tell?.(went.said); return null; }
    return await page.access();
  } catch (e) {
    tell?.(stop.signal.aborted ? `not read within ${Math.round(ms / 1000)} seconds` : String((e as Error)?.message ?? e).replace(/\s+/g, " ").slice(0, 120));
    return null;
  } finally {
    clearTimeout(timer);
    await page?.close();
  }
}
