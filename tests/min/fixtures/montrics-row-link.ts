import "./home-guard.ts";
// An opened row of the Montrics rows dialog links to its pull request. The dialog alone, built with Bun with the Hub's own style sheets and drawn in a browser whose every request is
// answered here: no server, no network. New file: control-montrics.ts asks the Hub and draws no dialog. Usage: bun montrics-row-link.ts <repo root> <scratch>
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { accountHome } from "./home-guard.ts";

const ROOT = process.argv[2]!, T = process.argv[3]!;
const ui = join(ROOT, "packages/control-plane/ui");
const say = (name: string, ok: boolean, got?: unknown): void => console.log(ok ? `PASS ${name}` : `FAIL ${name}: ${JSON.stringify(got)?.slice(0, 400)}`);

const entry = join(T, "entry.js");
// The sheets main.tsx loads: they give the dialog its width. Without them it takes its width from its table, which takes its columns from the dialog's width, and never settles.
writeFileSync(entry, `import ${JSON.stringify(join(ui, "src/styles/tokens.css"))};
import ${JSON.stringify(join(ui, "src/styles/parts.css"))};
import { createElement } from ${JSON.stringify(join(ui, "node_modules/react/index.js"))};
import { createRoot } from ${JSON.stringify(join(ui, "node_modules/react-dom/client.js"))};
import { MontricsRows } from ${JSON.stringify(join(ui, "src/components/MontricsRows.tsx"))};
window.closes = 0;
createRoot(document.getElementById("root")).render(createElement(MontricsRows, { address: "/v1/montrics/rows?measure=delivered", onClose: () => { window.closes++; } }));
`);
const built = await Bun.build({ entrypoints: [entry], target: "browser", external: ["/fonts/*"], define: { "process.env.NODE_ENV": '"production"' } });
if (!built.success) { console.log(`FAIL the dialog does not build: ${built.logs.join("; ").slice(0, 400)}`); process.exit(1); }
const js = await built.outputs.find((o) => o.path.endsWith(".js"))!.text(), css = await built.outputs.find((o) => o.path.endsWith(".css"))!.text();

const PR = "https://github.com/acme/api/pull/4";
const row = (title: string, pr_url: string | null, more: Record<string, unknown> = {}) => ({ kind: "run", id: title, title, repo: "acme/api", result: "delivered",
  tries: 1, usd: 1, priced: true, at: "2026-12-30T10:00:00Z", source_id: "src", run_id: `run-${title}`, piece_id: null, pr_url, ...more });
const ship = "ship-20261230T100000Z-abcdef";
const rows = [
  row("with https", PR), row("with none", null), row("with empty", ""), row("with http", "http://github.com/acme/api/pull/4"), row("with script", "javascript:alert(1)"),
  row("with password", "https://user:pass@github.com/acme/api/pull/4"), row("without a run", PR, { source_id: null, run_id: null }),
  row("a deploy", PR, { kind: "deploy", id: ship, result: "live", deployment: { repo: "github.com/acme/api", environment: "production", id: ship } }),
];
const answer = { measure: "delivered", name: "Delivered", say: "The rows.", total: rows.length, rows, next_cursor: null };

// The suite's HOME is a throwaway one; a browser Playwright installed is in the person's own cache.
const own = accountHome(), cache = own && join(own, process.platform === "darwin" ? "Library/Caches/ms-playwright" : ".cache/ms-playwright");
if (!process.env.PLAYWRIGHT_BROWSERS_PATH && cache && existsSync(cache)) process.env.PLAYWRIGHT_BROWSERS_PATH = cache;
const { chromium } = await import(join(ROOT, "packages/control-plane/node_modules/playwright-core/index.mjs"));
const system = [process.env.LOKI_UI_BROWSER, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find((p) => p && existsSync(p));
const browser = await chromium.launch(system ? { executablePath: system } : {}).catch(() => null);
if (!browser) { console.log("SKIP montrics row link: no Chromium or Chrome found"); process.exit(0); }
try {
  for (const [screen, viewport] of [["wide", { width: 1400, height: 900 }], ["short", { width: 700, height: 420 }]] as const) {
    const context = await browser.newContext({ viewport });
    await context.route("**/*", (route: any) => {
      const u = new URL(route.request().url());
      if (u.host !== "loki.test") return route.fulfill({ status: 200, contentType: "text/html", body: "" });
      if (u.pathname === "/") return route.fulfill({ contentType: "text/html", body: '<!doctype html><link rel="stylesheet" href="/app.css"><div id="root"></div><script type="module" src="/app.js"></script>' });
      if (u.pathname === "/app.js") return route.fulfill({ contentType: "text/javascript", body: js });
      if (u.pathname === "/app.css") return route.fulfill({ contentType: "text/css", body: css });
      if (u.pathname === "/v1/montrics/rows") return route.fulfill({ contentType: "application/json", body: JSON.stringify(answer) });
      return route.fulfill({ status: 404, contentType: "application/json", body: "{}" });
    });
    const page = await context.newPage();
    await page.goto("http://loki.test/");
    const open = page.locator('[data-testid="montrics-row-open"]'), link = open.getByRole("link", { name: "Open the pull request" });
    const show = async (title: string): Promise<void> => {
      await page.getByText(title, { exact: true }).first().click();
      await open.getByRole("heading", { name: title }).waitFor({ timeout: 10_000 });
    };
    await show("with https");
    const attrs = [await link.getAttribute("href"), await link.getAttribute("target"), await link.getAttribute("rel"), (await open.getByText("github.com", { exact: true }).count()) === 1];
    say(`${screen}: an https address shows the link and its host, in a new tab with noopener noreferrer`, JSON.stringify(attrs) === JSON.stringify([PR, "_blank", "noopener noreferrer", true]), attrs);
    await open.getByRole("link", { name: "Open the run page" }).focus();
    await page.keyboard.press("Tab");
    const next = await page.evaluate(() => document.activeElement?.textContent?.trim());
    say(`${screen}: Tab goes from the run page link to the pull request`, next === "Open the pull request", next);
    const popup = context.waitForEvent("page");
    await link.click();
    await (await popup).close();
    const after = [await page.locator("dialog[open]").count(), await page.evaluate(() => (window as any).closes), await link.count()];
    say(`${screen}: opening the pull request leaves the dialog open`, JSON.stringify(after) === "[1,0,1]", after);
    for (const title of ["with none", "with empty", "with http", "with script", "with password"]) {
      await show(title);
      const got = [await link.count(), await open.locator(`a[href*="pull/4"], a[href^="javascript:"]`).count(), (await open.innerText()).includes("pull/4")];
      say(`${screen}: a row ${title} shows no link and no raw address`, JSON.stringify(got) === "[0,0,false]", got);
    }
    await show("without a run");
    say(`${screen}: a row without a run still links its pull request`, (await link.count()) === 1 && (await open.getByRole("link", { name: "Open the run page" }).count()) === 0);
    await show("a deploy");
    say(`${screen}: a deploy row shows the deployment history and the pull request`, (await link.count()) === 1 && (await open.getByRole("link", { name: "Open exact deployment history" }).count()) === 1);
    await context.close();
  }
} finally {
  await browser.close();
}
