// Where the sealed secret documents are kept (#1007). secrets.ts seals, expires, masks and hands values to steps; it asks this file only to read, write
// and remove one document by key, so the place can be a file, the system keychain, Kubernetes or a company vault (the command store).
//   key: "<repoPart>/<target>.<environment>"     doc: the JSON text secrets.ts writes, every value already sealed
// A document or value is never an argument of a child process: it goes over stdin. A read is tried three times with a short wait; a store that still
// cannot answer throws one plain sentence, so the broker gives no value (it fails closed) and the step says why.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { spawnSync } from "node:child_process";
import { maskOutbound } from "../util/redact.ts";
import { writeAtomic } from "../util/repo_record.ts";

export interface SecretStore {
  readonly name: "file" | "keychain" | "kubernetes" | "command";
  /** True when the program it talks to is a script made for a test, not the real service. */
  readonly standIn: boolean;
  read(key: string): string | null;
  write(key: string, doc: string): void;
  remove(key: string): void;
}

/** Holds secrets/ (the file store) and keys/ (the sealing key). LOKI_SECRET_HOME moves both where HOME does not outlive the process: the chart sets it to a volume. */
export const lokiHome = (env: NodeJS.ProcessEnv): string => env["LOKI_SECRET_HOME"] || join(env["HOME"] || homedir(), ".loki");
const TRIES = 3;
const CALL_MS = 20_000;
const KEY = /^[A-Za-z0-9%._~!*'()-]+\/[^/\\"\n\0]+\.[a-z]+$/;
const keyOk = (key: string): void => {
  if (!KEY.test(key) || key.split("/").some((s) => s === "." || s === "..")) throw new Error(`"${key}" is not a secret key Loki can keep`);
};
const waitMs = (env: NodeJS.ProcessEnv): number => {
  const n = Number(env["LOKI_SECRET_WAIT_MS"]);
  return Number.isFinite(n) && n >= 0 ? n : 250;
};
const sleep = (ms: number): void => {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};
/** What a child of a store needs to find its tool and its own login settings, and nothing else of this environment. */
const childEnv = (env: NodeJS.ProcessEnv): Record<string, string> =>
  Object.fromEntries(Object.entries(env).filter(([k, v]) => v !== undefined && (["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "KUBECONFIG", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"].includes(k) || /^(LOKI_SECRET_|VAULT_)/.test(k))) as [string, string][]);
const oneLine = (s: string): string => maskOutbound(s).replace(/\s+/g, " ").trim().slice(0, 140);

interface Called { code: number; out: string; err: string }
function call(argv: readonly string[], input: string, env: NodeJS.ProcessEnv): Called {
  const r = spawnSync(argv[0]!, argv.slice(1), { input, env: childEnv(env), encoding: "utf8", timeout: CALL_MS, maxBuffer: 4_000_000 });
  if (r.error) return { code: 127, out: "", err: r.error.message };
  return { code: r.status ?? 1, out: r.stdout ?? "", err: r.stderr ?? "" };
}
/** Tries a call up to three times with a short wait. `answer` returns the result, or a reason to try again; an exception from it is final. */
function tried<T>(store: string, env: NodeJS.ProcessEnv, once: () => { done: T } | { again: string }): T {
  let why = "";
  for (let i = 0; i < TRIES; i++) {
    if (i > 0) sleep(waitMs(env) * i);
    const r = once();
    if ("done" in r) return r.done;
    why = r.again;
  }
  throw new Error(`The secret store (${store}) did not answer after ${TRIES} tries, so no value was given${why ? `: ${oneLine(why)}` : ""}.`);
}

// ---------- file ----------

export const fileKeyPath = (key: string, env: NodeJS.ProcessEnv): string => {
  keyOk(key);
  const at = key.indexOf("/");
  return join(lokiHome(env), "secrets", key.slice(0, at), `${key.slice(at + 1)}.json`);
};
function privateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}
function fileStore(env: NodeJS.ProcessEnv): SecretStore {
  return {
    name: "file",
    standIn: false,
    read: (key) => {
      const f = fileKeyPath(key, env);
      return existsSync(f) ? readFileSync(f, "utf8") : null;
    },
    write: (key, doc) => {
      const f = fileKeyPath(key, env);
      privateDir(join(lokiHome(env), "secrets"));
      privateDir(dirname(f));
      writeAtomic(f, doc);
    },
    remove: (key) => {
      const f = fileKeyPath(key, env);
      if (existsSync(f)) unlinkSync(f);
    },
  };
}

// ---------- command: a company vault joins here ----------

