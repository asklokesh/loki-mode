#!/usr/bin/env node
// Usage: node src/cli.js mean 1 2 3
import { mean } from "./stats.js";
const [cmd, ...rest] = process.argv.slice(2);
const nums = rest.map(Number);
if (cmd === "mean") { console.log(String(mean(nums))); process.exit(0); }
console.error(`unknown command: ${cmd ?? ""}`);
process.exit(2);
