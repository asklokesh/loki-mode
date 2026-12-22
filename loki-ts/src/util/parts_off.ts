import { readFileSync } from "node:fs"; import { homedir } from "node:os"; import { join } from "node:path";
export const partsOffFile = (env: NodeJS.ProcessEnv = process.env): string => join(env["HOME"] || homedir(), ".loki", "parts-off.json");
export function partsOff(env: NodeJS.ProcessEnv = process.env): string[] { try { const j = JSON.parse(readFileSync(partsOffFile(env), "utf8")) as { off?: unknown }; return Array.isArray(j.off) ? j.off.filter((x): x is string => typeof x === "string") : []; } catch { return []; } }
export const partOff = (id: string, env: NodeJS.ProcessEnv = process.env): boolean => partsOff(env).includes(id);
export const offSentence = (id: string): string => `${id} was removed on this computer. Put it back in Settings, Connections, or run: loki doctor --parts ${id} --on`;
