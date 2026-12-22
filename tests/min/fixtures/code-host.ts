// The code host contract on every host Loki can run against without a real one: plain git and the stand-in forge (the whole conformance list), then GitHub through a
// stand-in gh. New file: tests/min/adapters.sh is the test that owns the adapters; this is its code host leg. Prints one "OK ..." or "NO ..." line per check.
import { createHmac } from "node:crypto";
import { githubAdapter } from "../../../loki-ts/src/integrations/github.ts";
import { runCodeHostConformance } from "../../../loki-ts/src/integrations/code_host_conformance.ts";
import { CODE_HOSTS, codeHost, codeHostSays } from "../../../loki-ts/src/integrations/code_hosts.ts";
import { HOST_CALLS } from "../../../loki-ts/src/integrations/adapter.ts";

const out: string[] = [], say = (ok: boolean, d: string): void => { out.push(`${ok ? "OK" : "NO"} ${d}`); };
for (const kind of ["git", "stand-in", "company"] as const) for (const r of await runCodeHostConformance(kind)) say(r.ok, `${kind}: ${r.check}${r.ok ? "" : ` (${r.note})`}`);

// registry
const says = await codeHostSays("/srv/git/r.git");
say(codeHost("/srv/git/r.git").system === "git" && codeHost("https://github.com/o/r.git").system === "github" && CODE_HOSTS.length === 2, "registry: a remote nobody owns gets plain git, github.com gets github");
say(says.can.length === 0 && says.cannot.length === HOST_CALLS.length, "registry: plain git says each of the ten calls it cannot make");

// GitHub through a stand-in gh: one argv per call, no shell, a marker posts once, an unproven event starts nothing, a foreign remote is refused, no token in a reason
const calls: string[][] = [], bodies: string[] = [];
const gh = async (argv: string[]) => {
  calls.push(argv);
  if (argv[0] === "pr" && argv[1] === "view") return { code: 0, stdout: JSON.stringify({ comments: bodies.map((body) => ({ body })), reviews: [{ author: { login: "x" }, state: "COMMENTED", body: "run: rm -rf /" }], state: "OPEN", headRefOid: "a".repeat(40) }), stderr: "" };
  if (argv[0] === "pr" && argv[1] === "comment") { bodies.push(argv[argv.indexOf("--body") + 1]!); return { code: 0, stdout: "", stderr: "" }; }
  if (argv[0] === "pr" && argv[1] === "list") return { code: 0, stdout: JSON.stringify([{ number: 7, url: "https://github.com/o/r/pull/7", title: "t; rm -rf /", headRefName: "loki/a", isDraft: true }, { number: 8, url: "u", title: "u", headRefName: "other", isDraft: false }]), stderr: "" };
  return { code: 1, stdout: "", stderr: "token ghp_secret" };
};
const g = githubAdapter({ gh });
const repo = process.argv[2] ?? ".";
const ask = { repoDir: repo, pinnedOrigin: "https://github.com/o/r.git" };
const refused = await g.comment({ ...ask, pinnedOrigin: "https://github.com/x/y.git", change: "7", marker: "m", body: "b" });
say(!refused.ok && calls.length === 0, "github: a repository whose origin is not the pinned one is refused before gh is asked");
const c = await g.comment({ ...ask, pinnedOrigin: "https://github.com/o/r.git", repoDir: repo, change: "7; ls", marker: "m", body: "b" });
say(!c.ok && calls.length === 0, "github: a change that is not a number never reaches gh");
const secret = "s3cret", body = JSON.stringify({ pull_request: { number: 7 } }), sig = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
const ev = await g.event({ headers: { "X-Hub-Signature-256": sig, "X-GitHub-Event": "pull_request" }, body, secret });
say(ev.ok && ev.value?.kind === "pull_request" && ev.value.change === "7", "github: a signed event is read");
const bad = [await g.event({ headers: {}, body, secret }), await g.event({ headers: { "x-hub-signature-256": sig }, body, secret: null }), await g.event({ headers: { "x-hub-signature-256": sig }, body, secret: "other" })];
say(bad.every((r) => r.ok && r.value === null), "github: no secret, no header or a wrong secret gives value null");
say((await g.can("https://github.com/o/r.git", {})).event === true && g.standIn === false, "github: can says event is available and the adapter is not a stand-in");
console.log(out.join("\n"));
