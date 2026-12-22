# What every release must show in the Hub before it ships

New file: no other document owns what a Hub page must do before a release. One page, thirteen rules. The Hub's source is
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

11. **Six entries.** The menu is Needs you, Work, Repositories, Deploys, Montrics, Settings, in that order (`MENU` in
    `lib/nav.ts`), and Needs you carries the only badge (`counts.needs`). A page is added only when no page can hold it: a new
    thing is a tab, a pill or a card on one of the six, and every address that ever opened a page keeps opening it
    (`parse` in `lib/router.ts`).
12. **Buttons come from the server's actions.** A button is drawn only when the server said the action exists for this viewer
    (`NeedAction`, `caps`, or `lines.can_rerun`); otherwise the sentence says what to do instead. No dead button.
13. **Phone has a bottom bar.** Under 620 px the six entries are a bottom bar of icons with words; there is no drawer.

Two more things every list page holds to. Which list a piece of work is on, why it waits on a person, how many there are, what the filters offer and which goal stands for
its parts is decided once, on the server: `waitingOf` and `listWork` in `packages/control-plane/src/server/routes/work.ts`, and `goalBucket` in `routes/programs.ts` for a long
goal. `GET /v1/work` sends it (`bucket`, `waiting`, `counts`, `results`, `facets`, `goals`, and pages by `next_cursor`); a page draws that answer and never counts, filters or
files the rows it happens to hold. Needs you empties by itself when a pull request is merged or closed; a person may also mark an attempt as seen, which the server keeps with who
and when until a new attempt arrives. Nothing is kept in the browser to change a count. A goal that could not be read is said above the rows, never left out in silence. A page
that is about the product and not about a person's work (Get started, Deploy and connect, What is real today) is not a page: it lives under the empty list or in Settings. A tab
with no sign-in shows one sentence and the one command that signs in (`SignIn` in `components/Shell.tsx`), never an error inside an empty page.
The count of Needs you is `goalWaits` plus the work rows in the needs bucket plus paused runs plus held deploys, made in `listWork` only; the badge, the tab title, the page sentence and the number of cards are that one count, and a button that changes what waits calls `pulse()` (`lib/pulse.ts`) so they are read again at once.
What one piece of work waits for is `standReader` in `routes/work.ts` and what a goal waits for is `goalWaits`; `listWork` and Montrics (`montrics_facts.ts`) both ask them, so `Waiting on people` is the count of Needs you without the held deploys, which are no piece of work. No other file decides it.
