# Label rules

Every rule that can hold or pass a label of definition version 1, each with a case where it is wrong. A test
(`tests/min/receipt-roundtrip.sh`, "label rules") fails when a rule in the code is not in this list, so a new rule comes with its row.

A hold on a receipt (`held_by`) names its `rule` and carries one of two things, never neither:

- `check`: something Loki ran or compared, which did not hold.
- `question`: nothing Loki ran decides it, so a person answers it.

`hold_labels.ts` `holdBasis` decides which. A line of text alone never holds a label over checks that ran and passed for every acceptance line: then
the rule's finding is a note on the receipt ("disclosed, does not cap"). `calibration_stats` in `benchmarks/h2h/h2h.py` counts, per rule, how often it
held a change that is right (`wrong_holds`).

## Rules that pass a label

VERIFIED needs one check that holds all of these, and `util/label_gate.ts` `label` is the only place that gives it: a session that did not write the change wrote the
check (a separate prover, a test that was there before, or the task itself); it fails without the change on what it asserts and passes with it; it asks more than the example the
request gives; and the checks from outside, together, enter every branch the change adds or edits. What could not be measured holds the label.

| Rule | Where | A case where it is wrong |
| --- | --- | --- |
| A session that did not write the change writes the proof, and Loki runs it without the change and with it. A run that goes on runs the kept script of the earlier attempt again when that attempt recorded that such a session wrote those bytes. Every step that passes on the change is compared, whatever program starts it, but one that only prints or tests fixed words. When Loki does not know the program (a launcher, a queue, an env tool), a failure in any copy counts only when the test runner behind it says that a test ran and failed on what it asserts; any other end there is "not run", never read from the exit code. The program that starts the runner has to be one the check and the change did not write: a program on the PATH Loki gave the script, outside the checkout and older than the run, or a file of the repository with the bytes of the base commit that names no file the change edits; the runner's own command follows it, and only plain words, options and such files stand between. Program text on the command line or on input, a function of the script, a file the script writes, or a changed environment is no such program, and the step is not compared; a file of the repository that starts a runner is held to the same. A comparison that was not made is said on the receipt with its reason | `proof_rerun.ts` `proofWithoutChange`, `ranAsserted`, `whyNoStart`, `util/proof_facts.ts` `failedOnAssertion` | The session read the change, so it can take over the change's misreading of the request. The unchanged program loads a changed file through another file that names it, or reads settings the check wrote in the checkout. A check started by an interpreter Loki knows (`node launch.mjs`, `python3 launch.py`) is read by its exit code, as before. |
| A line is met when a check of its number passes in Loki's own run and none fails; a line that names a number also needs loki_measure values from that run whose middle meets the number beyond their spread (or as many values Loki reads in its own step of the value ask, when the rule the readers gave sets that same limit) | `proof_rerun.ts` `ruleStatus`, `gaugeProof` | The command measures something other than what the line means, or the machine was busy during every run. |
| A check from outside asks more than the request's example: it still fails on the code before the change once that code answers the calls the request states as the change does, and every other call as before | `proof_rerun.ts` `outsideOf`, `util/base_stubs.ts` `answersStated` | The other input it asks is one a wrong change also gets right. |
| Where the request writes numbers or quoted values and no call Loki can answer, a check counts as asking more only when it hands the product a value the request does not write: in a call of a name the change declares, in a list or variable such a call reads, on the command line of a program of the repository, or in the path or query of an address | `proof_rerun.ts` `newInput` | The new value goes the same way through the code as the one in the request. |
| The recorded test of a slice (`loki modernize`) counts as asking more when one input in the file of recorded cases beside it is a value the request does not write, and the folder of recorded tests is, byte for byte, as it was before the change. Loki recorded the answers from the old code before the new code was written; the test is held to every other rule here | `stages/seal.ts` `measuredOutside`, `transform/prepare.ts` `recordedAsksMore` | The old code is wrong, and the new code repeats it. |
| The checks from outside enter every branch the change adds or edits: each `if`, `else`, `case`, match arm, `catch`, loop body, side of a one-line choice, written fallback value, and comparison joined to others writes a mark when it is entered, where a changed line stands in it or was taken out of it, in JavaScript, TypeScript, Python, Go and Rust; a program with no ending is read by its first line (python, node). A changed branch that can carry no mark, an arm several values share, and a file git or Loki cannot read hold the label | `util/base_stubs.ts` `markBranches`, `util/label_gate.ts` `proofStands` | A check enters the branch and does not look at what it gives. A value looked up in a table or a list (`[1, 7777].includes(x)`) is no branch and carries no mark. |
| A check from outside also passes when its JavaScript compares strictly: in the run with the marks each `==`, `!=` and loose call of `node:assert` in a program or file the script writes is a strict one, except against null or undefined. When it fails there and passes with the marks alone, it does not count | `proof_rerun.ts` `strictJs`, `util/label_gate.ts` `whyNot` | The check makes the value a number or a text before it looks (`Math.abs(x - 0.3) < 0.01`, what a program prints), or it is a test file of the repository that compares loosely. |
| The checks from outside, together, call each function the request asks for by name, in backticks or as `name(`, that a changed file declares and the change leaves as it was. A name is asked for when its sentence says something about it, names it as the place of the work, or lists it beside such a name; one in a code block, a quoted line or a trace, or one the words beside it only mention, compare with, call or say is right, is not | `proof_rerun.ts` `askedNames`, `leftAsWas`, `callsName`, `util/label_gate.ts` `proofStands` | The check calls the function and asks the wrong thing of it; the function stands in a file the change does not edit; the change edits it wrongly and no check calls it; the request names the part in words, or in a sentence Loki reads as a mention. `loki verify-pr` does not ask this. |
| A step Loki wrote from the answers of readers that never saw the change is one more check from outside, held to every rule here. The proof author names calls and states no result; Loki runs them without the change, with it and on its wrong copies, and picks those that tell them apart; each reader gets the request, the base commit's files, the names and the call, never the change or a result of it, and says what the result must be, or that the request does not decide, with the request's words. All with the change: the step is kept. All against, a fresh reader too, each with a cited line and all asking for one thing: the step stands and fails. Any one against otherwise: no step, the run is held and the call and the answers are named. A failing check from outside is never dropped | `engine10/proof_rerun.ts` `tellingCalls`, `valueSteps`, `engine10/stages/prove.ts` `runValueAsk`, `engine10/stages/blind.ts` `readerBrief` | Every reader takes the request the same wrong way as the change, so a wrong change reads VERIFIED. A clause no acceptance line names has no call. |
| An unchanged test needs a failure at a comparison tied to the change. A diagnostic message alone cannot establish the connection. For supported conditional cases a detached replay must reach the same assertion in the same named test. The replay can withhold credit only. | `util/proof_facts.ts`, `util/mutation_proof.ts`, `stages/seal.ts` | A test checks only that a price is positive. The wrong total is positive too. Require a separate comparison of the actual and expected amounts. A callback with an unrecognized trace can hold a useful check. |
| An existing test that the change left untouched must fail on the original code and pass on the change. Both runs must meet the requirements for independent evidence. | `stages/seal.ts` `oldTests` | The test asks for less than the request does. One that also passes before the change shows nothing of it (`hasExogenousProof` is only the record of who wrote a check). |
| A standalone change must preserve supported existing tests. On a separate copy, run the original file on the change, require active matching cases and check reachable conditional comparisons. A unique identical move within the directory can qualify. This check may only withhold approval. | `stages/seal.ts` `unconfirmedEdits` and `util/mutation_proof.ts` | Removal, new expectations that conflict with old ones, complex branches, skipped or ambiguous cases and incomplete replays can require review. An intentional contract change may also need review. |
| An exact `[check: file > case]` request for one existing case can use its signed, independently measured failure and pass when no script was delivered. Additional requirements and failed scripts still hold. | `stages/seal.ts` `soleCheck` and `priorCase` | The requested case can still omit an important input. |
| Tests must distinguish a simple new integer cap or floor from using only the input or only the limit. A simple arithmetic edit replacing a variable with a constant also faces the earlier variable. Only an assertion can distinguish these alternatives. | `util/base_stubs.ts` `neighboursOf` and `stages/seal.ts` `measuredOutside` | Complex expressions may evade comparison. An unreachable input can leave a correct change unproven. |
| With one changed source file and a short, single-paragraph request, an explicit list such as "If either tab or pipe appears" asks for separate checks on a supported string function. A simple Rust function that ignores a named numeric input is also held. A taskless comparison can read up to 2 KiB of `README.md` from the base commit. That text can only introduce additional checks. | `engine10/proof_rerun.ts` `inputChecks` and `util/base_stubs.ts` `unaccountedInputs` | Other wordings, larger documents, different signatures and complex expressions can escape detection. Missing examples can hold correct changes. |
| The change's own test, or a step of the session that wrote the change, never passes a label by itself, however good it is. Loki still reads whether it fails before the change on what it asserts, passes with it, and rests on a name the code already had or the task writes, and on none the change made up, and the receipt says so | `stages/seal.ts` `failThenPass`, `util/label_gate.ts` `showsNot`, `whyNot` | It passes nothing, so it cannot pass a wrong change; the right changes it holds are in the hold rules below. |
| A check that cannot run on the original code either stops holding | `stages/seal.ts` `unrunnableLifted` | The check would have found a fault on a machine where it runs. |
| A suite that exits 0 and prints no count Loki can read passes, with no count of tests, when it fails as a failing check on a copy of the checkout in which a changed function gives a value a little off. As it is it says no failure, enters every changed function, and prints what it prints for the code before the change; it notices each of those functions on its own, twice with the same exit code, and passes as it is again. A signal, a thrown error, a missing file or module, a time limit or a digest that differs is no failing check, and what Loki cannot tell stays not run, with a note that says why. So does a change that also touches a test, a setting or any other file that is not code or text, or a file its command runs. It is never the proof of the change | `proof_rerun.ts` `suiteNotices`, `util/check_result.ts` `endedAs`, `saysFailure`, `project_model/package_suite.ts` `suiteMeasured` | The suite notices that function for one value and not for the one the change gets wrong. |
| A failure that was there before the change is excused | `runner/repo_profile.ts` | The change breaks a second thing in a test that failed already, with the same error. |
| The work is there already: nothing was built | `engine10/already_done.ts`, `stages/seal.ts` `alreadyDoneShown` | The named code does half of what the line asks. |
| A `Check:` line fails on the base commit and passes on the pull request | `contrib/verify_pr_f2p.ts` | The line tests less than the issue asks. |