/** LOKI_SECRET_COMMAND is called as `<executable> get|put|delete <key>`: the document on stdout (get) or stdin (put); exit 3 means not there. */
function commandStore(env: NodeJS.ProcessEnv, standIn: boolean): SecretStore {
  const exe = env["LOKI_SECRET_COMMAND"];
  if (!exe) throw new Error("LOKI_SECRET_STORE is command, so LOKI_SECRET_COMMAND must name the program that keeps the secrets");
  const run = (verb: string, key: string, input: string): Called => {
    keyOk(key);
    return call([exe, verb, key], input, env);
  };
  return {
    name: "command",
    standIn,
    read: (key) => tried<string | null>("command", env, () => {
      const r = run("get", key, "");
      if (r.code === 0 && r.out === "") return { again: "it answered with nothing; exit 3 says a key is not there" }; // read as "not there", the next write would lose what is kept
      return r.code === 0 ? { done: r.out } : r.code === 3 ? { done: null } : { again: r.err };
    }),
    write: (key, doc) => tried<void>("command", env, () => {
      const r = run("put", key, doc);
      return r.code === 0 ? { done: undefined } : { again: r.err };
    }),
    remove: (key) => tried<void>("command", env, () => {
      const r = run("delete", key, "");
      return r.code === 0 || r.code === 3 ? { done: undefined } : { again: r.err };
    }),
  };
}

// ---------- kubernetes ----------

const secretName = (key: string): string => `loki-${createHash("sha256").update(key).digest("hex").slice(0, 32)}`;
function kubernetesStore(env: NodeJS.ProcessEnv, standIn: boolean): SecretStore {
  const ns = env["LOKI_SECRET_NAMESPACE"] || "loki";
  const kubectl = (args: string[], input: string): Called => call(["kubectl", "-n", ns, ...args], input, env);
  const gone = (r: Called): boolean => /\(NotFound\)/.test(r.err); // kubectl's own word for it, never a login helper that was "not found"
  return {
    name: "kubernetes",
    standIn,
    read: (key) => {
      keyOk(key);
      return tried<string | null>("kubernetes", env, () => {
        const r = kubectl(["get", "secret", secretName(key), "-o", "jsonpath={.data.doc}"], "");
        if (r.code === 0) return { done: r.out.trim() === "" ? null : Buffer.from(r.out.trim(), "base64").toString("utf8") };
        return gone(r) ? { done: null } : { again: r.err };
      });
    },
    write: (key, doc) => {
      keyOk(key);
      const manifest = JSON.stringify({ apiVersion: "v1", kind: "Secret", metadata: { name: secretName(key), namespace: ns, labels: { "app.kubernetes.io/managed-by": "loki" } }, type: "Opaque", data: { doc: Buffer.from(doc, "utf8").toString("base64") } });
      tried<void>("kubernetes", env, () => {
        const r = kubectl(["apply", "-f", "-"], manifest);
        return r.code === 0 ? { done: undefined } : { again: r.err };
      });
    },
    remove: (key) => {
      keyOk(key);
      tried<void>("kubernetes", env, () => {
        const r = kubectl(["delete", "secret", secretName(key), "--ignore-not-found"], "");
        return r.code === 0 || gone(r) ? { done: undefined } : { again: r.err };
      });
    },
  };
}

// ---------- keychain ----------

const SERVICE = "loki-secrets";
/** macOS: `security -i` reads its commands from stdin, so the document (as base64, one line) is never an argument. Linux: secret-tool reads the value from stdin. */
function keychainStore(env: NodeJS.ProcessEnv, standIn: boolean): SecretStore {
  const mac = process.platform === "darwin";
  const quoted = (key: string): string => {
    keyOk(key);
    return `"${key}"`;
  };
  const security = (line: string): Called => call(["security", "-i"], `${line}\nexit\n`, env);
  const bad = (r: Called): boolean => r.code !== 0 || /^security:|error|SecKeychain/i.test(r.err);
  const none = (r: Called): boolean => /could not be found|not found|The specified item/i.test(r.err + r.out);
  return {
    name: "keychain",
    standIn,
    read: (key) => tried<string | null>("keychain", env, () => {
      if (mac) {
        const r = security(`find-generic-password -s ${SERVICE} -a ${quoted(key)} -w`);
        if (none(r)) return { done: null };
        const t = r.out.trim();
        return bad(r) || t === "" ? { again: r.err } : { done: Buffer.from(t, "base64").toString("utf8") };
      }
      keyOk(key);
      const r = call(["secret-tool", "lookup", "service", SERVICE, "key", key], "", env);
      if (r.code === 0 && r.out.trim() !== "") return { done: Buffer.from(r.out.trim(), "base64").toString("utf8") };
      return r.code === 1 && r.err.trim() === "" ? { done: null } : { again: r.err };
    }),
    write: (key, doc) => tried<void>("keychain", env, () => {
      const b64 = Buffer.from(doc, "utf8").toString("base64");
      if (mac) {
        const r = security(`add-generic-password -U -s ${SERVICE} -a ${quoted(key)} -w "${b64}"`);
        return bad(r) ? { again: r.err } : { done: undefined };
      }
      keyOk(key);
      const r = call(["secret-tool", "store", "--label=loki", "service", SERVICE, "key", key], b64, env);
      return r.code === 0 ? { done: undefined } : { again: r.err };
    }),
    remove: (key) => tried<void>("keychain", env, () => {
      if (mac) {
        const r = security(`delete-generic-password -s ${SERVICE} -a ${quoted(key)}`);
        return bad(r) && !none(r) ? { again: r.err } : { done: undefined };
      }
      keyOk(key);
      const r = call(["secret-tool", "clear", "service", SERVICE, "key", key], "", env);
      return r.code === 0 || r.code === 1 ? { done: undefined } : { again: r.err };
    }),
  };
}

