// Hold classes and the named approver (#1012, founder decision 16): the changes a team with no engineer cannot judge alone. Each class is read from the
// change and from what was asked; it holds the change until the approver the team named answers for that commit. New file: engine10/hold_labels.ts owns
// what holds a label (what Loki could not show); this owns what a person must answer even when everything was shown.
import { judge, type JudgeCtx } from "../features/opus_consult.ts";
import { redactSecrets } from "../util/redact.ts";
import { isTestFile } from "../util/test_file_text.ts";
import { isDocument, MIGRATION_FILE, type Change, type ChangedFile } from "./change.ts";
import type { ReadLine } from "./ledger.ts";
import { POLICY_FILE, type ProductionPolicy } from "./targets.ts";

export const HOLD_CLASSES = ["production-data", "sign-in", "payments", "personal-data", "infrastructure", "permissions"] as const;
export type HoldClass = (typeof HOLD_CLASSES)[number];

interface Rule { words: string; judge: string; path: RegExp; lines: RegExp; asked: RegExp }
const RULES: Record<HoldClass, Rule> = {
  "production-data": {
    words: "changes to production data",
    judge: "someone who can judge what a migration does to live data",
    get path() { return MIGRATION_FILE; }, // read when used: ./change.ts and this file can load each other
    lines: /\b(alter|drop|truncate)\s+table\b|\bdelete\s+from\b|\bupdate\s+\w+\s+set\b/i,
    asked: /\b(migrat\w+|backfill|schema change|(alter|drop) (the )?(table|column))\b/i,
  },
  "sign-in": {
    words: "sign-in",
    judge: "someone who can judge how people sign in",
    path: /(^|\/)(auth|authn|oauth|sso|saml|session|login|signin|sign-in|password|mfa|jwt)[\w.-]*(\/|\.|$)/i,
    lines: /\b(bcrypt|argon2|jwt\.(sign|verify)|passport\.|createSession|set-?cookie|verifyPassword|password_hash)\b/i,
    asked: /\b(sign[- ]?in|log[- ]?in|sign[- ]?up|password|single sign-on|sso|two-factor|mfa|oauth)\b/i,
  },
  payments: {
    words: "payments",
    judge: "someone who answers for money taken from customers",
    path: /(^|\/)(payments?|billing|checkout|stripe|invoices?|refunds?|subscriptions?)[\w.-]*(\/|\.|$)/i,
    lines: /\b(stripe|paypal|braintree|adyen)\b|\b(chargeCustomer|createPayment|paymentIntent|refund)\w*\s*\(/i,
    asked: /\b(payments?|billing|charge (the )?(card|customer)|checkout|refunds?|invoices?|credit cards?)\b/i,
  },
  "personal-data": {
    words: "personal data",
    judge: "someone who answers for the personal data you hold",
    path: /(^|\/)(pii|gdpr|personal[-_]?data|privacy|consent)[\w.-]*(\/|\.|$)/i,
    lines: /\b(date_?of_?birth|birth_?date|passport_?(no|number)|social_?security|ssn|national_?id|home_?address|phone_?number|medical_?record)\b/i,
    asked: /\b(personal data|personal information|pii|gdpr|date of birth|home address(es)?|health records?|delete my (account|data))\b/i,
  },
  infrastructure: {
    words: "infrastructure",
    judge: "someone who can judge the servers and pipelines it runs on",
    path: /(^|\/)(Dockerfile[\w.-]*|docker-compose[\w.-]*\.ya?ml|terraform|helm|k8s|kubernetes|infra|\.github\/workflows|\.gitlab-ci\.yml|Jenkinsfile|azure-pipelines[\w.-]*)(\/|$)|\.tf(vars)?$/i,
    lines: /\b(kubectl|terraform|helm)\s+(apply|destroy|upgrade|delete)\b/i,
    asked: /\b(terraform|kubernetes|load balancer|dns record|(ci|deploy(ment)?) pipeline|infrastructure)\b/i,
  },
  permissions: {
    words: "who may do what",
    judge: "someone who decides who may see and change what",
    path: /(^|\/)(permissions?|rbac|acl|roles?|policies|authz|access[-_]control)[\w.-]*(\/|\.|$)/i,
    lines: /\b(isAdmin|is_admin|hasPermission|has_permission|requireRole|require_role|canAccess)\b|\bgrant\s+\w+\s+(on|to)\b/i,
    asked: /\b(permissions?|admin (role|access|rights)|roles? and|access control|who (can|may) (see|edit|delete|change))\b/i,
  },
};
export const holdWords = (c: HoldClass): string => RULES[c].words;

/** Keep the list of decisions that need a person the same in the command and the documentation. */
const topics = HOLD_CLASSES.map((c) => c === "permissions" ? c : holdWords(c));
export const HOLD_NOTICE = `${topics.slice(0, -1).join(", ").replace(/^./, (c) => c.toUpperCase())} or ${topics.at(-1)} wait for a person you name.`;

export interface Hold { class: HoldClass; why: string }

function fromFile(c: HoldClass, f: ChangedFile): string | null {
  if (isTestFile(f.path) || isDocument(f.path)) return null;
  if (RULES[c].path.test(f.path)) return f.path;
  for (const [verb, text] of [["adds", f.added], ["removes", f.removed]] as const) { // a check that was taken out matters as much as one put in
    const line = text.split("\n").find((l) => RULES[c].lines.test(l));
    if (line !== undefined) return `${f.path} ${verb}: ${redactSecrets(line.trim()).slice(0, 100)}`;
  }
  return null;
}

/** The classes a change belongs to, each with the first thing that shows it: a file, a line added or removed, or the words of the request. */
export function holdsOf(change: Change, asked: string): Hold[] {
  return HOLD_CLASSES.flatMap((c) => {
    const file = change.files.map((f) => fromFile(c, f)).find((w) => w !== null);
    if (file) return [{ class: c, why: file }];
    const words = change.files.length ? RULES[c].asked.exec(asked) : null;
    return words ? [{ class: c, why: `the request says "${words[0]}"` }] : [];
  });
}

const signed = (sign: string, text: string): string => text.slice(0, 1500).replace(/^(?=.)/gm, sign);
/** Classes a model reading the change adds to what the rules found. It can only add: a rule's hold is never taken away by an opinion. */
export const HOLD_REVIEW_UNAVAILABLE = "The optional model hold review did not return a result. The rule-based holds still apply.";

export async function moreHolds(ctx: JudgeCtx, change: Change, asked: string, found: readonly Hold[], env: NodeJS.ProcessEnv = process.env): Promise<Hold[] | null> {
  const left = HOLD_CLASSES.filter((c) => !found.some((h) => h.class === c));
  if (!left.length || !change.files.length) return [];
  const diff = change.files.map((f) => `${f.status} ${f.path}\n${isDocument(f.path) ? "" : `${signed("+", f.added)}\n${signed("-", f.removed)}`}`).join("\n").slice(0, 16_000);
  const answer = await judge(ctx, {
    key: "hold-classes",
    question: `Does this change touch any of these, in what it does rather than in a passing word: ${left.map((c) => `${c} (${holdWords(c)})`).join(", ")}? Answer {"classes":[{"class":"<one of them>","why":"<one plain sentence naming the file>"}]}, with an empty list when none.`,
    evidence: [`What was asked:\n${redactSecrets(asked).slice(0, 4000)}`, `The change:\n${redactSecrets(diff)}`],
    schema: (v) => {
      const list = (v as { classes?: unknown } | null)?.classes;
      if (!Array.isArray(list)) return null;
      return list.flatMap((x: { class?: unknown; why?: unknown }) => (left.includes(x?.class as HoldClass) && typeof x.why === "string" ? [{ class: x.class as HoldClass, why: x.why.replace(/\s+/g, " ").slice(0, 200) }] : []));
    },
  }, env);
  return answer;
}

/** The people who may answer for a class: those named for this repository's team first, else those named for every team. */
export function approversOf(p: ProductionPolicy, c: HoldClass): string[] {
  const forClass = p.approvers.filter((a) => !a.classes || a.classes.includes(c));
  const mine = forClass.filter((a) => a.team !== undefined && a.team === p.team);
  return (mine.length ? mine : forClass.filter((a) => a.team === undefined)).map((a) => a.name);
}

export interface HoldState extends Hold { approvers: string[]; approved_by: string | null; approved_at: string | null }
/** Each hold with who may answer it and whether they did, for this exact commit. An answer by anybody else, for another commit or unsigned is no answer. */
export function holdStates(holds: readonly Hold[], commit: string, p: ProductionPolicy, lines: readonly ReadLine[]): HoldState[] {
  return holds.map((h) => {
    const approvers = approversOf(p, h.class);
    const yes = lines.findLast((l) => l.kind === "approval" && l.trusted && l.commit === commit && l.data["class"] === h.class && l.by !== null && approvers.includes(l.by));
    return { ...h, approvers, approved_by: yes?.by ?? null, approved_at: yes?.at ?? null };
  });
}

/** Why a held change waits, one sentence per open hold. */
export function waitingFor(states: readonly HoldState[], commit: string, p: ProductionPolicy): string[] {
  return states.filter((s) => s.approved_by === null).map((s) => {
    const what = `this change touches ${holdWords(s.class)} (${s.why})`;
    if (s.approvers.length === 0) return `${what} and nobody is named to answer for it${p.team ? ` in team ${p.team}` : ""}: name ${RULES[s.class].judge} under production.approvers in ${POLICY_FILE}`;
    return `${what} and waits for ${s.approvers.join(" or ")}: loki deploy approve ${s.class} --commit ${commit.slice(0, 12)} --by "${s.approvers[0]}"`;
  });
}
