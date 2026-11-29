import test from "node:test";
import assert from "node:assert/strict";
import { mean } from "../src/stats.js";
test("mean of three", () => assert.equal(mean([1, 2, 3]), 2));
test("mean rejects empty", () => assert.throws(() => mean([]), TypeError));
