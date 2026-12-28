// The one stream of changes (GET /v1/stream), shared by every tab of one sign-in. A browser gives a site six connections: a stream per tab used them all up.
// The tab that holds a Web Lock opens the stream and tells the others over a BroadcastChannel, by run ids only: never a token, an answer's body or a title.
// Without Web Locks or BroadcastChannel a tab keeps its own stream and closes it while hidden. New file: api.ts answers calls; no file owned a stream shared by tabs.
import { authToken, base } from "../api";

/** A one-way digest (FNV-1a). */
export function digest(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(16).padStart(8, "0");
}
/** Which sign-in this is: the digest of the token, "local" with none. */
export const who = (): string => { const t = authToken(); return t ? digest(t) : "local"; };

export interface HubWatch {
  run(changed: { source: string; run: string }[]): void;
  /** the Hub pushes open asks, and they are worth reading now */ asks?(): void;
  down?(): void;
  /** the stream is open again, or has another holder: read once what may have been missed */ up?(): void;
  /** this sign-in ended */ end?(): void;
  /** the sign-in still works, but its rights changed */ access?(): void;
}
type Msg = { t: "run"; source: string; run: string } | { t: "asks" } | { t: "up" } | { t: "down" } | { t: "end" } | { t: "access" } | { t: "seen"; visible: boolean };

/** How long no tab has to be in view before the holder closes the stream. */
export const QUIET_MS = 30_000;

