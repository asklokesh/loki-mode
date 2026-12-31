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
5. **Four states.** Loading, empty, error and "not allowed here" are the four parts of `components/Status.tsx`, each with its
   own sentence and a next step. An empty state has a button, never a command line; an error says what failed, who can fix it
   and the one button that fixes or retries it, with the raw text under Details. A page that breaks falls to `ErrorBoundary`
   in the same file, which the frame draws around every page (Reload, Copy details).
6. **Keys and readers.** Every action works from the keyboard, every chip and icon has words, and axe-core finds nothing. `j` and `k` step a list and the arrow keys only scroll; every tab of a page has an address; a new key is listed in the palette (`paletteActions` in `components/Palette.tsx`).
   A hint that says what the line does not is `Tip`, not
   `title`, and a key hint is hidden under touch. Leg D8 runs it on the pages named there, with work in them; add a new page to that list.
7. **Phone width.** The page works at 360 px with no sideways scroll of the page itself. The breakpoints are five, held in
   `MEDIA` of `lib/touch.ts` and used as they are by the sheets: phone (up to 619 px), tablet (620 to 1023), narrow (up to
   1023), touch (a coarse pointer, up to 1023) and short (up to 500 px high and 1023 wide). Nothing changes from 1024 px up.
   A table is the Data table part (`components/Table.tsx`), which becomes two-line list rows on a phone; a table of figures
   keeps its columns and scrolls in its own box; any other table stacks by `.lk-cards`.
8. **One system.** Every size, colour, corner, shadow and space comes from `styles/tokens.css`. Every page is built from the
   parts (`Controls.tsx`, `Table.tsx`, `Status.tsx`, `Run.tsx`, `Chart.tsx`); `components/Shell.tsx` fills the frame, and a page says its
   title and repository to it with `useFrame`. No page has a frame, an inline style or a
   class of its own. A state is drawn by the State mark from the server's `state` and `proof`, not by a class chosen in the
   page. The style guard and the word guard in `tests/min/control-ui.sh` fail the build on a breach: a hex colour, a corner,
   a shadow or a pixel font size outside `tokens.css`, a gradient, an inline style, a banned word, or a stylesheet that grew.
9. **A leg and a plant.** Each screen has a leg in `tests/min/control-ui.sh` drawn from fixed data, and one planted fault
   seen red and then restored.
10. **Seen by a person.** Before the release, someone opens the page on the release build at desktop and phone width, in
    light and dark, and does the job the page is for. `LOKI_UI_SHOTS=<folder> bash tests/min/control-ui.sh` writes
    pictures of the frame at both widths and in both themes as a start; it does not replace that person.

11. **One navigation model.** Home, Work and Repositories stay in that order (`MENU` in `lib/nav.ts`). Home carries the only
    badge (`count` of `GET /v1/needs`). The wide header also shows Montrics, Live and Settings (`MORE_LINKS`). Compact
    navigation keeps these destinations under More. Recent work links into Work. Preserve old addresses through
    `parse` in `lib/router.ts`. Use a tab, filter or row on an existing page whenever it fits.
    Home's Focus and Metrics views and Workstream filters keep their selections in the address. On wide screens,
    keep the list and selected work together and let the reader hide the list without losing the filters.
12. **Buttons come from the server's actions.** A button is drawn only when the server said the action exists for this viewer
    (`NeedAction`, `caps`, or `lines.can_rerun`); otherwise the sentence says what to do instead. No dead button.
    A screen has one main button, chosen by the state of what it shows. Rare actions stand in one More menu, last in the head or the
    bar. The same action has the same words everywhere: New work starts something, Try again repeats a read that failed.
13. **Phone has a bottom bar of four.** Under 620 px the bar holds Home, Work, New and More (`PHONE` in `lib/nav.ts`). More
    opens a sheet of three groups: Places (Repositories, Montrics, Live, Settings, Search, Stop everything), Yours (the
    organisation switch) and This Hub (runners, Theme, Density, version, Keys, Sign out). The 56 px rail of a tablet or a phone
    on its side opens the same sheet from the person's entry. The Home count sits beside the icon. Describe possible harm
    in the queue with words so it remains clear in either theme. There is no drawer.

Two more things every list page holds to. Which list a piece of work is on, why it waits on a person, how many there are, what the filters offer and which goal stands for
its parts is decided once, on the server: `waitingOf` and `listWork` in `packages/control-plane/src/server/routes/work.ts`, and `goalBucket` in `routes/programs.ts` for a long
goal. `GET /v1/work` sends it (`bucket`, `waiting`, `counts`, `results`, `facets`, `goals`, and pages by `next_cursor`); a page draws that answer and never counts, filters or
files the rows it happens to hold. Home's Needs you list empties by itself when a pull request is merged or closed; a person may also mark an attempt as seen, which the server keeps with who
and when until a new attempt arrives. Nothing is kept in the browser to change a count. A goal that could not be read is said above the rows, never left out in silence. A page
that is about the product and not about a person's work (Deploy and connect, What is real today) is not a page: it lives under the empty list or in Settings. A tab
with no sign-in shows the sign-in page, never an error inside an empty page: the ways the server has (the company sign-in, a token) and, under a fold,
the one command that signs in on the Hub's own machine (`SignIn` in `components/Shell.tsx`).
The Home badge and browser title use `count` from `GET /v1/needs`, made in `needsQueue` (`routes/needs.ts`) over the whole queue. A filtered queue uses its own answer. The card position in Focus refers only to the available cards. The Pipeline and work counts come from `states` on the work index, never the handful of rows on screen. A button that changes what waits calls `pulse()` (`lib/pulse.ts`) so the counts refresh at once.
What one piece of work waits for is `standReader` in `routes/work.ts` and what a goal waits for is `goalWaits`; `listWork` and Montrics (`montrics_facts.ts`) both ask them, so `Waiting on people` is the count of Needs you without the held deploys, which are no piece of work. No other file decides it.
