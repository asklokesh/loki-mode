// The parts page: every shared part in every state, with made-up data. Dev build only (served at /parts.html, never built into the Hub). Not used by any page of the Hub.
// ?only=marks|buttons|menu|fields|tabs|table|overlays|run|numbers|states|frame shows one section. ?view=frame shows the frame with the Work list, ?view=frame&page=needs&open=1 the Needs you list with its panel: these are the pictures compared with the draft.
import { useEffect, useState, type ReactNode } from "react";
import { Button, Checkbox, ConfirmDialog, CopyButton, Tip, ReorderList, Dialog, Field, Fold, Frame, IconButton, MenuButton, PageHead, PhoneBar, Radio, Segmented, Select, SideBar, SidePanel, Switch, Tabs, TextArea, TextField, ToastHost, TopBar, focusFirstInvalid, toast, type NavEntry } from "../components/Controls";
import { Columns, Bars, Tile, Tiles } from "../components/Chart";
import { Icon, Sprite } from "../components/Icon";
import { ChangeView, LogView, PromiseList, StageLine, type ChangeFile, type DiffLine, type LogGroup } from "../components/Run";
import { STATE_WORD, ageText, stateIcon, Count, Empty, ErrorNote, FactList, Loading, Money, Note, NotAllowed, Person, Proof, StateMark, Tag, Time, type ProofLabel, type WorkState } from "../components/Status";
import { BulkBar, ColumnsMenu, DataTable, FilterBar, ListGroup, ListRow, ListRows, ViewMenu, type Column } from "../components/Table";

const NOW = Date.UTC(2026, 11, 22, 17, 15), MIN = 60_000, DAY = 86_400_000;
interface W { id: string; title: string; state: WorkState; repo: string; by: string; proof: [ProofLabel, number, number]; m: number; usd: number | null; issue: number; tag?: string; end?: string }
const WORK: W[] = [
  { id: "w1", title: "Keep the filters when you go back from an invoice", state: "running", repo: "storefront-web", by: "Priya Nair", proof: ["Not checked yet", 0, 0], m: 0, usd: 0.95, issue: 235 },
  { id: "w2", title: "Index shipments by their tracking number", state: "running", repo: "search-service", by: "Jonas Hale", proof: ["Not checked yet", 0, 0], m: 0, usd: 0.18, issue: 40 },
  { id: "w3", title: "Add a lock so two workers never close the same month", state: "running", repo: "billing-worker", by: "Tomas Brandt", proof: ["Not checked yet", 0, 0], m: 1, usd: 1.34, issue: 73 },
  { id: "w4", title: "Send every customer one statement a month", state: "waiting", repo: "billing-worker", by: "Maren Voss", proof: ["Not checked yet", 0, 0], m: 1, usd: 0.52, issue: 0, tag: "Long goal" },
  { id: "w5", title: "Let teams share one account", state: "running", repo: "ledger-api", by: "Maren Voss", proof: ["Not checked yet", 0, 0], m: 2, usd: 6.38, issue: 0, tag: "Long goal" },
  { id: "w6", title: "Write a page about webhooks", state: "queued", repo: "docs-site", by: "Priya Nair", proof: ["Not checked yet", 0, 0], m: 4, usd: null, issue: 26 },
  { id: "w7", title: "Add a search to the delivery list", state: "queued", repo: "pocket-android", by: "Ines Carvalho", proof: ["Not checked yet", 0, 0], m: 12, usd: null, issue: 75 },
  { id: "w8", title: "Fix the duplicate email when a retry overlaps a reminder, which the request does not name", state: "waiting", repo: "billing-worker", by: "Jonas Hale", proof: ["Not checked yet", 0, 0], m: 41, usd: 2.64, issue: 71 },
  { id: "w9", title: "Add rate limiting to the public lookup route", state: "ready", repo: "ledger-api", by: "Maren Voss", proof: ["Verified", 4, 4], m: 96, usd: 3.12, issue: 430 },
  { id: "w10", title: "Show people what is late", state: "merged", repo: "storefront-web", by: "Maren Voss", proof: ["Verified", 2, 2], m: 102, usd: 3.3, issue: 0, tag: "Long goal" },
  { id: "w11", title: "Rotate the staging database password with a script", state: "waiting", repo: "ops-tooling", by: "Maren Voss", proof: ["Not proven", 3, 4], m: 190, usd: 1.46, issue: 45 },
  { id: "w12", title: "Make the delivery photo upload retry on a weak signal", state: "waiting", repo: "pocket-android", by: "Ines Carvalho", proof: ["Failed", 1, 3], m: 306, usd: 3.08, issue: 74 },
  { id: "w13", title: "Cache the most common searches for a minute", state: "closed", repo: "search-service", by: "Jonas Hale", proof: ["Failed", 2, 4], m: 15 * 1440, usd: 3.9, issue: 12, end: "given up" },
  { id: "w14", title: "Explain how credit notes work", state: "closed", repo: "docs-site", by: "Priya Nair", proof: ["Not checked yet", 0, 0], m: 51 * 1440, usd: null, issue: 0, end: "stopped" },
];
const at = (m: number): number => NOW - m * MIN;
const ENTRIES: NavEntry[] = [
  { id: "needs", label: "Needs you", icon: "inbox", href: "#needs", count: 22, hot: true }, { id: "work", label: "Work", icon: "work", href: "#work" }, { id: "repos", label: "Repositories", icon: "repo", href: "#repos" },
  { id: "deploys", label: "Deploys", icon: "ship", href: "#deploys" }, { id: "montrics", label: "Montrics", icon: "chart", href: "#montrics" }, { id: "settings", label: "Settings", icon: "gear", href: "#settings" },
];
const PERSON_MENU = [{ group: "Theme" }, { label: "System", checked: true }, { label: "Light", checked: false }, { label: "Dark", checked: false }, { group: "Density" }, { label: "Comfortable", checked: true }, { label: "Compact", checked: false }, "line" as const, { label: "Keys", icon: "key" as const, hint: "?" }, { label: "Sign out", harm: true }];

