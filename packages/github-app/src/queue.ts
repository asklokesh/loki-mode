// A bounded in-memory work queue keyed by installation: one repository at a time per installation (a large organisation can pick thousands of
// repositories, and GitHub asks for serial writes), a few installations in parallel, and a hard cap on queued items. Items are deduplicated by
// name, so a replayed webhook adds nothing while its repository is still waiting. A restart loses the queue; the startup pass in service.ts rebuilds it.
import type { Log } from "./log.ts";
import { errText } from "./log.ts";
import type { RepoInfo } from "./repos.ts";

/** The queue item that means "every repository of this installation" (an "all repositories" install). */
export const ALL = "*";
export type Item = { name: string; info: RepoInfo | null };
/** "drop" tells the queue the installation is gone and its remaining items are pointless. */
export type Run = (installation: number, item: Item) => Promise<"drop" | void>;

export class InstallQueue {
  private pending = new Map<number, Map<string, RepoInfo | null>>();
  private active = new Set<number>();
  private total = 0;
  private stopped = false;
  private idleWaiters: Array<() => void> = [];
  private markStopped: () => void = () => {};
  /** Resolves when stop() is called: lets a long wait (a rate-limit sleep, the pause between pull requests) end early. */
  readonly whenStopped: Promise<void> = new Promise((r) => { this.markStopped = r; });
  constructor(private run: Run, private o: { max: number; parallel: number; log: Log }) {}

  /** Queues items for an installation; items over the cap are dropped and logged, never silently. */
  push(installation: number, items: Item[]): void {
    if (this.stopped) return;
    const m = this.pending.get(installation) ?? new Map<string, RepoInfo | null>();
    let queued = 0, dropped = 0;
    for (const it of items) {
      if (m.has(it.name)) continue;
      if (this.total >= this.o.max) { dropped++; continue; }
      m.set(it.name, it.info); this.total++; queued++;
    }
    if (m.size > 0) this.pending.set(installation, m);
    this.o.log("queued", { installation, queued, dropped: dropped || undefined, waiting: this.total });
    if (dropped > 0) this.o.log("skipped", { installation, reason: "queue full", dropped, max: this.o.max });
    this.kick();
  }

  private kick(): void {
    for (const inst of this.pending.keys()) {
      if (this.active.size >= this.o.parallel) break;
      if (!this.active.has(inst)) { this.active.add(inst); void this.drain(inst); }
    }
  }

  private async drain(inst: number): Promise<void> {
    for (;;) {
      const m = this.pending.get(inst);
      const first = m?.entries().next();
      if (!m || !first || first.done) break;
      const [name, info] = first.value;
      m.delete(name); this.total--;
      try { if ((await this.run(inst, { name, info })) === "drop") { this.total -= m.size; m.clear(); } } catch (e) { this.o.log("error", { installation: inst, repo: name, error: errText(e) }); }
    }
    this.pending.delete(inst); this.active.delete(inst);
    this.kick();
    if (this.active.size === 0 && this.pending.size === 0) { this.o.log("idle"); for (const w of this.idleWaiters.splice(0)) w(); }
  }

  /** Drops everything still queued for one installation (it was uninstalled or suspended). A repository already running finishes. */
  drop(installation: number): void { const m = this.pending.get(installation); if (m) { this.total -= m.size; m.clear(); } }
  /** True once stop() was called: a handler that walks many repositories checks it between repositories. */
  get stopping(): boolean { return this.stopped; }
  /** Drops everything queued and resolves once the repository in progress (if any) is finished, so a stop never leaves a branch without its pull request. */
  stop(): Promise<void> { this.stopped = true; this.pending.clear(); this.total = 0; this.markStopped(); return this.idle(); }
  get waiting(): number { return this.total; }
  /** Resolves when nothing is queued or running. */
  idle(): Promise<void> { return this.active.size === 0 && this.pending.size === 0 ? Promise.resolve() : new Promise((r) => this.idleWaiters.push(r)); }
}
