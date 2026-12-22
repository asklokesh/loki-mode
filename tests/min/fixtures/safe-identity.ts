// Agent identity: a token reads back to its claim; a changed role, an expired token and another key all read as null; two sessions of one run differ;
// names the outer process keeps to itself are absent from a session's environment. Usage: HOME=<throwaway> bun safe-identity.ts <repo root>
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
const root = process.argv[2] ?? process.cwd();
const home = mkdtempSync(join(tmpdir(), "loki-safe-identity-"));
process.env["HOME"] = home;
delete process.env["LOKI_CONTROL_TOKEN"];
let bad = 0;
const check = (name: string, ok: boolean): void => { console.log(`${ok ? "ok" : "bad"} ${name}`); if (!ok) bad++; };
try {
  const id = await import(`${root}/loki-ts/src/util/agent_identity.ts`);
  const sha = (s: string): string => createHash("sha256").update(s).digest("hex");
  const key = sha("owner-token-a"), other = sha("owner-token-b"), now = new Date();
  const claim = { v: 1 as const, run: "r1", session: "s1", role: "builder" as const, for: "pat", exp: Math.floor(now.getTime() / 1000) + 600 };
  const tok = id.mintAgentToken(key, claim);
  check("token reads back to its claim", JSON.stringify(id.readAgentToken(key, tok, now)) === JSON.stringify(claim));
  const [part, mac] = tok.slice(id.AGENT_TOKEN_PREFIX.length).split(".") as [string, string];
  const forged = { ...claim, role: "judge" };
  const changed = `${id.AGENT_TOKEN_PREFIX}${Buffer.from(JSON.stringify(forged)).toString("base64url")}.${mac}`;
  check("changed role reads as null", id.readAgentToken(key, changed, now) === null && part.length > 0);
  check("expired token reads as null", id.readAgentToken(key, id.mintAgentToken(key, { ...claim, exp: Math.floor(now.getTime() / 1000) - 1 }), now) === null);
  check("token of another key reads as null", id.readAgentToken(other, tok, now) === null);
  check("no key reads as null", id.readAgentToken(undefined, tok, now) === null);
  check("revoked claim reads as null", id.readAgentToken(key, tok, now, () => true) === null);
  check("run token prefix is not an agent token", id.readAgentToken(key, `lkr_${"a".repeat(8)}.1.b`, now) === null);
  check("roles of stages", id.roleOfStage("implement") === "builder" && id.roleOfStage("verify") === "checker" && id.roleOfStage("xreview") === "reviewer" && id.roleOfStage("plan") === "planner" && id.roleOfStage("other") === "judge");
  check("two sessions of one run get different ids", id.agentIdOf("r1", "s1") !== id.agentIdOf("r1", "s2"));
  const seat = { runId: "r1", sessionId: "s1", stage: "implement", provider: "claude", role: "builder", agentId: "r1/s1", forPerson: "pat", repoDir: home, runDir: null, cwd: home, box: "process" };
  const none = id.seatEnv(seat, {});
  check("no owner token: identity names, no token", none["LOKI_AGENT_ID"] === "r1/s1" && none["LOKI_AGENT_ROLE"] === "builder" && none["LOKI_AGENT_TOKEN"] === undefined);
  const owned = id.seatEnv(seat, { LOKI_CONTROL_TOKEN: "owner-token-a" });
  check("owner token: a token the Hub key reads", id.readAgentToken(key, owned["LOKI_AGENT_TOKEN"] ?? "", now)?.session === "s1");
  check("a run token never mints an agent token", id.seatEnv(seat, { LOKI_CONTROL_TOKEN: `lkr_${"a".repeat(8)}.1.b` })["LOKI_AGENT_TOKEN"] === undefined);
  check("an organisation's API token never mints an agent token", id.seatEnv(seat, { LOKI_CONTROL_TOKEN: "lkt_abc" })["LOKI_AGENT_TOKEN"] === undefined);
  check("agentSeated", id.agentSeated({ LOKI_AGENT_ROLE: "judge" }) && !id.agentSeated({ LOKI_AGENT_ROLE: "root" }) && !id.agentSeated({}));
  const { redactSecrets } = await import(`${root}/loki-ts/src/util/redact.ts`);
  check("token is redacted", !redactSecrets(`x ${tok} y`).includes(part));
  const { outer } = await import(`${root}/loki-ts/src/engine10/hooks.ts`);
  const { childEnv } = await import(`${root}/loki-ts/src/engine10/session.ts`);
  outer.outerOnlyEnv.push("LOKI_TRACE_ENDPOINT");
  process.env["LOKI_TRACE_ENDPOINT"] = "https://trace.invalid";
  const env = childEnv({ iterationId: "1", stage: "implement", brief: "x", tier: "development", limitS: 60, cwd: home, signal: new AbortController().signal }, { provider: "claude" });
  check("outer-only names are absent from childEnv", env["LOKI_TRACE_ENDPOINT"] === undefined);
} catch (e) {
  console.log(`bad fixture crashed: ${e instanceof Error ? e.message : String(e)}`);
  bad++;
} finally {
  rmSync(home, { recursive: true, force: true });
}
process.exit(bad > 0 ? 1 : 0);
