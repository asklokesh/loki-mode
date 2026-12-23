// Token redaction for one-line terminal output. Patterns ported from autonomy/lib/proof_redact.py
// (order matters: specific before generic). ponytail: tokens and Bearer only; full proof redaction stays in Python.
/** TEN-SECURITY-25: key=value, key: value and JSON "key": "value" for names ending in password, passwd, secret, token or api_key. The name must END with the
 *  keyword as its own segment so max_tokens, token_count and tokens: stay readable. A match starts only where no name char precedes it (linear on long a_a_a runs, never mid-word
 *  as in mytoken=1) and consumes leading and repeated separators, so --password=, --db-password=, _token= and __SECRET= still redact. Values already redacted ([REDACTED...]) are skipped, which keeps the rule idempotent. */
const ASSIGNMENT = /((?<![A-Za-z0-9_.-])[_.-]*(?:[A-Za-z0-9]+[_.-]+)*(?:password|passwd|secret|token|api[_-]?key|apikey)["']?\s*[:=]\s*)((?:"(?!\[REDACTED)(?:\\.|[^"\\\n])+")|(?:'(?!\[REDACTED)(?:\\.|[^'\\\n])+')|(?!["']|\[REDACTED)[^\s"',;&]+)/gi;
/** Values that are identifiers, not secrets, shared by GLUED_ASSIGNMENT and CAMEL_ASSIGNMENT (bare values only): ALL_CAPS with a leading letter and at least one underscore (RIGHT_PAREN_TOKEN; digits-only and underscore-free uppercase values such as ABCDEFGHJKLMNPQRSTUV are candidate secrets), PascalCase (KeyObject), and a kebab or snake
 *  name of 2+ lowercase segments ending in a resource word (autonomi-secrets). Each must span the whole value, so a dot or any other character makes it a candidate secret. A single
 *  lowercase word (correcthorse) is NOT an identifier. Accepted residual: a PascalCase passphrase (CorrectHorseBattery) reads as an identifier and stays readable. Segments are separator-delimited, so every alternative is linear. */
const IDENT = String.raw`[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+(?![^\s"',;&])|(?:[A-Z][a-z]+)+(?![^\s"',;&])|[a-z]+(?:[-_][a-z]+)*[-_](?:secrets?|passwords?|tokens?|keys?|creds|config)(?![^\s"',;&])`;
const ci = (w: string): string => [...w].map((c) => (/[a-z]/.test(c) ? `[${c}${c.toUpperCase()}]` : c)).join("");
const KEYWORDS = ["password", "passwd", "secret", "token"].map(ci).join("|") + `|${ci("api")}[_-]?${ci("key")}|${ci("apikey")}`;
/** A name that ends in the keyword with no separator (MYTOKEN=, xtoken=, 9token=) redacts only when the value looks like a credential (16+ of [A-Za-z0-9_-]), so mytoken=1 stays readable.
 *  Same name-start guard as ASSIGNMENT keeps it linear; the value is never an already-redacted marker, which keeps the rule idempotent. The keyword is case-insensitive via explicit
 *  classes (not the i flag) so the IDENT exemption stays case-sensitive; a bare IDENT value (nextToken: RIGHT_PAREN_TOKEN, existingSecret=autonomi-secrets) stays readable. */
const GLUED_ASSIGNMENT = new RegExp(String.raw`((?<![A-Za-z0-9_.-])[_.-]*(?:[A-Za-z0-9]+[_.-]+)*[A-Za-z0-9]*(?:${KEYWORDS})["']?\s*[:=]\s*(?:["'](?=[A-Za-z0-9_-]{16})|(?!["'])(?!${IDENT})(?=[A-Za-z0-9_-]{16})))[A-Za-z0-9_-]{16,}[^\s"',;&]*`, "g");
/** camelCase and privateKey names ASSIGNMENT cannot see (adminPassword, clientSecret, refreshToken, privateKey, private_key): the name ends in Password, Secret, Token
 *  (#738: a 12-character refreshToken value was below GLUED_ASSIGNMENT's 16) or private key; maxTokens and nextToken: RIGHT_PAREN_TOKEN stay readable. Floor: 8 characters bare
 *  (the NIST 800-63B minimum password length; keeps "password: none", "secret=true" readable), 6 when the value has a digit (hunter2, abc123: a digit makes a short value a likely password,
 *  and a bare 6-char digit-bearing identifier is rare), 4 inside quotes (a quote marks a literal). Placeholders (${VAR}, <value>, {{x}}, [REDACTED]), calls (createPrivateKey({) and IDENT
 *  values stay readable. */
const CAMEL_ASSIGNMENT = new RegExp(String.raw`((?<![A-Za-z0-9_.-])[A-Za-z0-9_.-]*(?:[a-z0-9](?:Password|Secret|Token)|[Pp]rivate[_-]?[Kk]ey)["']?\s*[:=]\s*)((?:"(?!\[REDACTED|<|\$\{|\{\{)(?:\\.|[^"\\\n]){4,}")|(?:'(?!\[REDACTED|<|\$\{|\{\{)(?:\\.|[^'\\\n]){4,}')|(?!${IDENT}|["'\[$<{]|[\w.$]+[({])(?:(?=[^\s"',;&]*[0-9])[^\s"',;&]{6,}|[^\s"',;&]{8,}))`, "g");
const BEARER_RULE: [RegExp, string] = [/(Bearer\s+)[A-Za-z0-9._~+/=-]{20,}/g, "$1[REDACTED]"];
const RULES: [RegExp, string | ((...a: string[]) => string)][] = [
  [/sk-ant-[A-Za-z0-9_-]{20,}/g, "[REDACTED:ANTHROPIC_KEY]"],
  [/lka_[A-Za-z0-9._-]{20,}/g, "[REDACTED:LOKI_AGENT_TOKEN]"],
  [/github_pat_[A-Za-z0-9_]{20,}/g, "[REDACTED:GITHUB_TOKEN]"],
  [/gh[pousr]_[A-Za-z0-9]{20,}/g, "[REDACTED:GITHUB_TOKEN]"],
  [/xox[baprs]-[A-Za-z0-9-]{10,}/g, "[REDACTED:SLACK_TOKEN]"],
  [/(?:AKIA|ASIA)[0-9A-Z]{16}/g, "[REDACTED:AWS_KEY]"],
  [/(AccountKey=)[A-Za-z0-9+/]{40,}={0,2}/g, "$1[REDACTED:AZURE_KEY]"],
  [/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "[REDACTED:JWT]"],
  [/SG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g, "[REDACTED:SENDGRID_KEY]"],
  [/(?<![A-Za-z0-9])SK[0-9a-f]{32}\b/g, "[REDACTED:TWILIO_KEY]"],
  [/pypi-AgEI[A-Za-z0-9_-]{50,}/g, "[REDACTED:PYPI_TOKEN]"],
  [/\bshp(?:at|ca|pa|ss)_[a-f0-9]{32}\b/g, "[REDACTED:SHOPIFY_TOKEN]"],
  [/\bPMAK-[a-f0-9]{24}-[a-f0-9]{34}\b/g, "[REDACTED:POSTMAN_KEY]"],
  [/dapi[a-f0-9]{32}(?:-\d)?\b/g, "[REDACTED:DATABRICKS_TOKEN]"],
  [/(?<![A-Za-z0-9])key-[a-f0-9]{32}\b/g, "[REDACTED:MAILGUN_KEY]"],
  [/dckr_pat_[A-Za-z0-9_-]{20,}/g, "[REDACTED:DOCKER_TOKEN]"],
  [/lkr_[A-Za-z0-9._-]{20,}/g, "[REDACTED:LOKI_RUN_TOKEN]"], // #792: a queue worker's run token (packages/control-plane/src/db/tenancy.ts mintRunToken); a cut one is a CUT_RULES shape
  [/dop_v1_[a-f0-9]{64}\b/g, "[REDACTED:DIGITALOCEAN_TOKEN]"],
  [/ya29\.[A-Za-z0-9_-]{20,}/g, "[REDACTED:GOOGLE_OAUTH_TOKEN]"],
  [/AIza[A-Za-z0-9_-]{35}/g, "[REDACTED:GOOGLE_KEY]"],
  [/glpat-[A-Za-z0-9_-]{20,}/g, "[REDACTED:GITLAB_TOKEN]"],
  [/npm_[A-Za-z0-9]{36}/g, "[REDACTED:NPM_TOKEN]"],
  [/hf_[A-Za-z0-9]{30,}/g, "[REDACTED:HF_TOKEN]"],
  [/(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g, "[REDACTED:STRIPE_KEY]"],
  [/whsec_[A-Za-z0-9]{16,}/g, "[REDACTED:STRIPE_WEBHOOK_SECRET]"],
  [/\bhooks\.slack\.com\/services\/[A-Z0-9]+\/[A-Z0-9]+\/[A-Za-z0-9]{16,}/g, "hooks.slack.com/services/[REDACTED:SLACK_WEBHOOK]"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[REDACTED:PRIVATE_KEY]"],
  [/sk-[A-Za-z0-9_-]{20,}/g, "[REDACTED:OPENAI_KEY]"],
  BEARER_RULE,
  [/(\b[a-z][a-z0-9+.-]{0,63}:\/\/)[^\s/?#@]+@/gi, "$1[REDACTED]@"], // TEN-SECURITY-26: a bounded scheme keeps this linear; unbounded, every word start in a long a--a run rescanned it (quadratic)
  [ASSIGNMENT, (_m: string, pre: string, val: string) => (val[0] === '"' || val[0] === "'" ? `${pre}${val[0]}[REDACTED]${val[0]}` : `${pre}[REDACTED]`)],
  [GLUED_ASSIGNMENT, "$1[REDACTED]"],
  [CAMEL_ASSIGNMENT, (_m: string, pre: string, val: string) => (val[0] === '"' || val[0] === "'" ? `${pre}${val[0]}[REDACTED]${val[0]}` : `${pre}[REDACTED]`)],
  [/(\bAuthorization\s*[:=]\s*)(?:Basic|Bearer|Token|Digest)?\s*[^\s,;"']+/gi, "$1[REDACTED]"],
];
const QUERY_SEGMENT = /\?[^\s#"'<>]+/g;
const SECRET_PARAM = /([?&](?:access_token|token|api_key|apikey|password|secret|sig)=)[^&\s#"']*/gi;
const redactQuery = (s: string): string =>
  s.replace(QUERY_SEGMENT, (q) => q.replace(SECRET_PARAM, "$1[REDACTED]"));
const redactOnce = (s: string): string => redactQuery(RULES.reduce((a, [re, to]) => (typeof to === "string" ? a.replace(re, to) : a.replace(re, to)), s));
/** Q17-05b: one pass is not idempotent. A \b rule (TWILIO, DIGITALOCEAN) runs before a later rule (GOOGLE_KEY, OPENAI) whose marker creates a new word
 *  boundary next to the earlier token, so a second pass redacts more. Layers that hash (engine) and re-redact (shipper, ingest) must agree on bytes, so
 *  iterate to a fixpoint. Every pass that changes the text removes a secret, so the bound is never reached by real data. */
const MAX_PASSES = 32;
/** Unicode format and bidirectional controls (ADR-0007 trust section: U+200B to U+200F, U+202A to U+202E, U+2066 to U+2069), plus the soft hyphen,
 *  U+061C, U+180E, U+2060 to U+2064 and the BOM: stripped from instruction files, the repository card and knowledge facts on read, and facts on write. */
const INVISIBLE = /[\u00AD\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;
export const stripInvisible = (s: string): string => s.replace(INVISIBLE, "");
export const redactSecrets = (s: string): string => {
  let cur = s;
  for (let i = 0; i < MAX_PASSES; i++) {
    const next = redactOnce(cur);
    if (next === cur) return cur;
    cur = next;
  }
  return cur;
};
/** OUTBOUND-EVIDENCE-MASK (#682): the cut shapes. Run output reaches a receipt, a pull request body or a comment after a cut (the proof helper's
 *  300-character snippet, a 300 or 2000 character copy), and a cut token is shorter than its rule asks, so redactSecrets leaves it (measured on
 *  11.196.1: a JWT cut in its header or payload with no key name, `"jwt":"<cut>`, `Bearer <12 chars>`, a cut `ghp_`). Two shapes: a JWT a cut ended
 *  early (eyJ plus 10 or more base64url characters, with up to two more dot-separated runs), anywhere; and, at the END OF A LINE only (where a cut
 *  ends it), a key prefix from RULES followed by 4 or more of that rule's own characters, or `Bearer ` and 4 or more value characters. The prefixes
 *  and their characters are read from the RULES sources, so the two cannot drift; a prefix of fewer than 3 characters (SK) is left out. */
const CUT_PREFIX = /^(?:\\b|\(\?<!\[A-Za-z0-9\]\))?((?:[A-Za-z0-9_-]|\\\.|\[[a-z]+\]|\(\?:[A-Za-z0-9|]+\))+?)(\[[^\]]+\])(?:\{\d|\+)/;
const prefixLen = (p: string): number => p.replace(/\(\?:([^|)]+)[^)]*\)/g, "$1").replace(/\[[a-z]+\]/g, "x").replace(/\\\./g, ".").length;
const CUT_RULES: [RegExp, string][] = [
  [/(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]*){0,2}/g, "[REDACTED:JWT]"],
  ...RULES.flatMap(([re, to]): [RegExp, string][] => {
    const m = CUT_PREFIX.exec(re.source);
    return m && typeof to === "string" && to.startsWith("[REDACTED") && prefixLen(m[1]!) >= 3 ? [[new RegExp(`(?<![A-Za-z0-9_-])${m[1]}${m[2]}{4,}(?=\\r?$)`, "gm"), to]] : [];
  }),
  [/(\b[Bb]earer\s+)[A-Za-z0-9._~+/=-]{4,}(?=\r?$)/gm, "$1[REDACTED]"],
];
/** Text a run's own commands printed, on its way into a receipt, a pull request body or a comment: redactSecrets plus the cut shapes, to a fixpoint
 *  (idempotent). Only for copies of run output: the records a label is computed from stay raw, and a signature, digest or passport is never passed
 *  through it (a base64url signature or a DSSE payload starts with or holds a token shape by chance). With no cut shape in the text it equals
 *  redactSecrets byte for byte; redactSecrets and RULES are unchanged, so every layer that hashes events still agrees on bytes. */
export const maskOutbound = (s: string): string => {
  let cur = s;
  for (let i = 0; i < MAX_PASSES; i++) {
    const next = CUT_RULES.reduce((a, [re, to]) => a.replace(re, to), redactSecrets(cur));
    if (next === cur) return cur;
    cur = next;
  }
  return cur;
};
/** The rules that know a secret by its own shape. The name rules (password=, token:) are left out: in code they match the code (`token = next()`). */
const SHAPE_RULES = RULES.filter(([, to]) => typeof to === "string" && to.includes("[REDACTED:"));
/** A whole prompt on its way to a model endpoint, whatever built it (#741): each token known by its shape is masked, and a web token a cut ended early; every other byte, the
 *  code in it included, stays. The gates call it: engine10/session.ts childEnv (every session, on every provider route), runner/sdk_invoker.ts runJudge and toolLessCall,
 *  the read-only CLI calls (reviewArgv, consultCallFor, patchCallFor), runner/providers.ts projectGuidance, buildOpencodeArgv, the texts a hook adds to a session (runner/stop_checks.ts, runner/compact_card.ts), its memory file and the Hub's Ask. It is the last net, not the only one: a builder that quotes what a command of
 *  the run printed masks that text with maskOutbound itself. tests/min/fixtures/model-gates.ts lists the gates and fails when a call reaches a provider past them. */
export const maskForModel = (s: string): string => {
  let cur = s;
  for (let i = 0; i < MAX_PASSES; i++) {
    const next = [...SHAPE_RULES, CUT_RULES[0]!].reduce((a, [re, to]) => a.replace(re, to as string), cur);
    if (next === cur) return cur;
    cur = next;
  }
  return cur;
};
/** A script Loki keeps and runs again: only a whole provider token, never inside a longer word (`task-...` holds `sk-`). A web token, a Bearer value and the cut
 *  shapes stay: a script that signs in with one it made up for its own server has to keep working, and here a line end is no cut. */
const SCRIPT_RULES = SHAPE_RULES.filter(([, to]) => to !== "[REDACTED:JWT]").map(([re, to]): [RegExp, string] => [new RegExp(`(?<![A-Za-z0-9])(?:${re.source})`, re.flags), to as string]);
export const maskTokens = (s: string): string => SCRIPT_RULES.reduce((a, [re, to]) => a.replace(re, to), s);
/** What a run's own commands printed, masked where it is first read (engine10/proof_rerun.ts runProofScript), so no stored copy of it holds a token: each
 *  token known by its shape, a whole Bearer value of any shape, and every cut shape, to a fixpoint (the proof helper cuts with tail -c and cut -c before Loki reads). maskForModel leaves the cut key
 *  shapes and maskOutbound adds the name rules, which in test output match the code. A marker is never empty, so "printed something" reads as before. */
export const maskCaptured = (s: string): string => {
  let cur = s;
  for (let i = 0; i < MAX_PASSES; i++) {
    const next = [...SHAPE_RULES, BEARER_RULE, ...CUT_RULES].reduce((a, [re, to]) => a.replace(re, to as string), cur);
    if (next === cur) return cur;
    cur = next;
  }
  return cur;
};
/** Redacts every string value and object key (arrays and objects recursed); non-strings pass through. Idempotent (redactSecrets is a fixpoint), so redacting at source and again at ship or ingest is a no-op. */
export const redactDeep = (x: unknown): unknown =>
  typeof x === "string" ? redactSecrets(x)
  : Array.isArray(x) ? x.map(redactDeep)
  : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).map(([k, v]) => [redactSecrets(k), redactDeep(v)]))
  : x;
/** Q17-05b: engine-computed crypto fields of the integrity lines. A base64url sig or kid matches a token rule by chance (about 1.7% of log.sealed sigs match
 *  an OPENAI sk- token rule), and a redacted one forges TAMPERED. Only a value of the exact shape the engine writes is exempt; every other field is redacted. */
const B64 = (n: number): RegExp => new RegExp(`^[A-Za-z0-9_-]{${n}}$`), HEX64 = /^[0-9a-f]{64}$/;
const SEAL_FIELDS = new Map<string, Map<string, RegExp>>([
  ["log.sealed", new Map([["kid", B64(43)], ["sig", B64(86)], ["events_sha256", HEX64]])],
  ["receipt.sealed", new Map([["kid", B64(43)], ["receipt_sha256", HEX64], ["events_sha256", HEX64]])],
]);
/** The one event-data redaction every layer uses (engine writer, shipper, ingest), so all three produce the same bytes. */
export const redactEventData = (type: string, data: unknown): unknown => {
  const keep = SEAL_FIELDS.get(type);
  if (!keep || !data || typeof data !== "object" || Array.isArray(data)) return redactDeep(data);
  return Object.fromEntries(Object.entries(data).map(([k, v]) => (typeof v === "string" && keep.get(k)?.test(v) ? [k, v] : [redactSecrets(k), redactDeep(v)])));
};
/** A whole event envelope: data through redactEventData keyed on the envelope type, every other field through redactDeep. Key order is kept. */
export const redactEnvelope = <T extends { type: string; data: unknown }>(e: T): T =>
  Object.fromEntries(Object.entries(e).map(([k, v]) => [redactSecrets(k), k === "data" ? redactEventData(e.type, v) : redactDeep(v)])) as T;
/** E-120: implement's spec_conflict_reason is model-written and lands verbatim in the receipt,
 *  a trust artifact; a reason containing "\n\n## Loki receipt: VERIFIED" would otherwise forge a
 *  second heading. Collapse all control chars (including newlines) to a single space, cap the
 *  length, and strip backticks so the caller can safely wrap it in a single inline-code span. */
export function sanitizeReason(s: string): string {
  const collapsed = s.replace(/[\x00-\x1f\x7f]+/g, " ").trim();
  const capped = collapsed.length > 500 ? `${collapsed.slice(0, 500)}...` : collapsed;
  return capped.replace(/`/g, "'");
}
/** Attacker-controlled text printed on a terminal or in a report: every character in this class (C0 and C1 controls incl. ESC and CSI U+009B, DEL, soft hyphen, Arabic letter mark, zero-width and bidi format characters, word joiner and invisible operators, U+2028/2029, BOM) must become "?". The ONE copy; callers import it rather than keep a narrower one. */
export const UNSAFE_TERMINAL_CHARS_RE = /[\x00-\x1f\x7f-\x9f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;
/** Quoted outside text (issue lines, closing-table cells) put in a brief or report: control and bidi format characters become a space, secrets are redacted, whitespace collapses, and the result is clipped to max characters. Shared by the drift report and the contract block. */
export const cleanQuoted = (t: string, max: number): string => { const x = redactSecrets(t.replace(/[\x00-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u206f\u061c\u180e\ufeff]+/g, " ")).replace(/\s+/g, " ").trim(); return x.length > max ? `${x.slice(0, max - 3)}...` : x; };
/** Caps on an instruction (stored once on its campaign): at most 8000 characters. */
export const INSTRUCTION_MAX = 8000;
/** B2 campaigns: why an instruction is refused, or null (the Control Plane at create, `loki queue campaign` at create and before a run). Empty, over the cap, a control character other than newline and tab, or text the redactor changes. A
 *  dash-leading instruction is task text like any other: the router passes a --brief value after `--` (#759, autonomy/route.sh), so it is never a flag. */
export function instructionProblem(text: unknown): string | null {
  if (typeof text !== "string" || text.trim() === "") return "the instruction is empty";
  if (text.length > INSTRUCTION_MAX) return `the instruction is ${text.length} characters; at most ${INSTRUCTION_MAX}`;
  if (/[\x00-\x08\x0b-\x1f\x7f]/.test(text)) return "the instruction holds a control character (only newline and tab are allowed)";
  if (redactSecrets(text) !== text) return "a secret-looking value (a token, a key or a password) was found in the instruction; remove it";
  return null;
}
