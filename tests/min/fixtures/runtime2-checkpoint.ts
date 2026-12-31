import "./home-guard.ts";
// bun tests/min/fixtures/runtime2-checkpoint.ts <repo root>: checkpoints kept off the machine (loki-ts/src/runner/ckpt). No network, no cloud, no model.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(process.argv[2] ?? ".");
const work = mkdtempSync(join(tmpdir(), "loki-runtime2-ckpt-"));
const home = join(work, "home");
mkdirSync(home);
process.env["HOME"] = home;
process.env["GIT_CONFIG_GLOBAL"] = join(home, ".gitconfig");
delete process.env["LOKI_E10_RUN_ID"];
delete process.env["LOKI_CHECKPOINT_STORE"];
const src = (p: string): string => join(root, "loki-ts", "src", p);
const { folderStore } = await import(src("runner/ckpt/folder.ts"));
const { s3Store } = await import(src("runner/ckpt/s3.ts"));
const { ckptConformance } = await import(src("runner/ckpt/conformance.ts"));
const { snapshotCommit, makeBundle, importBundle, applyCommit } = await import(src("runner/ckpt/bundle.ts"));
const { saveCheckpoint, readCheckpoints, checkpointLine, checkpointsFile } = await import(src("runner/ckpt/save.ts"));
const { checkpointName } = await import(src("runner/ckpt/types.ts"));
const { openCheckpointStore } = await import(src("runner/ckpt/open.ts"));

