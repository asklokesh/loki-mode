# What every release must show in the Hub before it ships

New file: no other document owns what a Hub page must do before a release. One page, ten rules. The Hub's source is
`packages/control-plane/ui/src`; its legs are in `tests/min/control-ui.sh`.

1. **A place.** Every result a person gets from the command line can be read in the Hub, or the release notes say where it
   cannot and why.
2. **Plain first.** One sentence a person who does not write code understands, then Details. No flag, file name or id in
   that sentence.
3. **No dead or fake numbers.** A number is counted from records, or it is not shown. "not measured" is an answer. Never
   sample data, never a row of zeros.
4. **Unproven looks unproven.** A new part is listed under What is real today in Settings as code only until a real run shows it
   (`FEATURES` in `loki-ts/src/cli/registry.ts`; run `bun loki-ts/scripts/gen-cli-modern-doc.ts` after a change there).
5. **Four states.** Loading, empty, error and "not allowed here" each have their own sentence and a next step. Use
   `Loading` and `EmptyState` from `components/Shell.tsx`.
6. **Keys and readers.** Every action works from the keyboard, every chip and icon has words, and axe-core finds nothing. `j` and `k` step a list and the arrow keys only scroll; every tab of a page has an address; a new key is listed in the palette (`paletteActions` in `components/Palette.tsx`).
   Leg D8 runs it on the pages named there, with work in them; add a new page to that list.
7. **Phone width.** The page works at 375 px with no sideways scroll of the page itself. A table goes in `.tw`, which
   stacks it under 620 px by the one rule in `styles.css`.
8. **One system.** A new class goes into `styles.css` once. No colour, breakpoint or chip of a page's own: a chip's class
   comes from `labelClass` in `lib/pages.ts`, a check's chip from `checkChip` beside it.
9. **A leg and a plant.** Each screen has a leg in `tests/min/control-ui.sh` drawn from fixed data, and one planted fault
   seen red and then restored.
10. **Seen by a person.** Before the release, someone opens the page on the release build at desktop and phone width, in
    light and dark, and does the job the page is for. `LOKI_UI_SHOTS=<folder> bash tests/min/control-ui.sh` writes
    pictures of the frame at both widths and in both themes as a start; it does not replace that person.

Two more things every list page holds to. A piece of work waits under Needs you only while a person can finish it (a question, a record that does not
hold, a pull request not yet merged or closed); `shelfOf` in `lib/model.ts` is the one rule, and the sidebar counts, the list and the tab title all use it,
so nothing is dismissed by hand and nothing is kept in the browser to change a count. A long goal that was read is one row on every list and one in every count, and its part runs are not listed or counted again (`partOfGoal`); a goal that could not be read is said above the rows, never left out in silence. A page that is about the product and not about a person's work
(Get started, Deploy and connect, What is real today) is not a page: it lives under the empty list or in Settings.
