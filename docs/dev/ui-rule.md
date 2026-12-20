# What every release must show in the Hub before it ships

New file: no other document owns what a Hub page must do before a release. One page, ten rules. The Hub's source is
`packages/control-plane/ui/src`; its legs are in `tests/min/control-ui.sh`.

1. **A place.** Every result a person gets from the command line can be read in the Hub, or the release notes say where it
   cannot and why.
2. **Plain first.** One sentence a person who does not write code understands, then Details. No flag, file name or id in
   that sentence.
3. **No dead or fake numbers.** A number is counted from records, or it is not shown. "not measured" is an answer. Never
   sample data, never a row of zeros.
4. **Unproven looks unproven.** A new part is listed on What is real today as code only until a real run shows it
   (`FEATURES` in `loki-ts/src/cli/registry.ts`; run `bun loki-ts/scripts/gen-cli-modern-doc.ts` after a change there).
5. **Four states.** Loading, empty, error and "not allowed here" each have their own sentence and a next step. Use
   `Loading` and `EmptyState` from `components/Shell.tsx`.
6. **Keys and readers.** Every action works from the keyboard, every chip and icon has words, and axe-core finds nothing.
   Leg D8 runs it on the pages named there, with work in them; add a new page to that list. Not clean yet, because their
   headings skip a level: a repository's page, Get started, and Deploy and connect.
7. **Phone width.** The page works at 375 px with no sideways scroll of the page itself. A table goes in `.tw`, which
   stacks it under 620 px by the one rule in `styles.css`.
8. **One system.** A new class goes into `styles.css` once. No colour, breakpoint or chip of a page's own: a chip's class
   comes from `labelClass` in `lib/pages.ts`, a check's chip from `checkChip` beside it.
9. **A leg and a plant.** Each screen has a leg in `tests/min/control-ui.sh` drawn from fixed data, and one planted fault
   seen red and then restored.
10. **Seen by a person.** Before the release, someone opens the page on the release build at desktop and phone width, in
    light and dark, and does the job the page is for. `LOKI_UI_SHOTS=<folder> bash tests/min/control-ui.sh` writes
    pictures of the frame at both widths and in both themes as a start; it does not replace that person.
