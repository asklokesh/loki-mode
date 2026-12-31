// SARIF 2.1.0, both ways: Loki findings to a SARIF log, and another scanner's log back to findings. Pure; no I/O, no network.
// Secret values are never emitted: secret findings carry only a label, and every free-text field is redacted.
import { createHash } from "node:crypto";
import { redactSecrets } from "../util/redact.ts";
import type { Severity } from "../supply/scanner.ts";

export type FindingKind = "secret" | "not-proven" | "wall" | "verify";

export interface Finding {
  kind: FindingKind;
  message: string;
  file?: string;
  line?: number;
  // Stable identity text for the fingerprint (for example the matched rule or claim); defaults to the message.
  key?: string;
}

const RULES: Record<FindingKind, { id: string; name: string; level: "error" | "note"; text: string }> = {
  secret: { id: "loki/secret-scan", name: "SecretScan", level: "error", text: "A secret-like value was detected." },
  "not-proven": { id: "loki/not-proven", name: "NotProven", level: "note", text: "A claim was not proven by the run." },
  wall: { id: "loki/wall-failure", name: "WallFailure", level: "error", text: "A Wall check failed." },
  verify: { id: "loki/verify-failure", name: "VerifyFailure", level: "error", text: "A verification step failed." },
};

const SCHEMA = "https://json.schemastore.org/sarif-2.1.0.json";

// Repo-relative, forward-slash, percent-encoded URI; null when the path is outside the repo or unusable.
export function sarifUri(file: string, repoRoot?: string): string | null {
  let p = file.replace(/\\/g, "/");
  if (repoRoot) {
    const root = repoRoot.replace(/\\/g, "/").replace(/\/+$/, "");
    if (root && p.startsWith(root + "/")) p = p.slice(root.length + 1);
  }
  const parts: string[] = [];
  for (const seg of p.split("/")) {
    if (seg === "" || seg === ".") continue;
    parts.push(seg);
  }
  if (p.startsWith("/") || /^[A-Za-z]:/.test(p) || parts.length === 0 || parts.includes("..")) return null;
  return parts.map((seg) => encodeURIComponent(seg)).join("/");
}

const sha = (s: string): string => createHash("sha256").update(s).digest("hex");

// Line numbers are excluded on purpose so the fingerprint survives line shifts.
export function findingFingerprint(f: Finding): string {
  const basis = f.kind === "secret" ? (f.key ?? "") : redactSecrets(f.key ?? f.message);
  return sha([RULES[f.kind].id, f.file ?? "", basis.trim().replace(/\s+/g, " ")].join("\0"));
}

export function toSarif(findings: Finding[], toolVersion = "0.0.0", repoRoot?: string): Record<string, unknown> {
  const used = [...new Set(findings.map((f) => f.kind))].map((k) => RULES[k]);
  const results = findings.map((f) => {
    const rule = RULES[f.kind];
    const text = f.kind === "secret" ? rule.text : redactSecrets(f.message);
    const result: Record<string, unknown> = {
      ruleId: rule.id,
      ruleIndex: used.indexOf(rule),
      level: rule.level,
      message: { text },
      partialFingerprints: { "lokiFinding/v1": findingFingerprint(f) },
    };
    const uri = f.file ? sarifUri(f.file, repoRoot) : null;
    if (uri) {
      const physicalLocation: Record<string, unknown> = { artifactLocation: { uri } };
      if (f.line && f.line > 0) physicalLocation.region = { startLine: f.line };
      result.locations = [{ physicalLocation }];
    }
    return result;
  });
  return {
    $schema: SCHEMA,
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "Loki Mode",
            version: toolVersion,
            informationUri: "https://www.autonomi.dev/",
            rules: used.map((r) => ({ id: r.id, name: r.name, shortDescription: { text: r.text } })),
          },
        },
        results,
      },
    ],
  };
}

// ---- the way back: a log from any scanner. Every string in it is data: clipped, redacted and only ever shown. ----
export interface ImportedFinding { key: string; tool: string; rule: string; file: string; line: number | null; severity: Severity; text: string }

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const word = (v: unknown, n: number): string => (typeof v === "string" ? redactSecrets(v).replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim().slice(0, n) : "");