const MORE = { current: false, groups: [{ heading: "Places", items: [{ label: "Repositories", icon: "repo" as const, href: "#repos" }, { label: "Montrics", icon: "chart" as const, href: "#montrics" }, { label: "Settings", icon: "gear" as const, href: "#settings" }, ] }, { heading: "This Hub", items: PERSON_MENU.slice(0, 4) }] };
const Side = ({ current, onFold }: { current: string; onFold?: () => void }) => (
  <SideBar entries={ENTRIES} current={current} onFold={onFold}
    views={[{ label: "Mine", href: "#work?by=me", icon: "user" }, { label: "Ready to merge", href: "#work/ready", icon: "ready" }, { label: "Running", href: "#work/running", icon: "running" }, { label: "Billing, waiting", href: "#work/needs", icon: "save" }]}
    recent={[{ label: "ledger-api", href: "#repo/ledger-api" }, { label: "storefront-web", href: "#repo/storefront-web" }, { label: "search-service", href: "#repo/search-service" }]}
    org={{ name: "Fennelwick", menu: [{ label: "Fennelwick", checked: true }, { label: "Another organisation", checked: false }] }} runners={{ text: "3 runners live", tone: "ok", href: "#settings/runners" }} person={{ name: "Maren Voss", role: "Owner", menu: PERSON_MENU }} />
);

