import "./home-guard.ts";
// The two Helm charts with boxes off and on (13.4.0 runtime lane "charts"). Skips out loud when helm is missing. Renders only: nothing is applied to a cluster.
// Usage: bun runtime-charts.ts <repo root>   Prints "ok <name>" / "bad <name>" lines, exits 1 on any bad. No network, no cluster, no model.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = process.argv[2] ?? process.cwd();
const HELM = ["/opt/homebrew/bin/helm", "helm"].find((h) => spawnSync(h, ["version", "--short"], { encoding: "utf8" }).status === 0);
if (!HELM) { console.log("ok SKIP runtime-charts: helm is not installed"); process.exit(0); }
const home = mkdtempSync(join(tmpdir(), "loki-charts-"));
const env = { ...process.env, HOME: home, HELM_CACHE_HOME: join(home, "c"), HELM_CONFIG_HOME: join(home, "g"), HELM_DATA_HOME: join(home, "d") };
const run = (args: string[]) => { const r = spawnSync(HELM, args, { encoding: "utf8", env }); return { code: r.status, out: `${r.stdout}${r.stderr}` }; };
const A = join(ROOT, "deploy/helm/autonomi"), C = join(ROOT, "deploy/helm/control-plane");
const BOXES = ["--set", "boxes.enabled=true", "--set", "boxes.runtimeClassName=gvisor"];
const HUB = ["--set", "controlToken.existingSecret=tok"];
let failed = 0;
const check = (name: string, good: boolean, why = "") => { console.log(`${good ? "ok" : "bad"} ${name}${good ? "" : ` :: ${why.slice(0, 300)}`}`); if (!good) failed++; };

try {
  for (const [label, chart, extra] of [["autonomi default", A, []], ["autonomi boxes on", A, BOXES], ["control-plane default", C, HUB], ["control-plane stopper on", C, [...HUB, "--set", "stopper.enabled=true"]]] as [string, string, string[]][]) {
    const r = run(["lint", chart, ...extra]);
    check(`helm lint ${label}`, r.code === 0, r.out);
    const t = run(["template", "r", chart, ...extra]);
    check(`helm template ${label}`, t.code === 0, t.out);
  }
  const def = run(["template", "r", A]).out;
  check("default autonomi render holds no object with boxes in its name", !/^\s{2}name:.*boxes/im.test(def) && !/^kind: ValidatingAdmission/m.test(def), "found a boxes object");
  const on = run(["template", "r", A, ...BOXES]).out;
  check("boxes on: the namespace", /kind: Namespace\n[\s\S]*?name: default-boxes/.test(on) || /name: default-boxes/.test(on), on.slice(0, 200));
  check("boxes on: two service accounts", /name: r-autonomi-boxer\n/.test(on) && /name: r-autonomi-stopper\n/.test(on));
  const roles = on.split(/^---$/m).filter((d) => /^kind: Role$/m.test(d) && /-(boxer|stopper)$/m.test(d.match(/^  name: .*$/m)?.[0] ?? ""));
  check("boxes on: two roles and none has a secrets rule", roles.length === 2 && roles.every((d) => !/secrets/.test(d)), `${roles.length} roles`);
  check("boxes on: the deny policy", /boxes-deny-all/.test(on) && /podSelector: \{\}/.test(on));
  check("boxes on: the admission policy names the runtime class", /kind: ValidatingAdmissionPolicy\n/.test(on) && /runtimeClassName == 'gvisor'/.test(on));
  check("boxes on: the worker has LOKI_BOX_DRIVER, and no pod runs as the boxer account", /name: LOKI_BOX_DRIVER/.test(on) && !/serviceAccountName: r-autonomi-boxer/.test(on));
  check("boxes on: only the Control Plane mounts a cluster token", on.split(/^---$/m).filter((d) => /automountServiceAccountToken: true/.test(d)).every((d) => /serviceAccountName: r-autonomi-stopper/.test(d)));
  const bare = run(["template", "r", A, "--set", "boxes.enabled=true"]);
  check("boxes on with no runtime class fails with the sentence", bare.code !== 0 && /boxes\.enabled needs boxes\.runtimeClassName/.test(bare.out), bare.out);
  const lvl = run(["template", "r", A, "--set", "boxes.enabled=true", "--set", "boxes.allowContainerLevel=true"]);
  check("boxes on with allowContainerLevel renders", lvl.code === 0, lvl.out);
  // The wake CronJob for a Hub that sleeps: off by default, one CronJob on the team's schedule, the control token from the chart's own Secret.
  check("jobs wake is off by default: no CronJob", !/^kind: CronJob$/m.test(def), "a CronJob rendered by default");
  const wake = run(["template", "r", A, "--set", "jobs.wake.enabled=true", "--set", "jobs.wake.schedule=*/5 * * * *"]);
  const wakeDoc = wake.out.split(/^---$/m).find((d) => /^kind: CronJob$/m.test(d)) ?? "";
  check("jobs wake on: one CronJob on the written schedule", wake.code === 0 && (wake.out.match(/^kind: CronJob$/gm) ?? []).length === 1 && /schedule: "\*\/5 \* \* \* \*"/.test(wakeDoc), wake.out);
  check("jobs wake on: it posts to the Hub service /v1/jobs/read with the token from the control token Secret", /\/v1\/jobs\/read/.test(wakeDoc) && /-controlplane:/.test(wakeDoc) && /name: r-autonomi-control-token/.test(wakeDoc) && /secretKeyRef/.test(wakeDoc), wakeDoc);
  check("jobs wake on: the pod meets the restricted standard", /runAsNonRoot: true/.test(wakeDoc) && /allowPrivilegeEscalation: false/.test(wakeDoc) && /RuntimeDefault/.test(wakeDoc), wakeDoc);
  const long = run(["template", "a-release-name-of-forty-five-characters-long", A, "--set", "jobs.wake.enabled=true", "--set", "jobs.wake.schedule=*/5 * * * *", "--set", "imagePullSecrets[0].name=regcred"]);
  const longDoc = long.out.split(/^---$/m).find((d) => /^kind: CronJob$/m.test(d)) ?? "";
  const longName = longDoc.match(/^  name: (\S+)$/m)?.[1] ?? "";
  check("jobs wake on: a long release gives a CronJob name of 52 characters or less, and the pull secret is carried", longName.length > 0 && longName.length <= 52 && /- name: regcred/.test(longDoc), `${longName} ${long.out}`);
  const wakeBare = run(["template", "r", A, "--set", "jobs.wake.enabled=true"]);
  check("jobs wake on with no schedule fails with the sentence", wakeBare.code !== 0 && /jobs\.wake\.enabled needs jobs\.wake\.schedule/.test(wakeBare.out), wakeBare.out);
  const cp = run(["template", "r", C, ...HUB]).out;
  check("control-plane default has no Role", !/^kind: Role$/m.test(cp) && /automountServiceAccountToken: false/.test(cp));
  const cps = run(["template", "r", C, ...HUB, "--set", "stopper.enabled=true"]).out;
  check("control-plane stopper on: Role, token mounted, names set", /^kind: Role$/m.test(cps) && /automountServiceAccountToken: true/.test(cps) && /name: LOKI_BOX_DRIVER/.test(cps));
} finally {
  rmSync(home, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