// ---------- a Secret the team named ----------

const KUBE_WORD = /^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/;
/** The keys and values of a Kubernetes Secret the team named, read only (`kubectl get secret`). A value is never an argument and never printed: errors say the
 *  name of the Secret and one line of kubectl's own words with the general secret rules applied. Throws one plain sentence. */
export function namedSecretValues(a: { name: string; namespace?: string; context?: string }, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  if (!KUBE_WORD.test(a.name)) throw new Error(`"${oneLine(a.name)}" is not a Kubernetes Secret name`);
  if (a.namespace !== undefined && !KUBE_WORD.test(a.namespace)) throw new Error(`"${oneLine(a.namespace)}" is not a Kubernetes namespace`);
  if (a.context !== undefined && (/^-|\s/.test(a.context) || a.context === "")) throw new Error(`"${oneLine(a.context)}" is not a kubectl context`);
  const argv = ["kubectl", ...(a.context ? ["--context", a.context] : []), ...(a.namespace ? ["-n", a.namespace] : []), "get", "secret", a.name, "-o", "json"];
  return tried<Record<string, string>>(`Kubernetes Secret ${a.name}`, env, () => {
    const r = call(argv, "", env);
    if (r.code !== 0) {
      if (/\(NotFound\)/.test(r.err)) throw new Error(`The Secret ${a.name} is not there${a.namespace ? ` in ${a.namespace}` : ""}, so no value was given.`);
      if (/\(Forbidden\)|forbidden/.test(r.err)) throw new Error(`Loki may not read the Secret ${a.name}${a.namespace ? ` in ${a.namespace}` : ""}, so no value was given: ${oneLine(r.err)}`);
      return { again: r.err };
    }
    let data: Record<string, unknown>;
    try {
      data = ((JSON.parse(r.out) as { data?: Record<string, unknown> }).data ?? {});
    } catch {
      return { again: "kubectl gave an answer that is not JSON" };
    }
    return { done: Object.fromEntries(Object.entries(data).filter(([, v]) => typeof v === "string").map(([k, v]) => [k, Buffer.from(v as string, "base64").toString("utf8")])) };
  });
}

/** LOKI_SECRET_STORE: file (default, the ~/.loki/secrets layout), keychain, kubernetes or command. LOKI_SECRET_STAND_IN=1 says the tool it calls is a test script. */
export function secretStore(env: NodeJS.ProcessEnv = process.env): SecretStore {
  const which = (env["LOKI_SECRET_STORE"] || "file").trim().toLowerCase(), standIn = env["LOKI_SECRET_STAND_IN"] === "1";
  if (which === "file") return fileStore(env);
  if (which === "keychain") return keychainStore(env, standIn);
  if (which === "kubernetes") return kubernetesStore(env, standIn);
  if (which === "command") return commandStore(env, standIn);
  throw new Error(`LOKI_SECRET_STORE is "${oneLine(which)}"; use file, keychain, kubernetes or command`);
}

/** [] when the store keeps a document, returns it unchanged, replaces it, forgets it on remove and says nothing is there for a key it never had. */
export function secretStoreConformance(s: SecretStore): string[] {
  const bad: string[] = [], key = `loki-conformance-${randomBytes(6).toString("hex")}/conformance.preview`;
  const docs = ['{"v":1,"entries":{}}\n', '{"v":1,"entries":{"A_B":{"value":"x.y.z","note":"line\\nbreak \\"quoted\\" \u00e9"}}}\n'];
  const check = (what: string, f: () => string | null): void => {
    try {
      const why = f();
      if (why) bad.push(`${s.name}: ${what}: ${why}`);
    } catch (e) {
      bad.push(`${s.name}: ${what}: threw "${(e as Error).message}"`);
    }
  };
  try {
    check("a key never written reads as nothing", () => (s.read(key) === null ? null : "gave a document"));
    check("a written document reads back unchanged", () => {
      s.write(key, docs[0]!);
      return s.read(key) === docs[0] ? null : "came back different";
    });
    check("a second write replaces the first", () => {
      s.write(key, docs[1]!);
      return s.read(key) === docs[1] ? null : "came back different";
    });
    check("a removed key reads as nothing", () => {
      s.remove(key);
      return s.read(key) === null ? null : "still there";
    });
    check("removing a key twice is fine", () => {
      s.remove(key);
      return null;
    });
  } finally {
    try { s.remove(key); } catch { /* the checks above already said what failed */ }
  }
  return bad;
}