function workColumns(_select: boolean): Column<W>[] {
  const cols: Column<W>[] = [
    { key: "state", label: "State", w: 154, sortable: true, cell: (w) => <StateMark state={w.state} sub={w.end} /> },
    { key: "title", label: "Title", sortable: true, cell: (w) => <span className="lk-line"><a className="lk-name lk-cut" href={`#work/${w.id}`} title={w.title}>{w.title}</a>{w.tag ? <Tag>{w.tag}</Tag> : null}{w.issue ? <span className="lk-f3">#{w.issue}</span> : null}</span> },
    { key: "repo", label: "Repository", w: 132, from: 1280, sortable: true, cell: (w) => w.repo },
    { key: "proof", label: "Proof", w: 168, from: 1280, sortable: true, cell: (w) => <Proof label={w.proof[0]} n={w.proof[1]} total={w.proof[2]} over={w.state === "merged" || w.state === "closed"} compact /> },
    { key: "by", label: "Asked by", w: 100, from: 1400, sortable: true, cell: (w) => <Person name={w.by} /> },
    { key: "m", label: "Updated", w: 92, num: true, sortable: true, cell: (w) => <Time at={at(w.m)} now={NOW} /> },
    { key: "usd", label: "Cost", w: 96, from: 1400, num: true, sortable: true, cell: (w) => <Money usd={w.usd} /> },
  ];
  return cols;
}
const tabs = (cur: string): ReactNode => <Tabs label={`State ${cur}`} current={cur} tabs={[{ id: "all", label: "All", href: "#work", count: 123 }, { id: "queued", label: "Queued", href: "#work/queued", count: 3 }, { id: "running", label: "Running", href: "#work/running", count: 4 }, { id: "waiting", label: "Waiting", href: "#work/needs", count: 15 }, { id: "ready", label: "Ready to merge", href: "#work/ready", count: 5 }, { id: "merged", label: "Merged", href: "#work/merged", count: 90 }, { id: "closed", label: "Closed", href: "#work/closed", count: 6 }, { id: "rec", label: "Recurring", href: "#work/recurring", count: 3 }]} />;
const FILTERS = (): { key: string; label: string; options: { value: string; label: string }[]; value: string[]; onChange: (v: string[]) => void }[] => ["Repository", "Person", "Proof", "Age"].map((l) => ({ key: l, label: l, options: [{ value: "a", label: "First" }, { value: "b", label: "Second" }], value: [], onChange: () => undefined }));

function WorkPage({ compactBar }: { compactBar?: boolean }) {
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [sort, setSort] = useState<{ key: string; dir: "asc" | "desc" }>({ key: "m", dir: "desc" });
  return (
    <>
      {tabs("all")}
      {sel.size ? <BulkBar count={sel.size} onClear={() => setSel(new Set())} note="Only stopped or old work can be marked as seen"><Button icon="check" disabled reason="Only stopped or old work can be marked as seen">Mark as seen</Button><Button>Export</Button></BulkBar>
        : <FilterBar compact={compactBar} lead={<ViewMenu label="All work" views={[{ id: "all", label: "All work", href: "#work", current: true }, { id: "mine", label: "Mine", href: "#work?by=me" }]} />} filters={FILTERS()} search={{ value: "", onChange: () => undefined }}
          right={<><ColumnsMenu columns={[{ key: "a", label: "Attempts", on: false }, { key: "b", label: "Started", on: false }]} onToggle={() => undefined} /><Button kind="plain" icon="get">Export</Button></>} />}
      <div className="lk-scroll" tabIndex={0} aria-label="List of work">
        <DataTable label="Work" columns={workColumns(true)} rows={WORK} rowId={(w) => w.id} sort={sort} onSort={(key) => setSort({ key, dir: sort.key === key && sort.dir === "desc" ? "asc" : "desc" })} select={{ ids: sel, onChange: setSel, column: true }} hrefOf={(w) => `#work/${w.id}`}
          summary={(w) => ({ ...stateIcon(w.state), title: w.title, facts: `${STATE_WORD[w.state]} · ${w.repo} · ${ageText(at(w.m), NOW, false)}`, href: `#work/${w.id}` })} />
      </div>
    </>
  );
}

interface N { id: string; title: string; g: string; why: ReactNode; repo: string; by?: string; m: number; act: string; tag?: string; rev?: boolean }
const NEEDS: { g: string; label: string; note?: string; rows: N[] }[] = [
  { g: "harm", label: "Could cause harm", rows: [{ id: "n1", title: "Rotate the staging database password with a script", g: "alert", why: <span className="lk-line"><Proof label="Not proven" n={3} total={4} /><Tag icon="alert" tone="bad">High risk</Tag></span>, repo: "ops-tooling", m: 190, act: "Open the change" }] },
  { g: "ask", label: "Questions", note: "The work is paused until you answer", rows: [
    { id: "n2", title: "Which rate should it show: the day of the invoice, or today?", g: "ask", why: "A running job waits for it", repo: "storefront-web", by: "Priya Nair", m: 184, act: "Answer" },
    { id: "n3", title: "Should the total be rounded for each line, or once at the end?", g: "ask", why: "A running job waits for it", repo: "ledger-api", by: "Tomas Brandt", m: 43, act: "Answer" }] },
  { g: "yes", label: "Waiting for your yes", rows: [
    { id: "n4", title: "Send every customer one statement a month", g: "clock", why: "Builds by itself in 14m", repo: "billing-worker", m: 1, act: "Read the plan", tag: "Long goal" },
    { id: "n5", title: "Fix the duplicate email when a retry overlaps a reminder", g: "clock", why: "Wants to change the mail template", repo: "billing-worker", by: "Jonas Hale", m: 41, act: "Decide" }] },
  { g: "review", label: "Ready to review", rows: [
    { id: "n6", title: "Add rate limiting to the public lookup route", g: "pr", why: <Proof label="Verified" n={4} total={4} />, repo: "ledger-api", m: 96, act: "Review", rev: true },
    { id: "n7", title: "Make the tax rate lookup cache for five minutes", g: "pr", why: <Proof label="Not proven" n={2} total={3} />, repo: "ledger-api", by: "Tomas Brandt", m: 1610, act: "Review", rev: true }] },
  { g: "stop", label: "Stopped", rows: [{ id: "n8", title: "Let drivers work a whole day without signal", g: "stop", why: "The AI provider sign-in ran out", repo: "pocket-ios", m: 118, act: "Sign in again", tag: "Long goal" }] },
];
function NeedsState({ open, children }: { open: boolean; children: (view: ReactNode, panel: ReactNode) => ReactNode }) {
  const [openId, setOpenId] = useState<string | null>(open ? "n1" : null);
  const all = NEEDS.flatMap((g) => g.rows), cur = all.find((r) => r.id === openId);
  const cols: Column<N>[] = [
    { key: "what", label: "What", cell: (n, ctx) => <span className="lk-line">{ctx.slot(<Icon id={n.g as "alert"} tone={n.g === "alert" ? "bad" : n.g === "ask" || n.g === "clock" ? "warn" : "f2"} />)}<a className="lk-name lk-cut" href="#work/x" title={n.title}>{n.title}</a>{n.tag ? <Tag>{n.tag}</Tag> : null}</span> },
    { key: "why", label: "Why", w: 264, from: 1280, cell: (n) => n.why },
    { key: "repo", label: "Repository", w: 132, from: 1280, cell: (n) => n.repo },
    { key: "by", label: "Asked by", w: 100, from: 1400, cell: (n) => (n.by ? <Person name={n.by} /> : "") },
    { key: "m", label: "Waiting", w: 80, num: true, cell: (n) => <Time at={at(n.m)} now={NOW} ago={false} /> },
    { key: "act", label: "", w: 156, num: true, cell: (n) => { const b = <Button small onClick={() => toast({ text: `${n.act}: done` })}>{n.act}</Button>; return n.rev ? <span className="lk-late">{b}</span> : b; } },
  ];
  const view = (
    <>
      <Tabs label="Whose" current="all" tabs={[{ id: "all", label: "Everyone", href: "#needs", count: 22 }, { id: "mine", label: "Mine", href: "#needs/mine", count: 6 }]} />
      <FilterBar compact={!!cur} filters={FILTERS().slice(0, 2)} search={{ value: "", onChange: () => undefined }} />
      <div className="lk-scroll" tabIndex={0} aria-label="What waits">
          <DataTable label="Needs you" columns={cols} rows={[]} rowId={(n) => n.id} openId={openId} onPeek={(n) => setOpenId(n.id)} select={{ ids: new Set(), onChange: () => undefined, canSelect: (n) => n.g === "stop" }}
            summary={(n) => ({ icon: n.g === "alert" ? "alert" : n.g === "ask" ? "ask" : n.g === "clock" ? "clock" : n.g === "pr" ? "pr" : "stop", tone: n.g === "alert" ? "bad" : n.g === "ask" || n.g === "clock" ? "warn" : "f2", title: n.title, facts: `${n.repo} · ${ageText(at(n.m), NOW, false)}` })}
            groups={NEEDS.map((g) => ({ id: g.g, label: g.label, note: g.note, count: g.rows.length, rows: g.rows, action: g.g === "stop" ? <Button small kind="plain">Mark all 6 as seen</Button> : undefined }))} />
      </div>
    </>
  );
  const panel = (
    <>
      {cur ? (
        <SidePanel title={<span className="lk-mark"><Icon id="alert" tone="bad" /><span>Could cause harm</span></span>} full="#work/x" onClose={() => setOpenId(null)} foot={<Button kind="main">{cur.act}</Button>}>
          <div><h3 className="lk-say">{cur.title}</h3><p className="lk-facts"><Proof label="Not proven" n={3} total={4} /><Tag icon="alert" tone="bad">High risk</Tag></p></div>
          <section className="lk-field"><h3 className="lk-label">Result</h3><p>The change is built. Three promises are proven, and one is not: a password is written in the change.</p></section>
          <section className="lk-field"><h3 className="lk-label">What to do now</h3><p>Take the password out of the change before anybody pushes it. The branch is on this Hub only; it was not pushed.</p></section>
          <section className="lk-field"><h3 className="lk-label">Promises</h3><PromiseList items={[{ text: "The script sets a new staging password", state: "proven" }, { text: "The old password stops working after ten minutes", state: "proven" }, { text: "Every service that uses it gets the new one", state: "proven" }, { text: "No password is written to the log or the repository", state: "not" }]} /></section>
          <FactList items={[["Repository", "ops-tooling"], ["Asked by", "Maren Voss"], ["Updated", <Time key="u" at={at(190)} now={NOW} />], ["Cost", <Money key="c" usd={1.46} />]]} />
        </SidePanel>) : null}
    </>
  );
  return <>{children(view, panel)}</>;
}

function FrameView({ page, open }: { page: string; open: boolean }) {
  const [folded, setFolded] = useState(false);
  return (
    <div className="frameview lk-base">
      <NeedsOrWork page={page} open={open} folded={folded} setFolded={setFolded} />
      <ToastHost />
    </div>
  );
}
function NeedsOrWork({ page, open, folded, setFolded }: { page: string; open: boolean; folded: boolean; setFolded: (v: boolean) => void }) {
  const frame = (view: ReactNode, panel?: ReactNode): ReactNode => (
      <Frame folded={folded} side={<Side current={page === "needs" ? "needs" : "work"} onFold={() => setFolded(true)} />}
        top={<TopBar crumbs={[{ label: page === "needs" ? "Needs you" : "Work" }]} onSearch={() => undefined} onStart={() => undefined} quietStart={page === "needs" && open} unfold={folded ? () => setFolded(false) : undefined} />}
        phone={<PhoneBar current={page === "needs" ? "needs" : "work"} entries={[ENTRIES[0]!, ENTRIES[1]!, ENTRIES[3]!]} more={MORE} />}>
        {view}{panel}
      </Frame>);
  return page === "needs" ? <NeedsState open={open}>{(v, p) => frame(v, p)}</NeedsState> : <>{frame(<WorkPage />)}</>;
}

/* ---------- the long page ---------- */
const ONLY = new URLSearchParams(location.search).get("only");
const S = ({ id, title, text, children }: { id: string; title: string; text?: string; children: ReactNode }) => (ONLY && ONLY !== id ? null : <section id={id}><h2>{title}</h2>{text ? <p>{text}</p> : null}{children}</section>);
const PATCH: DiffLine[] = [
  { n: 1, sign: " ", text: 'import { find, hasKey, requireKey, type Request } from "./store";' }, { n: 2, sign: "+", text: 'import { allow, limit } from "./limit";' }, { n: 3, sign: " ", text: "" }, { n: 4, sign: " ", text: "/** The public lookup of one invoice by its number. */" },
  { n: 5, sign: "-", text: "export const lookup = (req: Request): Response => {" }, { n: 6, sign: "-", text: "  requireKey(req);" }, { n: 5, sign: "+", text: "export const lookup = async (req: Request): Promise<Response> => {" },
  { n: 6, sign: "+", text: "  if (!hasKey(req)) {" }, { n: 7, sign: "+", text: "    const wait = await allow(req.address, limit());" },
  ...Array.from({ length: 24 }, (_, i) => ({ n: 8 + i, sign: " " as const, text: `  // an unchanged line ${i + 1}` })),
  { n: 32, sign: "-", text: "  return Response.json(find(req.query.number));" }, { n: 32, sign: "+", text: "  return Response.json(find(req.query.number), { headers: { 'x-limit': String(limit()) } });" }, { n: 33, sign: " ", text: "};" },
];
const FILES: ChangeFile[] = [{ path: "src/lookup.ts", added: 9, removed: 2, patch: PATCH, mark: "risk" }, { path: "src/limit.ts", added: 24, removed: 0, patch: null, mark: "promise" }, { path: "test/lookup.test.ts", added: 41, removed: 0, patch: undefined }];
const LOGS: LogGroup[] = [
  { id: "a", step: "Read the task", state: "done", seconds: 19, lines: [{ text: "Read issue and 14 files under src/pages and src/lib", time: "09:01:02" }, { text: "The list keeps its filters in memory, so going back loses them", time: "09:01:10" }] },
  { id: "b", step: "Plan", state: "done", seconds: 48, lines: [{ text: "Three promises written, none of them checked yet", time: "09:01:40" }] },
  { id: "c", step: "Build", state: "broke", seconds: 353, lines: [{ text: "Added src/lib/address.ts with one hook, useAddress", time: "09:02:10" }, { text: "Ran the page tests: 41 passed, 1 failed", time: "09:04:20" }, { text: "invoices.test.tsx: clearing the filters leaves an empty q in the address", time: "09:04:21", tone: "bad" }] },
  { id: "d", step: "Check", state: "idle", seconds: null, lines: [] },
];
const WEEKS = Array.from({ length: 13 }, (_, i) => ({ key: `w${i}`, label: `${7 + i * 7 > 30 ? (i * 7 - 22) % 30 + 1 : 7 + i * 7} Nov`.replace(/^(\d+) Nov$/, (_, d) => `${d} ${i > 3 ? "Dec" : "Nov"}`), segments: [{ value: [3, 5, 4, 7, 6, 9, 4, 8, 11, 7, 12, 9, 5][i]!, text: String([3, 5, 4, 7, 6, 9, 4, 8, 11, 7, 12, 9, 5][i]!), rows: `w${i}` }, { value: [1, 0, 2, 1, 0, 3, 1, 1, 2, 0, 1, 2, 4][i]!, text: String([1, 0, 2, 1, 0, 3, 1, 1, 2, 0, 1, 2, 4][i]!), rows: `n${i}` }], partial: i === 12 }));

export function Parts() {
  const q = new URLSearchParams(location.search);
  return <><Sprite />{q.get("view") === "frame" ? <FrameView page={q.get("page") ?? "work"} open={q.get("open") === "1"} /> : <All />}</>;
}

function Reorderable() {
  const [ids, setIds] = useState(["a", "b", "c", "d"]);
  const name: Record<string, string> = { a: "Read the task", b: "Plan", c: "Build", d: "Check" };
  return <ReorderList label="Order of the steps" items={ids.map((id) => ({ id, label: name[id]! }))} onChange={setIds} />;
}

function All() {
  const [theme, setTheme] = useState(document.documentElement.dataset["theme"] ?? "light"), [density, setDensity] = useState(document.documentElement.dataset["density"] ?? "comfortable");
  const [dialog, setDialog] = useState<"start" | "confirm" | "typed" | null>(new URLSearchParams(location.search).get("show") === "dialog" ? "confirm" : null);
  const [on, setOn] = useState(true), [sel, setSel] = useState("a"), [rad, setRad] = useState("one"), [panel, setPanel] = useState(true), [open, setOpen] = useState(new URLSearchParams(location.search).get("show") === "menu");
  const [fold, setFold] = useState(false), [sheet, setSheet] = useState(false);
  const set = (k: "theme" | "density", v: string): void => { document.documentElement.dataset[k] = v; if (k === "theme") setTheme(v); else setDensity(v); };
  void open; void setOpen;
  useEffect(() => {
    const show = new URLSearchParams(location.search).get("show");
    if (show === "menu") document.querySelector<HTMLElement>('[data-testid="menu-button"]')?.click();
    if (show === "select") document.querySelector<HTMLElement>('[data-testid="select"]')?.click();
    if (show === "many") document.querySelectorAll<HTMLElement>('[data-testid="select"]')[1]?.click();
    if (show === "toast") { toast({ text: "Marked 3 as seen", undo: () => undefined }); toast({ text: "The Hub could not reach GitHub", error: true }); }
  }, []);
  return (
    <main className="pp lk-base">
      <h1>Loki Hub parts</h1>
      <div className="row"><Segmented label="Theme" value={theme} options={[{ value: "light", label: "Light" }, { value: "dark", label: "Dark" }]} onChange={(v) => set("theme", v)} />
        <Segmented label="Density" value={density} options={[{ value: "comfortable", label: "Comfortable" }, { value: "compact", label: "Compact" }]} onChange={(v) => set("density", v)} />
        <a href="?view=frame">The frame with Work</a><a href="?view=frame&page=needs&open=1">Needs you with its panel</a></div>

      <S id="marks" title="State marks, proof, counts, tags" text="One word per state. Colour is on the icon only. After Merged or Closed the proof icon turns grey.">
        <div className="row">{(["queued", "running", "waiting", "ready", "merged", "closed"] as WorkState[]).map((s) => <StateMark key={s} state={s} sub={s === "closed" ? "stopped" : undefined} />)}</div>
        <div className="row">{(["Verified", "Tested", "Not proven", "Failed", "Not checked yet", "Did not start"] as ProofLabel[]).map((p) => <Proof key={p} label={p} n={p === "Failed" ? 1 : 3} total={p === "Not checked yet" || p === "Did not start" ? 0 : 4} />)}<Proof label="Not proven" n={2} total={4} over /><Proof label="Not checked yet" compact /></div>
        <div className="row"><Count n={12} /><Count n={3} hot /><Count n={9999} /><Count n={12480} /><Tag>Long goal</Tag><Tag>Recurring</Tag><Tag icon="alert" tone="bad">High risk</Tag><Tag>Preview</Tag><Person name="Maren Voss" /></div>
        <div className="row"><Time at={NOW - 20_000} now={NOW} /><Time at={at(5)} now={NOW} /><Time at={at(180)} now={NOW} /><Time at={at(2880)} now={NOW} /><Time at={at(20 * 1440)} now={NOW} /><Time at={Date.UTC(2025, 11, 12)} now={NOW} />
          <Money usd={0.62} /><Money usd={168.7} /><Money usd={12400} tile /><Money usd={null} /><Money usd={null} missing="not measured" /></div>
      </S>

      <S id="buttons" title="Button" text="Four kinds, one height. A disabled button names its reason on hover. Busy ignores a second press.">
        <div className="row"><Button kind="main" icon="plus">Start</Button><Button>Quiet</Button><Button kind="plain">Plain</Button><Button kind="harm">Take back</Button><Button kind="harm" full>Take back</Button><Button small>Small</Button><Button active icon="filter">On</Button></div>
        <div className="row"><Button kind="main" busy>Starting</Button><Button busy>Saving</Button><Button disabled reason="Only the owner of this Hub can do this">Disabled</Button><Button kind="main" disabled reason="Fill in the title first">Disabled</Button>
          <IconButton label="More" icon="more" /><IconButton label="Copy" icon="copy" kind="quiet" /><IconButton label="Close" icon="x" small /><Button href="#parts" icon="ext">As a link</Button><a href="#parts">A link is a link</a><Fold label="A fold" open={fold} onToggle={() => setFold(!fold)} /></div>
      </S>

      <S id="menu" title="Menu, select, controls" text="Arrows move, Enter chooses, Escape closes and returns focus, typing jumps. More than 12 values adds a search field.">
        <div className="row"><MenuButton label="Actions" items={[{ label: "Copy link", icon: "copy", hint: "C" }, { label: "Open the change", icon: "ext" }, { group: "Move" }, { label: "Mark as seen", icon: "check", disabled: true }, "line", { label: "Take back", icon: "stop", harm: true }]} />
          <MenuButton ariaLabel="More" items={[{ label: "Rename" }, { label: "Delete", harm: true }]} /><MenuButton kind="quiet" label="Chosen" items={[{ label: "System", checked: false }, { label: "Light", checked: true }, { label: "Dark", checked: false }]} />
          <div className="lk-field lk-w1"><Select label="State" value={sel} onChange={setSel} options={[{ value: "a", label: "Alpha" }, { value: "b", label: "Bravo" }]} /></div>
          <div className="lk-field lk-w1"><Select label="Many" value={null} placeholder="Choose a repository" onChange={setSel} options={Array.from({ length: 16 }, (_, i) => ({ value: `r${i}`, label: `repository-${i + 1}` }))} /></div>
          <div className="lk-field lk-w1"><Select label="Off" value={null} disabled onChange={setSel} options={[]} /></div></div>
        <div className="row"><Checkbox label="Checked" checked={on} onChange={setOn} /><Checkbox label="Unchecked" checked={false} onChange={() => undefined} /><Checkbox label="Some" checked={false} indeterminate onChange={() => undefined} /><Checkbox label="Disabled" checked disabled onChange={() => undefined} />
          <Radio label="One" name="r" checked={rad === "one"} onChange={() => setRad("one")} /><Radio label="Two" name="r" checked={rad === "two"} onChange={() => setRad("two")} />
          <Switch label="On" checked={on} onChange={setOn} /><Switch label="Off" checked={false} onChange={() => undefined} /><Switch label="Disabled" checked={false} disabled onChange={() => undefined} />
          <Segmented label="Layout" value={sel} options={[{ value: "a", label: "Unified" }, { value: "b", label: "Side by side" }]} onChange={setSel} /></div>
      </S>

      <S id="fields" title="Field and text area" text="Label above, help and error below. Width follows the content, never the whole page.">
        <div className="grid2"><div className="col"><TextField label="Name" placeholder="A short name" help="Shown in the side bar" width="m" /><TextField label="Address" defaultValue="https://example.com" width="m" /><TextField label="Not valid" defaultValue="x" error="Use at least 3 characters" width="m" />
          <TextField label="Disabled" defaultValue="Cannot change" disabled width="m" /><TextField label="Read only" defaultValue="From the server" readOnly width="m" /></div>
          <div className="col"><TextArea label="Note" help="Loki reads this before it starts" placeholder="What should it do differently?" /><Field label="A custom field">{(p) => <input className="lk-in" {...p} placeholder="Anything" />}</Field>
            <Button kind="main" onClick={(e) => { if (!focusFirstInvalid((e.currentTarget as HTMLElement).closest(".grid2"))) toast({ text: "Nothing is missing" }); }}>Save (focuses the first missing field)</Button></div></div>
      </S>

      <S id="reorder" title="Reorder" text="A drag handle on each row. With keys: Space lifts, the arrows move, Space drops, Escape puts it back.">
        <div className="box w"><Reorderable /></div>
      </S>

      <S id="tabs" title="Tabs, filter bar, bulk bar" text="Underlined words with a Count. A tab with nothing in it is not drawn. A filter bar is one row; under 1280 px it becomes Filters.">
        <div className="box">{tabs("running")}</div>
        <div className="box"><FilterBar filters={FILTERS()} search={{ value: "", onChange: () => undefined }} lead={<ViewMenu label="All work" views={[{ id: "a", label: "All work", href: "#", current: true }, { id: "b", label: "Mine", href: "#" }]} />} right={<><ColumnsMenu columns={[{ key: "a", label: "Attempts", on: true }]} onToggle={() => undefined} /><Button kind="plain" icon="get">Export</Button></>} /></div>
        <div className="box"><FilterBar compact filters={FILTERS()} search={{ value: "", onChange: () => undefined }} /></div>
        <div className="box"><BulkBar count={3} onClear={() => undefined}><Button icon="check">Mark as seen</Button><Button>Export</Button></BulkBar></div>
      </S>

      <S id="table" title="Data table" text="Row 40 px, head 32 px. A row is selectable (checkbox column or in place of the icon), sortable heads, an open row has a bar at its edge. States below.">
        <div className="box h"><WorkPage /></div>
        <p className="cap">Needs you: grouped, the checkbox takes the place of the icon on hover, the open row stands in the panel.</p>
        <div className="box t"><NeedsState open>{(v, p) => <div className="lk-page"><div className="lk-view">{v}</div>{p}</div>}</NeedsState></div>
        <div className="grid2"><div><p className="cap">Loading</p><div className="box"><DataTable label="Loading" columns={workColumns(false)} rows={[]} rowId={(w) => w.id} loading /></div></div>
          <div><p className="cap">Empty by a filter</p><div className="box"><DataTable label="Empty" columns={workColumns(false)} rows={[]} rowId={(w) => w.id} empty={<Empty icon="search" title="No work matches these filters" action={<Button>Clear filters</Button>}>Take a filter away to see more.</Empty>} /></div></div>
          <div><p className="cap">Error</p><div className="box"><DataTable label="Error" columns={workColumns(false)} rows={[]} rowId={(w) => w.id} error={<ErrorNote title="The list could not be read" what="This Hub cannot reach its store." who="The Hub admin can fix this." details="ECONNREFUSED 127.0.0.1:5432" action={<Button>Try again</Button>} />} /></div></div></div>
        <p className="cap">List row (phone, panel, short lists)</p>
        <div className="box w"><ListRows label="Needs you"><ListGroup label="Questions" count={2} /><ListRow href="#x" icon="ask" tone="warn" title="Which rate should it show: the day of the invoice, or today?" facts="storefront-web · 3h" /><ListRow href="#x" icon="needs" tone="warn" title="Rotate the staging database password with a script" facts="Not proven 3 of 4 · ops-tooling · 3h" /><ListRow icon="merged" tone="f2" title="A row that opens nothing" facts="No arrow, not a link" /></ListRows></div>
      </S>

      <S id="touch" title="Copy, tip, sheet, figures, keyboards" text="Under 620 px a dialog is a sheet. A table of figures keeps its columns.">
        <CopyButton text="loki/issue-235" /><CopyButton text="loki/issue-235" iconOnly label="Copy the branch" /><Tip text="The time since the last change.">Updated</Tip>
        <Button onClick={() => setSheet(true)}>Open the sheet</Button>
        {sheet ? <Dialog title="A sheet" full onClose={() => setSheet(false)} foot={<Button kind="main" onClick={() => setSheet(false)}>Done</Button>}>
          {(["text", "email", "url", "search", "code", "number", "name", "secret"] as const).map((k) => <TextField key={k} kind={k} label={k} />)}
        </Dialog> : null}
        <DataTable figures label="Figures" columns={workColumns(false)} rows={WORK.slice(0, 3)} rowId={(w) => w.id} />
      </S>
      <S id="overlays" title="Side panel, dialog, toast" text="The panel stands beside a list from 1280 px and is a sheet on a phone. Dialogs trap focus, Escape cancels and focus returns.">
        <div className="row"><Button onClick={() => setDialog("start")}>Dialog</Button><Button onClick={() => setDialog("confirm")}>Confirm a harm act</Button><Button kind="harm" onClick={() => setDialog("typed")}>Type the name</Button>
          <Button onClick={() => toast({ text: "Marked 3 as seen", undo: () => undefined })}>Toast with Undo</Button><Button onClick={() => toast({ text: "The Hub could not reach GitHub", error: true })}>Error toast</Button><Button onClick={() => setPanel(!panel)}>{panel ? "Close" : "Open"} the panel</Button></div>
        <div className="box t"><div className="lk-page"><div className="lk-view"><p className="lk-pad lk-f3">The list stands here.</p></div>{panel ? <SidePanel label="Panel of the overlay demo" title="Could cause harm" full="#x" onClose={() => setPanel(false)} foot={<><Button kind="main">Open the change</Button><Button>Mark as seen</Button></>}><p className="lk-say">Rotate the staging database password with a script</p><FactList items={[["Repository", "ops-tooling"], ["Updated", "3h ago"]]} /></SidePanel> : null}</div></div>
        {dialog === "start" ? <Dialog title="Start" onClose={() => setDialog(null)} foot={<><Button onClick={() => setDialog(null)}>Cancel</Button><Button kind="main" onClick={() => setDialog(null)}>Start</Button></>}><TextArea label="What should Loki do?" placeholder="Describe it in your own words" /><Select label="Repository" value={null} placeholder="Choose" onChange={() => undefined} options={[{ value: "a", label: "ledger-api" }, { value: "b", label: "storefront-web" }]} /></Dialog> : null}
        {dialog === "confirm" ? <ConfirmDialog title="Take back billing-api from production?" say="The previous build goes live again. Work that ran on this build is not changed." verb="Take back" onClose={() => setDialog(null)} onConfirm={() => setDialog(null)} /> : null}
        {dialog === "typed" ? <ConfirmDialog title="Stop everything?" say="Every running piece of work on this Hub stops at once." verb="Stop everything" typeName="fennelwick" onClose={() => setDialog(null)} onConfirm={() => setDialog(null)} /> : null}
      </S>

      <S id="run" title="Stage line, log, change" text="The five steps in plain words. Engine names stay in the raw log.">
        <div className="col"><StageLine steps={[{ name: "Read the task", state: "done", seconds: 19 }, { name: "Plan", state: "done", seconds: 48 }, { name: "Build", state: "now", seconds: 353 }, { name: "Check", state: "skipped" }, { name: "Hand over", state: "idle" }]} attempt={{ n: 3, of: 3, items: [{ label: "Attempt 1" }, { label: "Attempt 2" }] }} />
          <StageLine steps={[{ name: "Read the task", state: "done", seconds: 19 }, { name: "Plan", state: "done", seconds: 48 }, { name: "Build", state: "done", seconds: 300 }, { name: "Check", state: "broke", seconds: 90 }, { name: "Hand over", state: "idle" }]} /></div>
        <LogView groups={LOGS} running name="Log" />
        <ChangeView files={FILES} pr={{ href: "#pr", label: "Open the pull request", short: "Pull request" }} />
      </S>

      <S id="numbers" title="Tiles and charts" text="Four tiles in a row at 1440, six from 1920, two on a phone. A chart has a fixed height and its labels stay 12 px.">
        <Tiles><Tile label="Delivered" value="41" href="#" change="+6 against the 30 days before" /><Tile label="Needs you" value="22" href="#" sample="oldest 19 days" /><Tile label="Time to delivered" state="few" sample="n = 3" /><Tile label="Cost per delivered piece" state="missing" /></Tiles>
        <Tiles flat><Tile label="Loading" state="loading" /><Tile label="Error" state="error" /><Tile label="A zero" value="0" /><Tile label="Large" value="$12.4k" change="-2 against the 30 days before" sample="median of 41" /></Tiles>
        <div className="grid2"><div><h3 className="lk-h2">Are we delivering, week by week?</h3><Columns id="demo" aria="Delivered by week, last 13 weeks." series={[{ name: "Delivered", hatch: "solid" }, { name: "Not delivered", hatch: "dots" }]} items={WEEKS} onOpen={() => undefined} /></div>
          <div><h3 className="lk-h2">By repository</h3><Bars aria="Delivered by repository" onOpen={() => undefined} items={[{ key: "a", label: "ledger-api", n: 12, text: "12", rows: "a" }, { key: "b", label: "storefront-web", n: 9, text: "9", rows: "b" }, { key: "c", label: "search-service", n: 4, text: "4", rows: "c" }]} />
            <h3 className="lk-h2">Under five points is a table</h3><Columns id="few" aria="Delivered by week." series={[{ name: "Delivered", hatch: "solid" }]} items={WEEKS.slice(0, 3)} onOpen={() => undefined} /></div></div>
      </S>

      <S id="states" title="Empty, loading, error, not allowed, note" text="Each is one part. Never a command line.">
        <div className="grid2"><div className="box"><Empty icon="inbox" title="Nothing waits on you" action={<a className="lk-btn" href="#x">See running work</a>}>New questions, plans and finished work show up here.</Empty></div>
          <div className="box"><Loading what="Reading work" rows={4} /></div>
          <div className="box"><ErrorNote what="This Hub cannot reach GitHub. The gh program is not installed on the Hub's machine." who="The Hub admin can fix this." action={<Button>Open Connections</Button>} details="Executable not found in $PATH: gh" /></div>
          <div className="col"><NotAllowed>Only the owner of this Hub can start work here. Ask Maren.</NotAllowed><Note icon="alert">Two checks wait for a person.</Note><Note tone="bad" icon="alert">A password is in the change.</Note><Note tone="ok" icon="check">Every promise is proven.</Note></div></div>
      </S>

      <S id="frame" title="Frame parts" text="Top bar, page head and the phone bar. The side bar is in the frame view.">
        <div className="box"><TopBar crumbs={[{ label: "Work", href: "#work" }, { label: "acme/billing-api", href: "#" }, { label: "Send every customer one statement a month" }]} onSearch={() => undefined} onStart={() => undefined} /></div>
        <div className="box"><div className="lk-pad"><PageHead title="Send every customer one statement a month" state="waiting" facts={<><span>billing-worker</span><span>Maren Voss</span><Time at={at(1)} now={NOW} /></>} actions={<><Button kind="main">Go</Button><Button>Change the plan</Button><MenuButton ariaLabel="More" items={[{ label: "Copy link", icon: "copy" }, "line", { label: "Stop", harm: true }]} /></>} /></div></div>
        <div className="box w"><PhoneBar current="work" entries={[ENTRIES[0]!, ENTRIES[1]!, ENTRIES[3]!]} more={MORE} /></div>
      </S>
      <ToastHost />
    </main>
  );
}
