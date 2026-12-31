import "./home-guard.ts";
// The counts verify reads from CTest, XCTest, Swift Testing and bazel test (util/check_result.ts toolSummary), and that the other runners read as before.
// Usage: bun suite-counts.ts <repo root>   Prints PASS or FAIL lines.
const root = process.argv[2]!;
const { classifyCheck, testCount, isExitCodedScript, EXIT_CODED_COUNT } = await import(`${root}/loki-ts/src/util/check_result.ts`);
const { failIds, failedCount } = await import(`${root}/loki-ts/src/engine10/failures.ts`);

const eq = (name: string, got: unknown, want: unknown): void => console.log(JSON.stringify(got) === JSON.stringify(want) ? `PASS ${name}` : `FAIL ${name}: got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);
/** result, count of executed tests, the count text */
const read = (out: string, ok: boolean): unknown[] => { const c = classifyCheck({ kind: "test", ok, out }); return [c.result, c.n ?? null, c.count ?? null]; };

const ctestPass = `    Start 1: add
1/2 Test #1: add ..............................   Passed    0.00 sec
    Start 2: sub
2/2 Test #2: sub ..............................   Passed    0.00 sec

100% tests passed, 0 tests failed out of 2

Label Time Summary:
unit    =   0.01 sec*proc (2 tests)

Total Test time (real) =   0.02 sec
`;
const ctestFail = `    Start 1: add
1/3 Test #1: add ..............................***Failed    0.00 sec
100% tests passed, 0 tests failed out of 9
    Start 2: sub
2/3 Test #2: sub ..............................   Passed    0.00 sec
    Start 3: mul
3/3 Test #3: mul ..............................***Failed    0.00 sec

33% tests passed, 2 tests failed out of 3

Total Test time (real) =   0.02 sec

The following tests FAILED:
\t  1 - add (Failed)
\t  3 - mul (SEGFAULT)
Errors while running CTest
`;
const ctestNotRun = `40% tests passed, 3 tests failed out of 5

Total Test time (real) =   0.02 sec

The following tests FAILED:
\t  3 - mul (Not Run)
\t  4 - div (Not Run)
\t  5 - mod (Failed)
Errors while running CTest
`;
eq("ctest pass", read(ctestPass, true), ["pass", 2, null]);
eq("ctest fail, a printed summary mid-run is not read", [...read(ctestFail, false), failIds(ctestFail)], ["fail", 3, null, ["add", "mul"]]);
eq("ctest, bazel: the failed count the base comparison reads", [failedCount(ctestFail), failedCount(ctestPass)], [2, 0]); // plant: failures.ts failedCount without javaSummary reads [null,null]
eq("ctest with 2 Not Run", [...read(ctestNotRun, false), failIds(ctestNotRun)], ["fail", 3, null, ["mul", "div", "mod"]]);
eq("ctest exit 0 with failures is no pass", read(ctestFail, true)[0], "not_run");
eq("ctest cut before its closing line", testCount("100% tests passed, 0 tests failed out of 9\n"), null);

const xcodePass = `Command line invocation:
    /Applications/Xcode.app/Contents/Developer/usr/bin/xcodebuild test -scheme Calc
Test Suite 'All tests' started at 2026-12-31 10:00:00.000.
Test Suite 'All tests' passed at 2026-12-31 10:00:01.000.
\t Executed 3 tests, with 1 test skipped and 0 failures (0 unexpected) in 0.002 (0.004) seconds
** TEST SUCCEEDED **
`;
const xcodeFail = `Test Suite 'All tests' failed at 2026-12-31 10:00:01.000.
/p/CalcTests.swift:9: error: -[CalcTests.CalcTests testAdd] : XCTAssertEqual failed: ("1") is not equal to ("2")
/p/CalcTests.swift:10: error: -[CalcTests.CalcTests testAdd] : XCTAssertTrue failed
Test Suite 'All tests' failed at 2026-12-31 10:00:01.000.
\t Executed 2 tests, with 2 failures (0 unexpected) in 0.002 (0.004) seconds
** TEST FAILED **
`;
const swiftPass = `Build complete!
Test Suite 'All tests' passed at 2026-12-31 10:00:01.000
\t Executed 0 tests, with 0 failures (0 unexpected) in 0.0 (0.0) seconds
\u25c7 Test run started.
\u2714 Test add() passed after 0.001 seconds.
\u2714 Test run with 4 tests passed after 0.001 seconds.
`;
const swiftFail = `\u25c7 Test run started.
\u2718 Test add() recorded an issue at CalcTests.swift:4:5: Expectation failed
\u2718 Test run with 2 tests failed after 0.001 seconds with 1 issue.
`;
eq("xcodebuild pass", read(xcodePass, true), ["pass", 2, null]);
eq("xcodebuild fail", [...read(xcodeFail, false), failIds(xcodeFail)], ["fail", 2, null, ["CalcTests.CalcTests testAdd"]]);
eq("xcodebuild cut before its closing line", testCount(xcodePass.replace("** TEST SUCCEEDED **\n", "")), null);
eq("Swift Testing pass", read(swiftPass, true), ["pass", 4, null]);
eq("Swift Testing fail", read(swiftFail, false), ["fail", 2, null]);
eq("two Swift Testing reports that disagree", testCount(`${swiftPass}\u2714 Test run with 9 tests passed after 0.001 seconds.\n`), null);

const bazelPass = `//calc:add_test                                                          PASSED in 0.1s
Executed 1 out of 1 test: 1 test passes.
`;
const bazelFail = `//calc:add_test                                                          PASSED in 0.1s
//calc:sub_test                                                          FAILED in 0.2s
  /tmp/out/testlogs/calc/sub_test/test.log

Executed 2 out of 2 tests: 1 test passes and 1 fails locally.
`;
const bazelCached = `//calc:add_test                                                 (cached) PASSED in 0.1s
Executed 0 out of 3 tests: 3 tests pass.
`;
eq("bazel pass", read(bazelPass, true), ["pass", 1, null]);
eq("bazel fail", [...read(bazelFail, false), failIds(bazelFail)], ["fail", 2, null, ["//calc:sub_test"]]);
eq("bazel with every result cached ran nothing", read(bazelCached, true)[0], "not_run");
eq("bazel with some results cached says how many", read(bazelCached.replace("Executed 0 out", "Executed 1 out"), true), ["pass", 3, "2 of 3 results came from the cache"]);
const ctestOf = (name: string): string => `67% tests passed, 1 tests failed out of 3\n\nTotal Test time (real) =   0.02 sec\n\nThe following tests FAILED:\n\t  2 - ${name} (Failed)\n`;
eq("two ctest reports keep every failed name", failIds(ctestOf("new_regression") + ctestOf("preexisting")), ["new_regression", "preexisting"]);
eq("an unread ctest report beside a bazel one is not dropped", testCount(`${ctestFail}${ctestPass}${bazelPass}`), null);
const dotnet = "Passed!  - Failed:     0, Passed:     2, Skipped:     0, Total:     2, Duration: 2 ms - Calc.dll (net8.0)\n";
eq("a printed report of another tool does not replace dotnet's", testCount(`${bazelPass}${dotnet}`), 2);

eq("a report a dotnet test prints does not replace dotnet's own failures", read("100% tests passed, 0 tests failed out of 3\n\nTotal Test time (real) =   0.10 sec\nFailed!  - Failed:     2, Passed:     3, Skipped:     0, Total:     5, Duration: 2 ms - Calc.dll (net8.0)\n", true)[0], "fail");
eq("swift test --parallel is unmeasured, not zero tests", testCount("[1/2] Testing CalcTests.AddTests/testAdd\n[2/2] Testing CalcTests.AddTests/testSub\n\u25c7 Test run started.\n\u2714 Test run with 0 tests in 0 suites passed after 0.001 seconds.\n"), null);
eq("pytest as before", testCount("===== 3 passed, 1 skipped in 0.12s ====="), 3);
eq("jest as before", testCount("Test Suites: 1 passed, 1 total\nTests:       4 passed, 4 total\n"), 4);
eq("go as before", testCount("=== RUN   TestAdd\n--- PASS: TestAdd (0.00s)\nPASS\nok  \tcalc\t0.001s\n"), 1);
eq("cargo as before", testCount("running 1 test\ntest add ... ok\n\ntest result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out\n"), 1);
eq("maven as before", testCount("[INFO] Results:\n[INFO] Tests run: 2, Failures: 0, Errors: 0, Skipped: 0\n[INFO] BUILD SUCCESS\n"), 2);
eq("dotnet as before", testCount("Passed!  - Failed:     0, Passed:     5, Skipped:     0, Total:     5, Duration: 2 ms - Calc.dll (net8.0)\n"), 5);

// A package suite that is a plain script is judged by its exit code (package_suite.ts hands classifyCheck isExitCodedScript of the line). It never
// carries a count, so it is not proof that a test ran. A command that names a test framework, or has "test" in it, is never read that way.
const suite = (cmd: string, ok: boolean, out: string): unknown[] => { const c = classifyCheck({ kind: "test", ok, out, exitCoded: isExitCodedScript(cmd) }); return [c.result, c.n ?? null, c.count ?? null]; };
eq("bash check.sh exit 0 with no count passes as an exit-coded check, with no n", suite("bash check.sh", true, "all good\n"), ["pass", null, EXIT_CODED_COUNT]);
eq("python verify.py exit non-zero fails", suite("python verify.py", false, "mismatch in ledger\n"), ["fail", null, EXIT_CODED_COUNT]);
for (const cmd of ["pytest", "python -m pytest", "npx jest", "bash run-tests.sh", "python test_all.py", "bash scripts/test.sh", "node test/run.js", "make test", "bash check.sh && pytest"])
  eq(`${cmd} exit 0 with no count stays not_run`, suite(cmd, true, "all good\n")[0], "not_run");
eq("an exit-coded script that prints a runner summary keeps the count", suite("bash check.sh", true, "===== 3 passed in 0.12s =====\n"), ["pass", 3, null]);
eq("an exit-coded script whose summary counts 0 tests stays not_run", suite("bash check.sh", true, "===== 0 passed in 0.01s =====\n").slice(0, 2), ["not_run", 0]);
