// `loki wide "<sentence>"`: one change in every repository it applies to. New file: no command owns it; `loki workspace run` works on a set listed by hand.

/** The whole command; argv is what follows `loki wide`. Resolves with the exit code: 0 done, 1 refused, 2 usage. */
export async function runWide(_argv: string[]): Promise<number> { throw new Error("not built"); }