## Rules that hold a label

### A check decides

For an edited `--spec` file, the recorded digest and ordered lines must still match the run snapshot. A script from a separate checker must address every acceptance line. A correct implementation can be held when the checker exercises only the easy path. For example, if an invoice has a ceiling, verify both an ordinary charge and an amount that would exceed it. A matching file hash cannot establish that the ceiling worked.

| Rule | A case where it is wrong |
| --- | --- |
| check fails; a check fails | A test that fails now and then fails on this run only. A suite that was red before the change reads FAILED only when the comparison shows something new: a new failing id, the same id in another test program, another error, an error or id that names a changed file, or an id a targeted check failed too (`runner/repo_profile.ts` `nothingNew`). Otherwise it holds NOT PROVEN and the line names what could not be compared. A suite whose failures repeat their ids and their whole text from the base commit gets no fix round, unless the request speaks of a failure or names the test; the label is the same either way (`engine10/machine.ts` `sameAsBaseRed`). |
| no fail-then-pass test | The proof needs a service that is up in one of the two runs only. |
| no fail-then-pass test, when only the session that wrote the change wrote the check | The change and its test are both right, and nobody else asked. |
| no fail-then-pass test, when the check from outside asks only the request's example | The change is right for every input, and the separate session wrote too narrow a check. |
| no fail-then-pass test, when no check from outside enters a branch of the change | The branch guards against something the request never asks for, and it is right. |
| no fail-then-pass test, when the check from outside passes only when it compares loosely | The value is a text by right (what a program prints, a query value) and the check compares it with a number. |
| no fail-then-pass test, when no check from outside calls a function the request names | The request mentions the function in a way Loki does not read as a mention, or a check reaches it through another function or a program, and it is right as it is. |
| no fail-then-pass test, when Loki could not measure the branches | The changed file is in a language Loki puts no mark in (Ruby, Java, a shell script, also as the new program of a `loki modernize` slice), or a JavaScript or TypeScript line in a function of the change that its grammar cannot read (a call of a function named `using`), or a place in the file the grammar takes for a type and Bun does not, or this install has lost a grammar file; the line names the file and the reason. The change is right under a good check. |
| no tests executed | A documentation change has nothing to run. |
| Wall green on base | The task asks for a guard on behaviour that is right today. |
| Wall test fails at its committed path | The test reads a file next to the folder it was written in. |
| proof re-run did not pass | The script takes a port something else holds. |
| acceptance line not addressed, when a check of the line failed | The check asks for a word the page shows in another form. |
| fix round skipped, suite failures unproven | The suite failures come from this machine. |
| hidden or ignored files changed during the run | A tool wrote its cache. |
| ignore rules changed | The task asks for the new ignore rule. |
| commit hook refused | The hook checks a commit message style, not the change. |
| secret match | A made-up key in a test. |
| branch does not merge | The conflict is in a generated file. |
| pull request scope | The target moved between the last check and the push. |

