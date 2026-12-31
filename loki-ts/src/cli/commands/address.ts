// The `loki address` registry row (cli/registry.ts puts it in REGISTRY). The command is commands/verify_pr.ts runAddress.
// Type-only import with no file ending: no runtime cycle, and the Hub page compiles this file through registry.ts.
import type { CmdSpec } from "../registry";

export const ADDRESS: CmdSpec = {
  name: "address", cls: "HIDE", where: "bun",
  desc: "Answer review comments on a pull request: on one Loki opened, fix its branch; on any other, propose each fix as its own pull request into that branch",
  reason: "R1 PR review loop: one run per comment; --post pushes and replies on a Loki pull request, and elsewhere opens a pull request per fix",
  flags: [
    { name: "--post", type: "bool", desc: "On a Loki pull request: push the branch and post one reply per comment. On any other: one run and one reply per comment, and its branch is never pushed" },
    { name: "--update", type: "bool", desc: "Loki pull requests only. Only bring the branch up to date: merge its target into it (a merge commit, never a rebase or a forced push), check it again, push and say so only when the check holds" },
    { name: "--watch", type: "bool", desc: "Loki pull requests only. Keep following the pull request from fresh clones until it is merged or closed (7 days at most)" },
    { name: "--interval", type: "int", placeholder: "<s>", desc: "With --watch: seconds between passes, 30 to 86400 (default 300)" },
    { name: "--once", type: "bool", desc: "With --watch: one pass, then stop" },
    { name: "--dir", type: "path", desc: "With --watch: where the clones and kept replies go" },
  ],
  positionals: [{ name: "pr", type: "string" }],
};