function follow(on: HubWatch, retryMs: number, signedAs: string, again: () => void): () => void {
  const doc = globalThis.document, win = globalThis.window, locks = globalThis.navigator?.locks;
  const shared = !!doc && !!locks && typeof BroadcastChannel === "function";
  const name = `loki-hub-stream:${signedAs}`, inView = `loki-hub-seen:${signedAs}`;
  const chan = shared ? new BroadcastChannel(name) : null;
  const visible = (): boolean => !doc || doc.visibilityState !== "hidden";
  const queue = new AbortController();
  let stopped = false, leader = false, ended = false, down = false, pushes = false;
  let missed = false; // something may have gone by unheard: the next open says up
  let conn: AbortController | null = null, release: (() => void) | null = null, quiet: ReturnType<typeof setTimeout> | undefined;

  const hear = (m: Msg): void => {
    if (m.t === "run") on.run([{ source: m.source, run: m.run }]);
    else if (m.t === "asks") on.asks?.();
    else if (m.t === "up") on.up?.();
    else if (m.t === "down") on.down?.();
    else if (m.t === "end") on.end?.();
    else if (m.t === "access") on.access?.();
  };
  const tell = (m: Msg): void => { chan?.postMessage(m); hear(m); }; // a channel never hands a tab its own message

  const connect = async (ctl: AbortController): Promise<void> => {
    const wait = (): Promise<void> => new Promise((res) => { const t = setTimeout(res, retryMs); ctl.signal.addEventListener("abort", () => { clearTimeout(t); res(); }, { once: true }); });
    let misses = 0;
    const miss = (): void => { if (ctl.signal.aborted) return; misses++; if (misses >= 2 && !down) { down = true; pushes = false; tell({ t: "down" }); } };
    while (!ctl.signal.aborted) {
      if (who() !== signedAs) { again(); return; }
      try {
        const t = authToken();
        const res = await fetch(`${base()}/v1/stream`, { headers: t ? { accept: "text/event-stream", authorization: `Bearer ${t}` } : { accept: "text/event-stream" }, signal: ctl.signal });
        // lane E1: with tenancy on, a token without the machine scope gets a 403 with code scope_*. The Hub is up; this token may not follow the stream.
        if (res.status === 403 && /^scope_/.test(String(((await res.clone().json().catch(() => ({}))) as { code?: unknown }).code ?? ""))) { ended = true; return; }
        if (res.status === 401) { ended = true; tell({ t: "end" }); return; } // this sign-in ended: every tab reads, and the sign-in page shows
        if (!res.ok) miss();
        if (res.ok && res.body) {
          misses = 0;
          if (down || missed) { down = false; missed = false; tell({ t: "up" }); }
          const reader = res.body.getReader(), dec = new TextDecoder();
          let buf = "";
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            const frames = buf.split("\n\n");
            buf = frames.pop() ?? "";
            for (const f of frames) {
              const kind = /^event: (\w+)$/m.exec(f)?.[1];
              if (!kind) continue;
              let data: { source?: unknown; run?: unknown; pushes?: unknown } = {};
              try { data = JSON.parse(/^data: (.*)$/m.exec(f)?.[1] ?? "{}") as typeof data; } catch { /* a frame that is not JSON still says its kind */ }
              if (kind === "run") tell({ t: "run", source: String(data.source ?? ""), run: String(data.run ?? "") });
              else if (kind === "hello" && Array.isArray(data.pushes) && data.pushes.includes("asks")) { pushes = true; tell({ t: "asks" }); }
              else if (kind === "asks") tell({ t: "asks" });
              else if (kind === "access") tell({ t: "access" });
              else if (kind === "end") { ended = true; tell({ t: "end" }); return; }
            }
          }
        }
      } catch { miss(); /* dropped or aborted: retry below */ }
      missed = true; // a scope change may have arrived while disconnected, even after a single dropped connection
      await wait();
    }
  };
  const open = (): void => {
    if (stopped || ended || conn) return;
    conn = new AbortController();
    void connect(conn);
  };
  const close = (): void => { if (!conn) return; conn.abort(); conn = null; missed = true; };

  // Each tab in view holds a shared lock, so the holder can ask whether any tab is: a closed or crashed tab lets go by itself.
  let marked = false, unmark: (() => void) | null = null;
  const mark = (v: boolean): void => {
    if (v === marked) return;
    marked = v;
    if (v) void locks!.request(inView, { mode: "shared" }, () => (marked && !unmark ? new Promise<void>((res) => { unmark = res; }) : undefined));
    else { unmark?.(); unmark = null; }
  };
  const lead = (): void => {
    clearTimeout(quiet);
    if (visible()) { open(); return; }
    quiet = setTimeout(() => { void locks!.query().then((q) => { if (!visible() && !q.held?.some((l) => l.name === inView)) close(); }); }, QUIET_MS);
  };
  const look = (v = visible()): void => {
    if (!shared) { if (v) open(); else close(); return; }
    mark(v);
    chan!.postMessage({ t: "seen", visible: v } satisfies Msg);
    if (!leader) return;
    if (v) { clearTimeout(quiet); open(); } else lead();
  };
  const changed = (): void => look();
  const gone = (): void => look(false);
  const shown = (): void => look();

  if (chan) chan.onmessage = (e: MessageEvent<Msg>): void => {
    const m = e.data;
    if (m.t !== "seen") { hear(m); return; }
    if (!leader) return;
    if (!m.visible) { if (!visible()) lead(); return; }
    clearTimeout(quiet);
    open();
    if (down) chan.postMessage({ t: "down" } satisfies Msg); else if (pushes) chan.postMessage({ t: "asks" } satisfies Msg); // a tab that came later hears what it missed
  };
  doc?.addEventListener("visibilitychange", changed);
  win?.addEventListener("pagehide", gone);
  win?.addEventListener("pageshow", shown);
  if (shared) {
    mark(visible());
    chan!.postMessage({ t: "seen", visible: visible() } satisfies Msg);
    const hold = (): Promise<void> => new Promise((res) => { if (stopped) { res(); return; } leader = true; release = res; lead(); });
    void locks!.request(name, { ifAvailable: true }, (lock) => {
      if (lock) return hold();
      // another tab holds it: wait in line, and on taking over read what went by between the two
      locks!.request(name, { signal: queue.signal }, () => { missed = true; return hold(); }).catch(() => undefined);
      return undefined;
    });
  } else if (visible()) open(); else missed = true;

  return () => {
    stopped = true;
    clearTimeout(quiet);
    queue.abort();
    conn?.abort();
    release?.();
    if (shared) mark(false);
    chan?.close();
    doc?.removeEventListener("visibilitychange", changed);
    win?.removeEventListener("pagehide", gone);
    win?.removeEventListener("pageshow", shown);
  };
}

/** Follow the Hub's changes until the returned function is called. Lock and channel carry the sign-in's digest, so nothing is heard across sign-ins. */
export function watchHub(on: HubWatch, retryMs = 3000): () => void {
  let as = who(), stop = (): void => undefined, done = false;
  const again = (): void => {
    if (done || who() === as) return;
    stop();
    as = who();
    stop = follow(on, retryMs, as, again);
  };
  stop = follow(on, retryMs, as, again);
  globalThis.window?.addEventListener("storage", again);
  return () => { done = true; stop(); globalThis.window?.removeEventListener("storage", again); };
}
