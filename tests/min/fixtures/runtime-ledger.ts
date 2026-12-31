import "./home-guard.ts";
// Fixture for the action ledger (engine10/publisher.ts) and the push script's find-pr mode and closed-by-a-person exit.
// Run: HOME=<throwaway> bun tests/min/fixtures/runtime-ledger.ts <repo root>. Fake send and look, a stub gh on PATH, no network, no model.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(process.argv[2] ?? ".");
const { publish, openIntents, readLedger, ledgerFile } = await import(join(root, "loki-ts/src/engine10/publisher.ts"));
const tmp = mkdtempSync(join(tmpdir(), "loki-ledger-"));
let bad = 0;
const say = (ok: boolean, name: string): void => { console.log(`${ok ? "ok" : "bad"} ${name}`); if (!ok) bad++; };
const plan = (dir: string, over: Record<string, unknown>) => ({ run: "r1", runDir: dir, act: "pr.open", step: "pr", intent: "loki/x", target: "loki/x", check: () => null, send: () => "sent", look: () => "absent" as never, ...over });
const fresh = (n: string): string => { const d = join(tmp, n); mkdirSync(d, { recursive: true }); return d; };

try {
  // 1. the intent row is on disk before send is called
  {
    const d = fresh("a"); let onDisk = false;
    await publish(plan(d, { act: "branch.push", send: () => { onDisk = readLedger(d).some((r: { step: string }) => r.step === "intent"); return 1; }, look: () => "done" }));
    say(onDisk, "intent row is on disk before send");
    say(existsSync(ledgerFile(d)), "rows go to actions.jsonl");
  }
  // 2. a send that throws with look done ends done; a second publish with the same key does not send
  {
    const d = fresh("b"); let sends = 0;
    const p = { send: () => { sends++; throw new Error("timed out"); }, look: () => "done" as never };
    const r1 = await publish(plan(d, p)), r2 = await publish(plan(d, p));
    say(r1.outcome === "done" && sends === 1, "a thrown send with look done ends done");
    say(r2.outcome === "done" && (r2 as { repeated: boolean }).repeated === true && sends === 1, "the same key does not send twice (repeated true)");
  }
  // 3. takes_key, send timed out, look absent: unknown, stays open
  {
    const d = fresh("c");
    const r = await publish(plan(d, { send: () => { throw new Error("timed out"); }, look: () => "not_done" }));
    say(r.outcome === "unknown", "takes_key with an absent look ends unknown");
    say(openIntents(d).length === 1, "unknown stays in openIntents");
    let again = 0;
    const r2 = await publish(plan(d, { send: () => { again++; return 1; }, look: () => "unknown" }));
    say(r2.outcome === "unknown" && again === 0, "unknown is never sent again while the look cannot tell");
    const r3 = await publish(plan(d, { send: () => { again++; return 1; }, look: () => "not_done" }));
    say(r3.outcome === "done" && again === 1, "a later start opens it once the look says it is not there");
  }
  // 4. repeat_safe in the same case ends not_done
  {
    const d = fresh("d");
    const r = await publish(plan(d, { act: "branch.push", send: () => { throw new Error("timed out"); }, look: () => "not_done" }));
    say(r.outcome === "not_done" && openIntents(d).length === 0, "repeat_safe with an absent look ends not_done");
  }
  // 5. check refusing: send is never called
  {
    const d = fresh("e"); let sent = false;
    const r = await publish(plan(d, { check: () => "the claim was taken over", send: () => { sent = true; return 1; } }));
    say(r.outcome === "not_done" && !sent, "check refusing means send is never called");
  }
  {
    const d = fresh("e-later-intent");
    const act = "deploy.run";
    await publish(plan(d, { act, check: () => "temporarily held", look: () => "not_done" }));
    try {
      await publish(plan(d, { act, check: () => { throw new Error("interrupted after intent"); }, look: () => "not_done" }));
    } catch { /* mimic the action process ending between the intent and result */ }
    let sent = false;
    const replay = await publish(plan(d, { act, look: () => "not_done", send: () => { sent = true; } }));
    say(replay.outcome === "unknown" && !sent, "a previous refusal cannot clear a later unresolved deploy intent");
  }
  // 6. rows carry no body or token
  {
    const d = fresh("f"); const events: string[] = [];
    await publish(plan(d, { send: () => "ghp_SECRETSECRETSECRETSECRET12345678", look: () => "done", emit: (t: string, data: Record<string, unknown>) => events.push(t + JSON.stringify(data)) }));
    say(!readFileSync(ledgerFile(d), "utf8").includes("ghp_") && events.length === 2 && !events.join("").includes("ghp_"), "rows and events hold no send value");
  }
  // 7. stub gh on PATH: find-pr prints CLOSED, push-pr opens none
  {
    const bin = fresh("bin"), repo = fresh("repo"), log = join(tmp, "gh.log");
    writeFileSync(join(bin, "gh"), `#!/bin/sh\necho "gh $*" >> "${log}"\ncase "$*" in\n  *"pr list"*) echo "CLOSED https://github.com/acme/calc/pull/7" ;;\n  *"pr create"*) echo CREATED >> "${log}"; echo https://github.com/acme/calc/pull/8 ;;\n  *"permissions.push"*) echo true ;;\n  *"git/ref/heads"*) git -C "${repo}" rev-parse HEAD ;;\n  *) echo ok ;;\nesac\n`);
    chmodSync(join(bin, "gh"), 0o755);
    const g = (a: string[]) => spawnSync("git", a, { cwd: repo, encoding: "utf8" });
    g(["init", "-q", "-b", "loki/x"]); g(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "c"]);
    writeFileSync(join(tmp, "body.md"), "body\n");
    const env = { PATH: `${bin}:${process.env.PATH}`, HOME: join(tmp, "home"), TMPDIR: tmp, _LOKI_ORIGIN_PINNED: "1", _LOKI_PINNED_ORIGIN: "https://github.com/acme/calc.git", LOKI_PR_FORK: "0" };
    mkdirSync(env.HOME, { recursive: true });
    const sh = join(root, "autonomy/lib/engine10-push.sh");
    const f = spawnSync("bash", [sh, "find-pr", "loki/x"], { env, encoding: "utf8" });
    say(/^CLOSED https:\/\/github\.com\/acme\/calc\/pull\/7$/m.test(f.stdout ?? ""), `find-pr prints CLOSED for a closed pull request (rc ${f.status})`);
    const p = spawnSync("bash", [sh, "push-pr", repo, "loki/x", "t", join(tmp, "body.md")], { env, encoding: "utf8" });
    const made = existsSync(log) && readFileSync(log, "utf8").includes("CREATED");
    say(p.status === 8 && /pr closed by a person: https:\/\/github\.com\/acme\/calc\/pull\/7/.test(p.stdout ?? "") && !made, `push-pr opens none for a closed one (rc ${p.status})`);
    // a merged one is no refusal: new commits on the branch get a new pull request
    writeFileSync(join(bin, "gh"), readFileSync(join(bin, "gh"), "utf8").replace("CLOSED https", "MERGED https"));
    const m = spawnSync("bash", [sh, "push-pr", repo, "loki/x", "t", join(tmp, "body.md")], { env, encoding: "utf8" });
    say(m.status === 0 && readFileSync(log, "utf8").includes("CREATED") && (m.stdout ?? "").includes("/pull/8"), `push-pr opens a new one after a merge (rc ${m.status})`, (m.stdout ?? "") + (m.stderr ?? ""));
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
process.exit(bad ? 1 : 0);
