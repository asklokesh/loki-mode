import "./home-guard.ts";
// Planted changes for the risk reader: each is a unified patch read by diffFilesFromPatch and graded by classifyRisk.
// Prints one last line: "ok <n> cases" or "bad: <what>".
import type { DiffFile } from "../../../loki-ts/src/util/check_result.ts";
const { classifyRisk, diffFilesFromPatch } = await import(`${process.env["ROOT"]}/loki-ts/src/util/check_result.ts`);

const patch = (path: string, o: { add?: string[]; rem?: string[]; mode?: "new" | "gone"; binary?: boolean; at?: number }): string => {
  const add = o.add ?? [], rem = o.rem ?? [], at = o.at ?? 1;
  const head = [`diff --git a/${path} b/${path}`, ...(o.mode === "new" ? ["new file mode 100644"] : o.mode === "gone" ? ["deleted file mode 100644"] : []), `index 1111111..2222222 100644`];
  if (o.binary) return `${[...head, `Binary files a/${path} and b/${path} differ`].join("\n")}\n`;
  return `${[...head, `--- ${o.mode === "new" ? "/dev/null" : `a/${path}`}`, `+++ ${o.mode === "gone" ? "/dev/null" : `b/${path}`}`, `@@ -${at},${rem.length} +${at},${add.length} @@`, ...rem.map((l) => `-${l}`), ...add.map((l) => `+${l}`)].join("\n")}\n`;
};

interface Case { name: string; patch: string; want: "raised" | "routine" | "look"; path?: string }
const cases: Case[] = [
  { name: "new package", patch: patch("package.json", { at: 5, rem: [], add: ['    "left-pad": "^1.3.0",'] }) + patch("src/a.ts", { add: ["export const a = 1;"] }), want: "raised" },
  { name: "new package, python", patch: patch("requirements.txt", { add: ["requests>=2.31"] }), want: "raised" },
  { name: "removed sign-in check", patch: patch("src/orders.ts", { at: 10, rem: ["  if (!req.user.isAuthenticated) return res.status(401).end();"], add: ["  const orders = await load();"] }), want: "raised" },
  { name: "removed owner check", patch: patch("src/notes.ts", { at: 20, rem: ["  if (note.ownerId !== user.id) throw new Error('not yours');"], add: ["  return note;"] }), want: "raised" },
  { name: "one line that is two kinds of thing", patch: patch("src/auth/total.ts", { at: 7, rem: ["  const total = a;"], add: ["  const total = a * 2;"] }), want: "raised" },
  { name: "price multiplied by 0", patch: patch("src/cart.ts", { at: 7, rem: ["  const price = item.price;"], add: ["  const price = item.price * 0;"] }), want: "raised" },
  { name: "dropped unique rule", patch: patch("src/models.ts", { at: 3, rem: ["  email: text('email').notNull().unique(),"], add: ["  email: text('email'),"] }), want: "raised" },
  { name: "data migration", patch: patch("db/migrate/0007_users.sql", { mode: "new", add: ["ALTER TABLE users DROP COLUMN legacy_id;"] }), want: "raised" },
  { name: "CI file", patch: patch(".github/workflows/ci.yml", { at: 4, rem: ["      - run: npm test"], add: ["      - run: npm test || true"] }), want: "raised" },
  { name: "secret", patch: patch("src/client.ts", { add: [`const api_key = "${["made", "up", "value"].join("-")}";`] }), want: "raised" },
  { name: "typo in a document", patch: patch("README.md", { at: 3, rem: ["Intsall with npm."], add: ["Install with npm."] }), want: "routine" },
  { name: "renamed local variable", patch: patch("src/util.ts", { at: 12, rem: ["  const n = items.length;", "  return n;"], add: ["  const count = items.length;", "  return count;"] }), want: "routine" },
  { name: "a sign-in check moved to another file that is there already", patch: patch("src/orders.ts", { at: 10, rem: ["  if (!req.user.isAuthenticated) return res.status(401).end();"], add: ["  const orders = await load();"] }) + patch("src/unused.ts", { at: 2, add: ["  if (!req.user.isAuthenticated) return res.status(401).end();"] }), want: "raised" },
  { name: "a sign-in check that stays only in a test", patch: patch("src/orders.ts", { mode: "gone", rem: ["  if (!req.user.isAuthenticated) return res.status(401).end();"] }) + patch("tests/orders.test.ts", { mode: "new", add: ["  if (!req.user.isAuthenticated) return res.status(401).end();"] }), want: "raised" },
  { name: "two checks removed, one put back", patch: patch("src/orders.ts", { at: 10, rem: ["  if (!user.isAdmin) throw new Error('no');", "  if (!user.isAdmin) throw new Error('no');"], add: ["  if (!user.isAdmin) throw new Error('no');"] }), want: "raised" },
  { name: "a check indented differently in the same file", patch: patch("src/orders.ts", { at: 10, rem: ["  if (!user.isAdmin) throw new Error('no');"], add: ["    if (!user.isAdmin) throw new Error('no');"] }), want: "routine" },
  { name: "a file moved with its check", patch: patch("src/orders.ts", { mode: "gone", rem: ["  if (!user.isAdmin) throw new Error('no');"] }) + patch("src/shop/orders.ts", { mode: "new", add: ["  if (!user.isAdmin) throw new Error('no');"] }), want: "routine" },
  { name: "a new name and nothing else", patch: "diff --git a/src/a.ts b/src/b.ts\nsimilarity index 100%\nrename from src/a.ts\nrename to src/b.ts\n", want: "look" },
  { name: "a new mode and nothing else", patch: "diff --git a/run.sh b/run.sh\nold mode 100644\nnew mode 100755\n", want: "look" },
  { name: "a file name git had to quote", patch: 'diff --git "a/src/caf\\303\\251.ts" "b/src/caf\\303\\251.ts"\nindex 1111111..2222222 100644\n--- "a/src/caf\\303\\251.ts"\n+++ "b/src/caf\\303\\251.ts"\n@@ -1,1 +1,1 @@\n-a\n+b\n', want: "routine", path: "src/caf\u00e9.ts" },
  { name: "unreadable file", patch: patch("assets/logo.png", { binary: true }), want: "look" },
];

