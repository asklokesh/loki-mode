# Replaceable parts

Every outside system Loki talks to sits behind one small contract, so a team can swap the system without touching the rest of the product. The seven kinds are code host (GitHub, GitLab, Forgejo or plain git), deploy, database, secrets, notices, model endpoints and trigger (when work starts by itself: a schedule, a signed web call or an alert). Triggers are schedule, webhook and alertmanager (`loki-ts/src/lines/trigger.ts`); each is one registry line, proven by `lines/conformance.ts`, with a result file in `providers/conformance/trigger/`. `loki doctor --parts` lists every part with what it may do, what it cannot, where its key lives and its mark. `loki doctor --model <name or address>` says what a model endpoint can do.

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

## Code hosts on any address

GitLab and Forgejo are two more code hosts (`loki-ts/src/integrations/gitlab.ts` and `forgejo.ts`, registered in `other_hosts.ts`). Each talks to the host's own REST API at the address of the remote, so a server a company runs itself works as soon as it is named. Their key is read from one value, `LOKI_GITLAB_TOKEN` or `LOKI_FORGEJO_TOKEN`; it goes to git through a one-shot credential helper and to the API only at the pinned origin, a redirect to another host is not followed, and it is never put in a URL, an argument or an answer. What the two share lives once in `restHost` in `git_plain.ts`. The key is tried once at its host before a run spends anything (`hostReady` in `other_hosts.ts`); that shows it can read the repository, not that it may write. A push to such a host runs without the person's own git settings, so a proxy, a certificate or an `insteadOf` rule set there does not apply to it.

How a host is named for a system: `loki doctor --repo --name-host gitlab` in the repository names its host. In full: gitlab.com and codeberg.org are known by their address. Any other host is named with `LOKI_CODE_HOSTS="git.example.com=gitlab,code.example.org=forgejo"` or with the file `code-hosts.json` under the Loki home (an object of host to system; the environment wins). `askHost` in `other_hosts.ts` can ask a server which kind it is, sending no key. A host that is not named and not known by its address gets plain git.

Not built: Azure DevOps, Bitbucket, and the verify check as a pipeline template for these hosts.

The result files for these two say "stand-in": they passed the whole conformance list (`code_host_conformance.ts`) against a local answerer, which also answers 401, 500, a slow answer, a cut answer and a redirect. The real services were not called.
