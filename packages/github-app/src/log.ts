// One JSON object per line on stdout. Fields are primitives only, so a token, a key or a webhook body cannot be logged by passing an object;
// error text goes through errText, which keeps the status and the first line and masks anything shaped like a credential.
export type Fields = Record<string, string | number | boolean | undefined>;
export type Log = (evt: string, fields?: Fields) => void;

export const jsonLog: Log = (evt, fields = {}) => { process.stdout.write(`${JSON.stringify({ t: new Date().toISOString(), evt, ...fields })}\n`); };

const SECRETISH = /(gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|eyJ[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_.-]+|-----BEGIN [A-Z ]*PRIVATE KEY-----|Bearer\s+\S+|sha256=[0-9a-f]{16,})/g;
export function errText(e: unknown): string {
  const status = (e as { status?: unknown } | null)?.status;
  const msg = e instanceof Error ? e.message : String(e);
  return `${typeof status === "number" ? `${status} ` : ""}${msg.split("\n")[0]!.replace(SECRETISH, "[masked]").slice(0, 200)}`;
}