### A person answers

| Rule | A case where it is wrong |
| --- | --- |
| acceptance line not addressed | The line is done and no check was written for it, or the task gave two parts in one sentence and a check covers one. |
| acceptance line not addressed, when a reader holds the line | The reader names a part nothing in the change does, or a changed line that is different from what was asked, and the line it quotes is not what the person meant. It is held only when at least two readings reject the same line, in either way, and each quote is found in the line and in the change. |
| only agent-authored tests; no agent-independent proof | The tests are right, and only their author is the same. |
| named site unchanged without a reason | The task names the place only to explain the fault. |
| no check references a changed symbol; changed symbol not referenced | A test reaches the code through a caller and never writes its name. |
| added public function not exercised; public function not exercised | The function is public for the module's own use. |
| named spec site uncovered; spec site uncovered | The site is an example in the task's text. |
| review block or UNMET; review block; review open; review note | The reviewer read the diff only and missed code that was there. |
| review defect | The reviewer is wrong about the code, and no check Loki runs can show it. |
| review question | Both readings of the issue are fine. |
| no stronger model allowed | The check that stalled was wrong, and no model could have passed it. |
| unfinished session | The session lists follow-up work nobody asked for. |
| implement stopped at its limit | The session was tidying up after the change was whole. |
| weakened or changed tests; weakened test | The task asks for the new value the test now expects. |
| shared test setup changed | The setup file gained a helper only the new test uses. |
| shared test stand-in changed | The stand-in follows a real change of the interface. |
| test runner settings changed; runner config; test settings changed | The task asks for the setting. |
| config in commit | The setting belongs to the feature. |
| unrelated edit | The file the task does not name is the one the fix has to touch, and no test covers it. |
| unrelated edit, per function | A helper the fix had to tidy is run only through a caller two steps away, and no check names it. |
| unrelated edit, when a reader holds it | At least two readings quote a removed line of the same file, one the request did not ask to change and that is not simply indented again, and that removal is what the person wanted. The reader holds only through these two existing kinds and can never give VERIFIED. |
| protected file changed | The task asks for the edit to the protected file. A file with a helper's name is an old test file, and the rules for old tests hold its edits (its old copy runs on the change, a lost assertion holds), when on both sides it holds cases that assert, does the same beside its cases, exports nothing, is named by no other file or runner setting and is no index file, which its folder's name loads, and its own copy passes there when the project's runner runs it by itself (`features/runner_config.ts` `editsOwnCases`, `stages/verify.ts` `oldTestsByContent`; `loki verify-pr` still goes by the name). Every other one, a runner config, a setup file, a fixture and a snapshot stay protected |
| intended change to a test | The change to the test is what the task asks for, and no line says so. |
| old red test that shows no value | The red test asks something else of the function too, which was wrong before and which nobody asked to change. |
| target merged in | The merge is all that was asked, and a person only wants to know that the checks pass on it. |
| merge not read | The merge is a plain one, and this git is too old to write it again. |
| conflict resolution leaves something out | Both sides changed the same number or name, and only one of the two could stay. |
| merge result fails | The check that fails on the merge also fails on the target alone. |
| merge result not checked | The target moved or the checks cannot run there, and the change is fine on it. |
| test runner settings not read | The settings file is valid and in a form Loki does not parse. |
| link added | The repository keeps its shared files as links. |
| named file elsewhere | The task names the file without its folder. |
| open choice the issue does not decide; open note | Both options are fine for everyone. |
| spec conflict | The two sentences speak of different things. |
| acceptance check did not answer | The answer was cut, and every line has a passing check. |
| sentence without a test; Wall copy or clause | One of Loki's own tests covers the sentence and lost its marker. |
| Wall test not executed or discarded | The change is covered by the repository's own tests. |
| check not run; not run | The check is about a part the change does not touch, or a lint or type tool the project asks for is not installed here and would have found nothing. |
| suite or check timed out; suite aborted | The suite is slow on this machine and passes elsewhere. |
| verify stopped at its time limit; verify stopped at the run cap; time ran out | What was left to run would have passed. |
| quick re-verify only | The last fix changed a comment. |
| reverse-dependent tests dropped | The dropped tests do not use the changed part. |
| base not measured | The base run could not start, and the change is fine. |
| holdout not executed | The held-out test needs a tool this machine does not have. |
| review did not run | The review tool was down. |
| Loki could not finish checking; harness-owned failure; verify not proven | The fault is Loki's own. |
| harness-owned failure, when the dependencies the change names could not be installed | Its checks are not run on older packages. The registry was away for a moment, or the lockfile installs on another machine, and the change is right. |
| fails the same way on base (environment); test command does not run; no runner or no test command; system interpreter | The project or this machine is the reason, not the change. |
| other | A line no rule knows is kept word for word and asked about. |
