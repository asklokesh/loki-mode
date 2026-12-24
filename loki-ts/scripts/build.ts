/**
 * Build `dist/`: the entry `loki.js` and the chunks it loads on demand, named by content, each with an external map.
 * Only node:* and bun:* stay external. The entry carries one hash over all chunks, so its bytes change when any part does.
 * Run: bun run scripts/build.ts
 */
import { resolve, dirname, basename, isAbsolute, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { rm, rename, stat, readdir, readFile, writeFile, realpath } from "node:fs/promises";
import { createHash } from "node:crypto";
import { sourceFingerprint } from "../src/util/producer_fingerprint.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = resolve(HERE, "..");
const REPO_ROOT = resolve(PKG_ROOT, "..");
const ENTRY = resolve(PKG_ROOT, "src", "cli.ts");
const FINAL_DIR = resolve(PKG_ROOT, "dist");
// A sibling of dist (same source-map depth), swapped in only when the whole build succeeded.
const OUTDIR = resolve(PKG_ROOT, `.bun-build-${process.pid}`);

// Read at build time: a compiled binary cannot read VERSION at run time.
async function readVersion(): Promise<string> {
  try {
    const raw = await readFile(resolve(REPO_ROOT, "VERSION"), "utf-8");
    return raw.trim() || "unknown";
  } catch {
    return "unknown";
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(2)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

// An explicit root keeps source-map identities stable across worktrees. Bun's debugId still holds checkout entropy, so each file gets one made from its content.
const BUNDLE_DEBUG_ID_RE = /\/\/# debugId=([A-F0-9]{32})/;
const MAP_DEBUG_ID_RE = /(\"debugId\"\s*:\s*\")([A-F0-9]{32})(\")/;
const URL_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;

function isWithin(root: string, candidate: string): boolean {
  const fromRoot = relative(root, candidate);
  return (
    fromRoot === "" ||
    (fromRoot !== ".." && !fromRoot.startsWith(`..${sep}`) && !isAbsolute(fromRoot))
  );
}

function normalizeBuildSourceIdentities(mapdir: string, map: string, root?: string): string {
  if (!root) return map;

  const parsed = JSON.parse(map) as { sources?: unknown };
  if (!Array.isArray(parsed.sources)) return map;

  parsed.sources = parsed.sources.map((source) => {
    if (typeof source !== "string") return source;
    if (!isAbsolute(source) && URL_SCHEME_RE.test(source)) return source;

    // Bun 1.3.13 on macOS emits paths relative to the process cwd when TMPDIR
    // is outside the checkout. Newer Bun emits paths relative to the map. Try
    // both interpretations and canonicalize only identities beneath the build
    // root. URL and outside-root identities remain byte-for-byte untouched.
    const candidates = isAbsolute(source)
      ? [source]
      : [resolve(mapdir, source), resolve(source)];
    const embeddedRoot = isAbsolute(source) ? -1 : source.indexOf(`${root}${sep}`);
    if (embeddedRoot >= 0) candidates.push(source.slice(embeddedRoot));
    const withinRoot = candidates.find((candidate) => isWithin(root, candidate));
    if (!withinRoot) return source;

    return relative(mapdir, withinRoot).split(sep).join("/");
  });
  return JSON.stringify(parsed);
}

export async function writeDeterministicDebugId(outfile: string, root?: string): Promise<void> {
  const mapfile = `${outfile}.map`;
  const [bundle, rawMap] = await Promise.all([
    readFile(outfile, "utf8"),
    readFile(mapfile, "utf8"),
  ]);
  const [identityRoot, identityMapdir] = root
    ? await Promise.all([
        realpath(root).catch(() => resolve(root)),
        realpath(dirname(mapfile)).catch(() => resolve(dirname(mapfile))),
      ])
    : [undefined, dirname(mapfile)];
  const map = normalizeBuildSourceIdentities(identityMapdir, rawMap, identityRoot);
  if (!BUNDLE_DEBUG_ID_RE.test(bundle) || !MAP_DEBUG_ID_RE.test(map)) {
    throw new Error(`build output is missing a debugId: ${outfile}`);
  }

  const zeroId = "0".repeat(32);
  const neutralBundle = bundle.replace(BUNDLE_DEBUG_ID_RE, `//# debugId=${zeroId}`);
  const neutralMap = map.replace(
    MAP_DEBUG_ID_RE,
    (_match, prefix: string, _id: string, suffix: string) => `${prefix}${zeroId}${suffix}`,
  );
  const debugId = createHash("sha256")
    .update(neutralBundle)
    .update("\0")
    .update(neutralMap)
    .digest("hex")
    .slice(0, 32)
    .toUpperCase();

  await Promise.all([
    writeFile(outfile, neutralBundle.replace(BUNDLE_DEBUG_ID_RE, `//# debugId=${debugId}`)),
    writeFile(
      mapfile,
      neutralMap.replace(
        MAP_DEBUG_ID_RE,
        (_match, prefix: string, _id: string, suffix: string) => `${prefix}${debugId}${suffix}`,
      ),
    ),
  ]);
}

const CHUNK_RE = /loki-[0-9a-z]{8}\.js/g; // the names Bun gives; ours are 16 hex

/** Bun's chunk names hold checkout entropy too: name each chunk by its bytes with the names it refers to blanked, then rewrite the references. */
async function nameChunksByContent(scripts: string[]): Promise<string[]> {
  const files = await Promise.all(scripts.map(async (path) => ({ path, text: await readFile(path, "utf8"), map: await readFile(`${path}.map`, "utf8") })));
  const names = new Map<string, string>();
  for (const f of files) {
    if (basename(f.path) === "loki.js") continue;
    const neutral = f.text.replace(CHUNK_RE, "loki-.js").replace(BUNDLE_DEBUG_ID_RE, "");
    names.set(basename(f.path), `loki-${createHash("sha256").update(neutral).digest("hex").slice(0, 16)}.js`);
  }
  if (new Set(names.values()).size !== names.size) throw new Error("two chunks have the same content name");
  const rename = (text: string): string => text.replace(CHUNK_RE, (name) => names.get(name) ?? name);
  await Promise.all(files.flatMap((f) => [rm(f.path), rm(`${f.path}.map`)]));
  return Promise.all(
    files.map(async (f) => {
      const path = resolve(dirname(f.path), rename(basename(f.path)));
      await Promise.all([writeFile(path, rename(f.text)), writeFile(`${path}.map`, rename(f.map))]);
      return path;
    }),
  );
}

export async function buildWithDeterministicRoot(root: string, config: Omit<Bun.BuildConfig, "root">) {
  const result = await Bun.build({ ...config, root });
  if (!result.success) return result;
  const scripts = (await nameChunksByContent(result.outputs.map((o) => o.path).filter((p) => p.endsWith(".js")))).sort();
  const entry = scripts.find((p) => basename(p) === "loki.js")!;
  const parts = createHash("sha256");
  for (const path of scripts) {
    if (path === entry) continue;
    await writeDeterministicDebugId(path, root);
    parts.update(basename(path)).update("\0").update(await readFile(path));
  }
  const text = await readFile(entry, "utf8");
  await writeFile(entry, text.replace(BUNDLE_DEBUG_ID_RE, (line) => `// parts ${parts.digest("hex")}\n${line}`));
  await writeDeterministicDebugId(entry, root);
  return result;
}

async function main(): Promise<number> {
  try {
    const code = await build();
    if (code !== 0) return code;
    await rm(FINAL_DIR, { recursive: true, force: true });
    await rename(OUTDIR, FINAL_DIR);
    return 0;
  } finally {
    await rm(OUTDIR, { recursive: true, force: true });
  }
}

async function build(): Promise<number> {
  await rm(OUTDIR, { recursive: true, force: true });

  const t0 = performance.now();
  const version = await readVersion();

  const result = await buildWithDeterministicRoot(PKG_ROOT, {
    entrypoints: [ENTRY],
    outdir: OUTDIR,
    naming: { entry: "loki.js", chunk: "loki-[hash].js" },
    target: "bun",
    format: "esm",
    minify: true,
    sourcemap: "external",
    define: {
      "globalThis.__LOKI_BUILD_VERSION__": JSON.stringify(version),
      // #331: the engine10 repomap/testmap cache binds to the code that built the maps; the bundle cannot hash its own source at run time.
      "globalThis.__LOKI_PRODUCER_FP__": JSON.stringify(sourceFingerprint(resolve(PKG_ROOT, "src"))),
    },
    external: ["node:*", "bun:*"],
    splitting: true,
  });

  const elapsedMs = performance.now() - t0;

  if (!result.success) {
    process.stderr.write("build: FAILED\n");
    for (const log of result.logs) {
      process.stderr.write(`  ${log}\n`);
    }
    return 1;
  }

  const names = await readdir(OUTDIR);
  const scripts = names.filter((n) => n.endsWith(".js"));
  const unmapped = scripts.filter((n) => !names.includes(`${n}.map`));
  if (!scripts.includes("loki.js") || unmapped.length > 0) {
    process.stderr.write(`build: FAILED  no entry or no map: ${unmapped.join(" ")}\n`);
    return 1;
  }
  const sizes = await Promise.all(scripts.map(async (n) => (await stat(resolve(OUTDIR, n))).size));
  const total = sizes.reduce((a, b) => a + b, 0);
  const entrySize = sizes[scripts.indexOf("loki.js")]!;
  process.stdout.write(
    `build: ok  ${scripts.length} files  ${formatBytes(total)}  (loki.js ${formatBytes(entrySize)})  ${elapsedMs.toFixed(1)} ms  ->  ${resolve(FINAL_DIR, "loki.js")}\n`,
  );

  return 0;
}

if (import.meta.main) {
  const code = await main();
  process.exit(code);
}