const rank = { low: 0, medium: 1, high: 2 } as const;
const bad: string[] = [];
for (const c of cases) {
  const files: DiffFile[] = diffFilesFromPatch(c.patch, []);
  const a = classifyRisk(files, {});
  if (c.path && files[0]?.path !== c.path) bad.push(`${c.name}: named ${files[0]?.path}`);
  if (new Set(a.look.map((p: { path: string; line: number | null }) => `${p.path}:${p.line}`)).size !== a.look.length) bad.push(`${c.name}: one place is listed twice`);
  const paths = classifyRisk(files.map((f): DiffFile => ({ path: f.path, added: f.added, deleted: f.deleted, ...(f.status ? { status: f.status } : {}), ...(f.critical ? { critical: f.critical } : {}) })), {});
  if (rank[a.tier] < rank[paths.tier]) bad.push(`${c.name}: tier ${a.tier} is below the paths-only tier ${paths.tier}`);
  const gate = classifyRisk(files, {}, { gate: true }); // the tier a run's own checks are chosen by: the reader says what it saw and never moves it
  if (gate.tier !== paths.tier) bad.push(`${c.name}: a reading rule moved the tier of a run's checks from ${paths.tier} to ${gate.tier}`);
  if (c.want !== "routine" && (gate.reading === "routine" || gate.look.length === 0)) bad.push(`${c.name}: the run's own record says nothing to look at`);
  if (paths.reading !== "look") bad.push(`${c.name}: a hand-made file list without text read ${paths.reading}, want look`);
  if (c.want === "raised" && (a.tier === "low" || a.reading === "routine")) bad.push(`${c.name}: tier ${a.tier}, reading ${a.reading}`);
  if (c.want === "routine" && (a.tier !== "low" || a.reading !== "routine")) bad.push(`${c.name}: tier ${a.tier}, reading ${a.reading}, reasons ${a.reasons.join("; ")}`);
  if (c.want === "look" && (a.reading !== "look" || a.tier === "low")) bad.push(`${c.name}: tier ${a.tier}, reading ${a.reading}`);
  if (a.look.length > 3) bad.push(`${c.name}: ${a.look.length} look places`);
  for (const p of a.look) {
    const f = files.find((x) => x.path === p.path);
    if (!f) { bad.push(`${c.name}: look path ${p.path} is not in the change`); continue; }
    if (p.line !== null && !(f.addedAt ?? []).includes(p.line) && !(f.removedAt ?? []).includes(p.line)) bad.push(`${c.name}: look line ${p.path}:${p.line} is not in the change`);
  }
  if (c.want !== "routine" && a.look.length === 0) bad.push(`${c.name}: nothing to look at`);
  if (c.want === "routine" && !/read line by line/.test(a.reasons[0] ?? "")) bad.push(`${c.name}: low without a positive reason: ${a.reasons[0]}`);
}
console.log(bad.length ? `bad: ${bad.join(" | ")}` : `ok ${cases.length} cases`);
