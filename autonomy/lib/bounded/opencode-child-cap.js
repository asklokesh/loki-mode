// The child-session cap a person set (LOKI_MAX_CHILD_SESSIONS) for an opencode session: opencode has no hook of Loki's, but it runs a plugin before each tool,
// and a plugin that throws refuses the call with its words. Loaded by loki-ts/src/runner/provider_opencode.ts only when the cap is set.
// New file: opencode takes a plugin as a file.
let started = 0;
export const LokiChildCap = async () => ({
  "tool.execute.before": async (input) => {
    const cap = Number(process.env.LOKI_MAX_CHILD_SESSIONS);
    if (input.tool !== "task" || !Number.isInteger(cap) || cap < 0) return;
    started++;
    if (started > cap) throw new Error(`LOKI_MAX_CHILD_SESSIONS: this session may start ${cap} child session(s), and it has. Do the rest here.`);
  },
});
