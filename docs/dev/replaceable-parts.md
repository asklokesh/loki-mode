# Replaceable parts

Every outside system Loki talks to sits behind one small contract, so a team can swap the system without touching the rest of the product. The seven kinds are code host, deploy, database, secrets, notices, model endpoints and trigger (when work starts by itself: a schedule or a signed web call, under `loki-ts/src/lines/`, result files in `providers/conformance/trigger/`). `loki doctor --parts` lists every part with what it may do, what it cannot, where its key lives and its mark. `loki doctor --model <name or address>` says what a model endpoint can do.

## Rules a part follows

- A part is one file that exports one object that fits its contract. Nothing else in the product names the system behind it.
- A vendor name appears only in that file and in one registry line. A guard in `tests/min/hygiene.sh` reads `tests/min/fixtures/vendor-names.txt`; the list may only shrink.
- A part keeps no key in code, in a result file or in a message. It names where the key lives and the names of the values it needs.
- A part says plainly what it cannot do. A call it does not support returns that reason, never a guess.
- A part never raises a label and never makes a run VERIFIED.
- Anything that sends something out is recorded before and after it is sent.
- A part that is not the default can be turned off with `loki doctor --parts <id> --off` and back on with `--on`. A default part cannot be turned off. The switch is read from `~/.loki/parts-off.json` by `util/parts_off.ts`, and the part's own door must read it.
- Every statement about a system that was not reached says so: a check against a local stand-in is marked "passed on a stand-in", never "passed on the real system".

## The result file

Each part has one file, `providers/conformance/<contract>/<adapter>.json`, with these fields: contract, adapter, title, default, stand_in, can, cannot (a list of call and why), key_where, secret_names, mark, against, checked_at, loki_version, failed, removable and remove_instead. The mark is one of three: "real" (passed on the real system), "stand-in" (passed on a stand-in) and "not run". A file that cannot be read is listed as "not run" with the reason under failed. The older files directly in `providers/conformance` belong to agent checks and are not parts.

## Adding a part

1. Write one file beside the others of its kind, for example under `loki-ts/src/ship/adapters/` for a deploy target, exporting an object that fits the contract.
2. Add one registry line where the kind keeps its list (for example the deploy list in `loki-ts/src/ship/adapters/index.ts`).
3. Add one result file at `providers/conformance/<contract>/<adapter>.json`, with the mark "not run" until its conformance list has run against a local stand-in.
4. Run the conformance list of that kind against a stand-in, then set the mark to "stand-in" with `against` naming the stand-in and `checked_at` the time of that run.
5. Run `loki doctor --parts` and read the new row. If the guard in `tests/min/hygiene.sh` reports a vendor name in a file that is not listed, it belongs in an adapter file.
