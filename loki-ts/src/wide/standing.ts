// A standing rule: "this at least that version", compared against what each repository declares. New file: nothing owns a rule that stands.
export interface Rule { id: string; kind: "at_least"; key: string; version: string }

/** The floor a declared version names: "20", "v20.1", "^18.2.0", ">=3.9,<4". Anything else (an upper bound alone, a word, a choice of ranges) is null. */
const floorOf = (s: string): number[] | null => {
  const m = /^\s*(?:\^|~=|~>|~|>=|===|==|=)?\s*v?(\d+(?:\.\d+)*)(?:\.[x*])*(?:[-+][\w.+-]*)?\s*(?:,?\s*<=?\s*v?[\d.x*]+\s*)?$/.exec(s);
  return m ? m[1]!.split(".").map(Number) : null;
};

export const complies = (value: string | null, atLeast: string): "yes" | "no" | "not read" => {
  const have = value === null ? null : floorOf(value);
  const want = floorOf(atLeast);
  if (!have || !want) return "not read";
  for (let i = 0; i < Math.max(have.length, want.length); i++) {
    const d = (have[i] ?? 0) - (want[i] ?? 0);
    if (d !== 0) return d > 0 ? "yes" : "no";
  }
  return "yes";
};

/** The sentence a person can paste into a wide change. */
export const askOf = (r: Rule, repos: readonly string[]): string => {
  const what = r.key.replace(/^(runtime|library|image):/, "");
  return repos.length === 0
    ? `No repository read so far is below ${what} ${r.version}.`
    : `Move ${what} to ${r.version} or later in ${repos.join(", ")}, and keep each repository's tests passing.`;
};

/** What a Start of a rule opens: the words of the wide change and the repositories it is for. */
export const startOf = (r: Rule, notComplying: readonly string[]): { words: string; repos: string[] } => ({ words: askOf(r, notComplying), repos: [...notComplying] });
