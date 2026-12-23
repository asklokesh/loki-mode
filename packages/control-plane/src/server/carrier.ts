// Starts and watches the program the owner names to carry the Hub to an outside address. New file: nothing else starts and watches such a program.
// The program is the owner's: Loki names none, runs it without a shell and reads only the address it prints.

import { GITHUB_TOKEN_VARS, MODEL_PROVIDER_KEY_VARS, providerAuthName, secretShapedName } from "../../../../loki-ts/src/util/credential_env.ts";

/** What the owner's program is given: their environment, without the Hub's own secrets and the sign-ins of the models and the code host. */
export function carrierEnv(from: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const not = new Set<string>([...GITHUB_TOKEN_VARS, ...MODEL_PROVIDER_KEY_VARS]);
  return Object.fromEntries(Object.entries(from).filter(([k, v]) => !not.has(k) && !providerAuthName(k, "claude", {}) && !(k.startsWith("LOKI_") && secretShapedName(k, v))));
}

export interface Carrier { start(port: number): Promise<{ url: string; pid: number }>; stop(pid: number): void }
export interface CarrierOpts { /** the address the owner gave: used as it is, nothing is read */ address?: string | null; onStart?: (pid: number) => void; /** the program ended; its last line is data */ onExit?: (pid: number, last: string) => void }

/** The words of a command line; quotes keep a word with spaces together. */
export function words(line: string): string[] {
  const out: string[] = [];
  for (const m of line.matchAll(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)) out.push(m[0].replace(/"([^"]*)"|'([^']*)'/g, (_all, a: string | undefined, b: string | undefined) => a ?? b ?? ""));
  return out;
}
export const carrierArgv = (template: string, port: number): string[] => words(template).map((w) => w.replaceAll("{port}", String(port)));

export function commandCarrier(template: string, opts: CarrierOpts = {}): Carrier {
  const live = new Map<number, { kill: () => void }>();
  return {
    start(port) {
      return new Promise((resolve, reject) => {
        const argv = carrierArgv(template, port);
        if (!argv.length) { reject(new Error("the carrier command is empty")); return; }
        const child = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: carrierEnv(process.env) });
        const pid = child.pid;
        live.set(pid, child);
        opts.onStart?.(pid);
        let found = false, last = "";
        const have = (url: string): void => { found = true; resolve({ url, pid }); };
        // both streams are read to their end even after the address is known: a full pipe would stop the program
        const read = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
          const text = new TextDecoder();
          let rest = "";
          const line = (l: string): void => {
            if (l.trim()) last = l.trim().slice(0, 4000);
            const url = found || opts.address ? null : /https:\/\/[^\s"'<>|]+/.exec(l)?.[0];
            if (url) { try { have(new URL(url).origin); } catch { /* not an address */ } }
          };
          for await (const chunk of stream) {
            const lines = (rest + text.decode(chunk, { stream: true })).split(/\r?\n/);
            rest = (lines.pop() ?? "").slice(-4000);
            lines.forEach(line);
          }
          line(rest);
        };
        const done = Promise.all([read(child.stdout), read(child.stderr)]).catch(() => undefined);
        void child.exited.then(async (code) => {
          await Promise.race([done, Bun.sleep(500)]); // a program it left behind may hold the pipes open
          live.delete(pid);
          if (!found) reject(new Error(last || `the carrier program ended with ${code} before it printed an address`));
          opts.onExit?.(pid, last);
        });
        if (opts.address) have(opts.address);
      });
    },
    stop(pid) { live.get(pid)?.kill(); },
  };
}

/** A carrier that starts no program, for the conformance check. */
export function standInCarrier(): Carrier {
  let next = 0;
  return { start: (port) => Promise.resolve({ url: `https://stand-in-${port}.invalid`, pid: ++next }), stop: () => undefined };
}
/** What every carrier does: start, an https address is known, stop, start again after stop. */
export async function carrierConformance(carrier: Carrier, port: number): Promise<void> {
  for (let round = 0; round < 2; round++) {
    const { url, pid } = await carrier.start(port);
    if (new URL(url).protocol !== "https:" || !(pid > 0)) throw new Error(`the carrier gave ${url} with pid ${pid}`);
    carrier.stop(pid);
  }
}