let bad = 0;
const say = (ok: boolean, name: string, why = ""): void => { if (!ok) bad++; console.log(`${ok ? "ok" : "bad"} ${name}${!ok && why ? `: ${why}` : ""}`); };
const git = (cwd: string, ...a: string[]): string => { const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t.invalid", "-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } }); if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`); return r.stdout; };

try {
  // stores
  for (const r of await ckptConformance(() => folderStore(join(work, `store-${Math.random().toString(36).slice(2)}`)))) say(r.ok, `folder store: ${r.name}`, r.why);
  const mem = new Map<string, Uint8Array>();
  const client = {
    async write(k: string, b: Uint8Array) { mem.set(k, b); },
    file(k: string) { return { exists: async () => mem.has(k), bytes: async () => mem.get(k)! }; },
    async list(o: { prefix: string }) { return { contents: [...mem].filter(([k]) => k.startsWith(o.prefix)).map(([key, b]) => ({ key, size: b.length })) }; },
    async delete(k: string) { mem.delete(k); },
  };
  for (const r of await ckptConformance(() => { mem.clear(); return s3Store({ bucket: "b", prefix: "p/q", client }); })) say(r.ok, `s3 store (stand-in client): ${r.name}`, r.why);
  say(s3Store({ bucket: "b", prefix: "p" }).where === "s3://b/p", "s3 store holds no client until the first call and where has no credential");
  say(openCheckpointStore({}) === null && openCheckpointStore({ LOKI_CHECKPOINT_STORE: "/tmp/x" } as NodeJS.ProcessEnv)?.kind === "folder" && openCheckpointStore({ LOKI_CHECKPOINT_STORE: "s3://bk/pre" } as NodeJS.ProcessEnv)?.kind === "s3", "openCheckpointStore picks by setting");

  // a repository, a clone
  const a = join(work, "a");
  mkdirSync(a);
  git(a, "init", "-q", "-b", "main");
  writeFileSync(join(a, "keep.txt"), "keep\n");
  writeFileSync(join(a, "gone.txt"), "gone\n");
  writeFileSync(join(a, ".gitignore"), "ignored.log\n");
  git(a, "add", "."); git(a, "commit", "-q", "-m", "one");
  const head0 = git(a, "rev-parse", "HEAD").trim();
  const b = join(work, "b");
  git(work, "clone", "-q", a, b);

  // snapshot leaves HEAD, branch and index as they were
  writeFileSync(join(a, "keep.txt"), "changed\n"); writeFileSync(join(a, "new.txt"), "new\n"); writeFileSync(join(a, "ignored.log"), "x\n"); rmSync(join(a, "gone.txt"));
  const before = git(a, "status", "--porcelain=v1") + git(a, "rev-parse", "HEAD", "--abbrev-ref", "HEAD") + git(a, "ls-files", "-s");
  const snap = snapshotCommit(a, "test");
  const after = git(a, "status", "--porcelain=v1") + git(a, "rev-parse", "HEAD", "--abbrev-ref", "HEAD") + git(a, "ls-files", "-s");
  say(before === after && git(a, "rev-parse", "HEAD").trim() === head0, "snapshotCommit leaves HEAD, branch and index as they were");
  const files = git(a, "ls-tree", "-r", "--name-only", snap).split("\n").filter(Boolean);
  say(files.includes("new.txt") && !files.includes("gone.txt") && !files.includes("ignored.log") && git(a, "rev-parse", `${snap}^`).trim() === head0, "snapshot holds the new file, not the deleted or ignored one, parent is HEAD");

  // round trip on a second clone: changed, deleted and new file
  const bytes = makeBundle(a, snap, head0);
  const imp = importBundle(bytes, { bareDir: join(work, "in.git"), alternates: b });
  say(imp.ok, "importBundle accepts a bundle whose base the clone has", imp.ok ? "" : imp.why);
  if (imp.ok) {
    const ap = applyCommit(b, join(work, "in.git"), imp.commit);
    say(ap.ok, "applyCommit applies the bundle", ap.ok ? "" : ap.why);
    say(readFileSync(join(b, "keep.txt"), "utf8") === "changed\n" && readFileSync(join(b, "new.txt"), "utf8") === "new\n" && !existsSync(join(b, "gone.txt")), "round trip: changed, new and deleted file all arrive");
    say(git(b, "rev-parse", "HEAD").trim() === head0, "applyCommit does not move HEAD");
  }

  // refusals
  const cut = importBundle(bytes.slice(0, Math.floor(bytes.length / 2)), { bareDir: join(work, "cut.git"), alternates: b });
  say(!cut.ok, "a truncated bundle is refused", "accepted");
  const big = importBundle(bytes, { bareDir: join(work, "big.git"), alternates: b, maxBytes: 10 });
  say(!big.ok && /limit/.test(big.why), "a bundle over the limit is refused", big.ok ? "accepted" : big.why);
  const lone = importBundle(bytes, { bareDir: join(work, "lone.git") });
  say(!lone.ok && !lone.why.includes("\n"), "a bundle whose prerequisite is missing is refused with one line", lone.ok ? "accepted" : lone.why);

  // the run folder is ignored by git in most repositories, and exists
  const ig = join(work, "ig");
  git(work, "clone", "-q", a, ig);
  writeFileSync(join(ig, ".gitignore"), ".loki/\n"); mkdirSync(join(ig, ".loki")); writeFileSync(join(ig, ".loki", "f"), "x\n"); writeFileSync(join(ig, ".env"), "K=v\n"); writeFileSync(join(ig, "new.txt"), "n\n");
  const igTree = git(ig, "ls-tree", "-r", "--name-only", snapshotCommit(ig, "ignored", [join(ig, ".env")])).split("\n");
  say(igTree.includes("new.txt") && !igTree.some((p) => p.startsWith(".loki") || p === ".env"), "a snapshot works with an ignored .loki, and leaves out what it is told to hide", igTree.join(","));

  // a hostile tree: a .git path and a link that leaves the folder
  const h = join(work, "h");
  git(work, "clone", "-q", a, h);
  mkdirSync(join(h, "sub")); symlinkSync("../../outside", join(h, "sub", "link"));
  git(h, "add", "-A"); git(h, "commit", "-q", "-m", "link");
  const hs = snapshotCommit(h, "hostile");
  const hi = importBundle(makeBundle(h, hs, head0), { bareDir: join(work, "h.git"), alternates: b });
  const refused = hi.ok ? applyCommit(b, join(work, "h.git"), hi.commit) : { ok: true as const };
  say(hi.ok && !refused.ok && !existsSync(join(b, "sub")), "applyCommit refuses a link that leaves the folder and writes nothing", refused.ok ? "applied" : "");

  // a planted token is held and stays local
  const tok = ["gh", "p_", "a1B2c3D4e5F6g7H8", "i9J0k1L2m3N4o5P6q7R8"].join("");
  writeFileSync(join(a, "config.env"), `API_TOKEN=${tok}\n`);
  const s2 = snapshotCommit(a, "planted");
  const bytes2 = makeBundle(a, s2, head0);
  const imp2 = importBundle(bytes2, { bareDir: join(work, "in2.git"), alternates: b });
  const runDir = join(work, "run"); mkdirSync(runDir);
  const store = folderStore(join(work, "kept"));
  if (imp2.ok) {
    const row = await saveCheckpoint({ run: "r1", attempt: "a1", runDir, bareDir: join(work, "in2.git"), commit: imp2.commit, base: head0, bytes: bytes2, store });
    say(row.held !== null && row.held.includes("config.env") && !row.held.includes(tok) && row.stored_at === null && (await store.list("runs/")).length === 0, "a bundle with a token-shaped value is held, stays local, the row names the file and not the value", JSON.stringify(row));
    say(!readFileSync(checkpointsFile(runDir), "utf8").includes(tok), "the record never holds the value");
  } else say(false, "planted bundle imports", imp2.why);

  // clean save, stored; second attempt under its own name; torn line skipped
  rmSync(join(a, "config.env"));
  const s3 = snapshotCommit(a, "clean"), bytes3 = makeBundle(a, s3, head0), imp3 = importBundle(bytes3, { bareDir: join(work, "in3.git"), alternates: b });
  if (imp3.ok) {
    const r1 = await saveCheckpoint({ run: "r1", attempt: "a1", runDir, bareDir: join(work, "in3.git"), commit: imp3.commit, base: head0, bytes: bytes3, store });
    const r2 = await saveCheckpoint({ run: "r1", attempt: "a2", runDir, bareDir: join(work, "in3.git"), commit: imp3.commit, base: head0, bytes: bytes3, store });
    say(r1.held === null && r1.stored_at !== null && r1.n === 2 && r2.n === 1, "a clean checkpoint is stored; n counts per attempt", JSON.stringify([r1, r2]));
    say((await store.get(checkpointName("r1", "a1", 2))) !== null && (await store.get(checkpointName("r1", "a2", 1))) !== null, "a second attempt writes under its own name");
    writeFileSync(checkpointsFile(runDir), readFileSync(checkpointsFile(runDir), "utf8") + '{"v":1,"run":"r1","att');
    say(readCheckpoints(runDir).length === 3, "a torn last line is skipped");
  } else say(false, "clean bundle imports", imp3.why);

  // overwrite refused
  await store.put("x/one", new Uint8Array([1]));
  let refusedPut = false; try { await store.put("x/one", new Uint8Array([2])); } catch { refusedPut = true; }
  say(refusedPut, "a put of the same name with other bytes is refused");

  // a store write that comes up short (a file size limit stands in for a filling disk) is not kept as a checkpoint
  const full = join(work, "full"), putter = join(work, "put.ts");
  writeFileSync(putter, `const { folderStore } = await import(${JSON.stringify(src("runner/ckpt/folder.ts"))});\ntry { await folderStore(${JSON.stringify(full)}).put("x/big", new Uint8Array(100000)); process.exit(0); } catch { process.exit(3); }\n`);
  const short = spawnSync("sh", ["-c", `trap "" XFSZ; ulimit -f 8; exec "$1" "$2"`, "sh", process.execPath, putter], { env: { ...process.env, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" } });
  say(short.status === 3 && !existsSync(join(full, "x", "big")), "a short write fails the put and keeps no truncated file", `status ${short.status}`);

  // a folder that turned into a file, and a file that turned into a folder
  const k = join(work, "k"), kc = join(work, "kc");
  git(work, "clone", "-q", a, k);
  mkdirSync(join(k, "d", "e"), { recursive: true }); writeFileSync(join(k, "d", "e", "x"), "x\n"); writeFileSync(join(k, "f"), "f\n");
  git(k, "add", "-A"); git(k, "commit", "-q", "-m", "shapes");
  git(work, "clone", "-q", k, kc);
  rmSync(join(k, "d"), { recursive: true }); writeFileSync(join(k, "d"), "file\n"); rmSync(join(k, "f")); mkdirSync(join(k, "f")); writeFileSync(join(k, "f", "y"), "y\n");
  const ks = snapshotCommit(k, "shapes"), ki = importBundle(makeBundle(k, ks, git(k, "rev-parse", "HEAD").trim()), { bareDir: join(work, "k.git"), alternates: kc });
  const ka = ki.ok ? applyCommit(kc, join(work, "k.git"), ki.commit) : ki;
  say(ka.ok && readFileSync(join(kc, "d"), "utf8") === "file\n" && readFileSync(join(kc, "f", "y"), "utf8") === "y\n", "applyCommit replaces a folder with a file and a file with a folder", ka.ok ? "" : ka.why);
  // a folder that cannot be replaced (it holds a file git does not track) stops the apply after it began: it is not "not applied"
  const kp = join(work, "kp");
  git(work, "clone", "-q", k, kp);
  git(kp, "checkout", "-q", "HEAD~0"); writeFileSync(join(kp, ".git", "info", "exclude"), "*.log\n");
  rmSync(join(kp, "d"), { recursive: true }); mkdirSync(join(kp, "d")); writeFileSync(join(kp, "d", "z.log"), "kept\n");
  const kq = ki.ok ? applyCommit(kp, join(work, "k.git"), ki.commit) : ki;
  say(!kq.ok && "partial" in kq && kq.partial === true, "applyCommit says when only part was written", JSON.stringify(kq));

  // the five sentences
  const t = new Date("2027-01-01T12:00:00Z"), at = (m: number): string => new Date(t.getTime() - m * 60_000).toISOString();
  const row = (o: Record<string, unknown>) => ({ v: 1, run: "r", attempt: "a", n: 1, commit: "c", bytes: 1, at: at(5), local: "l", store: null, stored_at: null, held: null, ...o });
  const w = { where: "/mnt/vol" };
  const eq = (name: string, got: string, want: string): void => say(got === want, name, `${got} != ${want}`);
  eq("sentence: no rows", checkpointLine([], t, null), "No checkpoint yet.");
  eq("sentence: stored", checkpointLine([row({ stored_at: at(5) })] as never, t, w), "Last checkpoint 5 minutes ago, kept at /mnt/vol.");
  eq("sentence: the store it was saved to", checkpointLine([row({ stored_at: at(5), store: "/old" })] as never, t, w), "Last checkpoint 5 minutes ago, kept at /old.");
  eq("sentence: no store", checkpointLine([row({ at: at(180) })] as never, t, null), "Last checkpoint 3 hours ago, on this machine only.");
  eq("sentence: older stored", checkpointLine([row({ stored_at: at(50), at: at(60) }), row({ n: 2 })] as never, t, w), "Last checkpoint 5 minutes ago; not saved off this machine since 2027-01-01 11:10 UTC.");
  eq("sentence: held", checkpointLine([row({ held: "a secret was found in x; the checkpoint stays on this machine" })] as never, t, w), "Last checkpoint 5 minutes ago, kept on this machine: a secret was found in x; the checkpoint stays on this machine.");
  void lstatSync;
} catch (e) { say(false, "fixture ran to the end", String(e)); }
finally { rmSync(work, { recursive: true, force: true }); }
process.exit(bad ? 1 : 0);
