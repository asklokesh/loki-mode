import "./home-guard.ts";
// The proof record a made receipt needs to read VERIFIED, built by the product's own proofBlock (loki-ts/src/util/label_gate.ts) as a run seals it:
// one check that was there before the change, failed on its assertion without it and passes with it. New file: the made receipts are in several suites
// and fixtures, and none of them owns this. As a command it prints the record, for shell and python fixtures.
import { proofBlock } from "../../../loki-ts/src/util/label_gate.ts";

export const PROOF = proofBlock([{ id: "test:fixture", reading: "old-test", author: "old", before: "assertion", standin: "not needed", after: "pass", statement: { text: "expect(add(2, 3)).toBe(5)", line: 1 }, rests_on: { kept: ["add"], invented: [] }, kept_lines_ran: null }]);
if (import.meta.main) console.log(JSON.stringify(PROOF));
