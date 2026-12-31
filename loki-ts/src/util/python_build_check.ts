// The unittest full-suite argv.
/** Stdlib discovery args after the interpreter; check_result.ts reuses them for the unittest full suite. */
export const UNITTEST_DISCOVER_ARGS: readonly string[] = ["-m", "unittest", "discover", "-p", "test_*.py"];