/** The one place a SARIF result's weight becomes a Severity: a numeric security-severity when the log has one, else its level (SARIF's default is warning). */
function severityOf(result: Obj, rule: Obj): Severity {
  const n = Number(obj(result.properties)["security-severity"] ?? obj(rule.properties)["security-severity"]);
  if (Number.isFinite(n) && n > 0) return n >= 9 ? "critical" : n >= 7 ? "high" : n >= 4 ? "moderate" : "low";
  const level = result.level ?? obj(rule.defaultConfiguration).level ?? "warning";
  return level === "error" ? "high" : level === "warning" ? "moderate" : level === "note" ? "low" : "unknown";
}

function fileOf(uri: unknown): string {
  if (typeof uri !== "string") return "";
  let p = uri.replace(/^file:\/\//, "");
  try { p = decodeURIComponent(p); } catch { /* kept as written */ }
  p = p.replace(/\\/g, "/").replace(/^(\.\/|\/)+/, "");
  return p.split("/").includes("..") ? "" : word(p, 500);
}

function readLog(log: unknown, repo: string): { findings: ImportedFinding[]; not_read: string[]; whole: string[] } {
  const findings: ImportedFinding[] = [], not_read: string[] = [], seen = new Set<string>(), tools = new Set<string>(), partial = new Set<string>();
  const runs = obj(log).runs;
  if (!Array.isArray(runs)) return { findings, not_read: ["the file has no runs list, so it is not a SARIF log"], whole: [] };
  runs.forEach((r, ri) => {
    const run = obj(r), driver = obj(obj(run.tool).driver), tool = word(driver.name, 120), rules = arr(driver.rules).map(obj);
    if (!tool) { not_read.push(`run ${ri + 1}: it names no tool`); return; }
    tools.add(tool);
    // Rule packs (CodeQL) describe their rules under tool.extensions[], not the driver.
    const packs = arr(obj(run.tool).extensions).map((e) => arr(obj(e).rules).map(obj));
    if (arr(run.invocations).some((v) => obj(v).executionSuccessful === false)) { partial.add(tool); not_read.push(`run ${ri + 1} (${tool}): the run says it did not finish successfully`); } // its results are still read, but a missing finding is not a fixed one
    if (!Array.isArray(run.results)) { partial.add(tool); not_read.push(`run ${ri + 1} (${tool}): it has no results list`); return; }
    run.results.forEach((x, i) => {
      const res = obj(x), at = `run ${ri + 1} result ${i + 1}`;
      if (arr(res.suppressions).length > 0) { not_read.push(`${at}: suppressed in the file`); return; }
      if (res.kind === "open" || res.kind === "review") partial.add(tool); // undetermined: not a sign the finding is gone
      if (res.kind !== undefined && res.kind !== "fail") { not_read.push(`${at}: not a failure (${word(res.kind, 40)})`); return; }
      const comp = obj(obj(res.rule).toolComponent).index, own = typeof comp === "number" ? packs[comp] ?? [] : rules;
      const byIndex = typeof res.ruleIndex === "number" ? own[res.ruleIndex] : undefined;
      const rule = word(res.ruleId ?? obj(res.rule).id ?? byIndex?.id, 200);
      const loc = obj(obj(arr(res.locations)[0]).physicalLocation), file = fileOf(obj(loc.artifactLocation).uri);
      if (!rule || !file) { partial.add(tool); not_read.push(`${at} (${tool}): ${!rule ? "no rule" : "no file inside the repository"}`); return; }
      const start = obj(loc.region).startLine, line = typeof start === "number" && Number.isInteger(start) && start > 0 ? start : null;
      const key = sha([repo, tool, rule, file, line ?? ""].join("\0"));
      if (seen.has(key)) { not_read.push(`${at} (${tool}): same rule, file and line as an earlier result`); return; }
      seen.add(key);
      const message = obj(res.message);
      findings.push({ key, tool, rule, file, line, severity: severityOf(res, [own, rules, ...packs].flat().find((k) => k.id === rule) ?? byIndex ?? {}), text: word(message.text ?? message.markdown ?? message.id, 500) });
    });
  });
  return { findings, not_read, whole: [...tools].filter((t) => !partial.has(t)) };
}

export function fromSarif(log: unknown, repo: string): { findings: ImportedFinding[]; not_read: string[] } {
  const { findings, not_read } = readLog(log, repo);
  return { findings, not_read };
}
/** The tools whose runs were read whole: only for these does a finding's absence mean it is gone. */
export const toolsReadWhole = (log: unknown): string[] => readLog(log, "").whole;
