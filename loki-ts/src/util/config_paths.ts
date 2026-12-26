// The one path predicate for "test, build, lint and type config, and lockfiles": what a run must not edit unless its task asks.
// Used by the config write fence (runner/host_guard.ts hook, util/config_fence.ts restore) and by verify (isCheckConfig). The lockfile and manifest lists are the commit filter's own (e10ext/commit_filter.ts), imported, not copied.
import { basename } from "node:path";
import { LOCKFILE, MANIFEST, taskWantsLockChange } from "../e10ext/commit_filter.ts";
import { escapeRegex } from "./regex_escape.ts";

/** Test, build, lint and type-check config: an edit here is almost always a workaround so the run's own checks can start, not part of the change. */
export const TEST_BUILD_CONFIG = /(^|\/)(?:(?:vitest|vite|jest|webpack|rollup|babel|playwright|eslint)(?:\.[\w-]+)?\.config\.[cm]?[jt]s|jest\.config\.json|tsconfig[^/]*\.json|\.eslintrc[^/]*|\.babelrc|karma\.conf\.[cm]?[jt]s|pytest\.ini|tox\.ini|setup\.cfg|\.coveragerc|jsconfig\.json|\.eslintignore|biome\.jsonc?|\.?ruff\.toml|\.?mypy\.ini|\.flake8|\.golangci\.(?:ya?ml|toml|json)|\.?clippy\.toml)$/;
/** A changed file that can raise a lint or type error in files the change never touched (verify then excuses no such red): the list above, plus the manifests
 *  (package.json, pyproject.toml and Cargo.toml hold tool settings). The fence leaves manifests open: ordinary work edits them. */
export const isCheckConfig = (rel: string): boolean => TEST_BUILD_CONFIG.test(rel) || MANIFEST.test(rel);
// A config-named file under a test fixture directory is test data (a fixture project), never the run's own config.
const FIXTURE_DIR = /(^|\/)(__fixtures__|fixtures?|testdata)\//;

/** Repo-relative path of a fenced file (config or lockfile), anywhere but node_modules, .loki and test fixture directories. */
export const isFencedPath = (rel: string): boolean => !/(^|\/)(node_modules|\.loki)\//.test(rel) && !FIXTURE_DIR.test(rel) && (TEST_BUILD_CONFIG.test(rel) || LOCKFILE.test(rel));

// A task that asks to change a setting needs the matching config edit even when it never names the file ("enable strict null checks" needs tsconfig.json).
// An action verb plus a setting phrase, in one sentence: a bare word ("pytest", "eslint", "coverage", "strict") never unlocks a file.
const VERB = "(?:enable|disable|turn(?: \\w+)? (?:on|off)|set(?: up)?|raise|lower|increase|decrease|configure|add|require|enforce|tighten|relax|change|tweak|switch on|switch off)";
// A code-object noun right after the phrase ("a reporter class", "a build config parser", "a settings page") means the task writes code, not config. Not "type", "types" or "tests": "noImplicitAny types" is config.
const CODE_NOUN = "(?:class(?:es)?|parser|parsers|module|modules|function|functions|helper|helpers|component|components|service|services|reader|readers|writer|writers|generator|handler|handlers|interface|script|scripts|loader class|wrapper|util|utility|utilities|page|pages|panel|panels|endpoint|endpoints|variables?|upload\\w*|dashboard|routes?|views?|screen|form|ui)";
const asks = (phrase: string): RegExp => new RegExp(`\\b${VERB}\\b[^.\\n]{0,50}?\\b(?:${phrase})(?![\\w-])(?!\\s+${CODE_NOUN}\\b)`, "i");
// A linter or type checker's settings open for a task that names that tool's settings; a lint rule that names no tool opens any linter's file.
const LINT_RULE = "lint(?:ing)? rules?|rule banning|rule forbidding|rule enforcing";
const settingsOf = (tool: string): string => `${tool} (?:rules?|config\\w*|settings?|options?|ignores?|ignore list|strictness|strict mode)`;
const linter = (path: RegExp, tool: string, keys: string): [RegExp, RegExp] => [path, asks(`${settingsOf(tool)}|${keys}`)];
const CONCEPTS: [RegExp, RegExp][] = [
  linter(/ruff\.toml$/, "ruff", `${LINT_RULE}|line-length`),
  linter(/\.flake8$/, "flake8", `${LINT_RULE}|max-line-length`),
  linter(/biome\.jsonc?$/, "biome", LINT_RULE),
  linter(/\.golangci\.\w+$/, "golangci(?:-lint)?", LINT_RULE),
  linter(/clippy\.toml$/, "clippy", LINT_RULE),
  linter(/mypy\.ini$/, "mypy", "strict type[- ]check(?:ing|s)?|strict optional|type[- ]check(?:ing)? (?:rules?|settings?|options?|strictness)|disallow_\\w+"),
  [/[tj]sconfig/, asks("strict(?: mode|NullChecks|FunctionTypes|PropertyInitialization)|strict null checks?|strict type[- ]check(?:ing|s)?|strict function types?|strict property initiali[sz]ation|strict bind[- ]call[- ]apply|strictness flag|noImplicit\\w+|noUnused\\w+|path aliases|path alias|compilerOptions|compiler options?|moduleResolution")],
  [/(?:vitest|vite|jest|karma|playwright)[\w.-]*(?:config|conf)/, asks("coverage thresholds?|coverage (?:config|settings?)|setup files?|setupFiles|test environment|(?:test|coverage|vitest|jest|junit) reporters?|reporters? (?:config\\w*|options?|settings?)")],
  [/eslint|\.eslintrc/, asks(`${LINT_RULE}|${settingsOf("eslint")}`)],
  [/(?:webpack|rollup|vite|babel)[\w.-]*(?:config)?|\.babelrc/, asks("(?:babel|webpack|rollup|vite) (?:presets?|plugins?|loaders?|config\\w*)|build (?:config\\w*|settings?|options?)")],
  [/pytest\.ini|tox\.ini|setup\.cfg|\.coveragerc/, asks("coverage thresholds?|coverage fail[-_ ]under|fail[-_ ]under|pytest markers?|pytest (?:config\\w*|settings?|options?)|tox (?:env\\w*|config\\w*)")],
];
// A task that adds a tool or moves to it needs its settings file created; one that removes or replaces it needs that file gone. For every tool that has one. The tool must be the object of an instruction:
// not a negated or conditional clause, not a feature about tools ("a codemod to replace eslint"), not an edit of the docs, not a comment or helper named after the tool.
const TOOLS = "eslint|biome|ruff|flake8|mypy|golangci(?:-lint)?|clippy|vitest|vite|jest|karma|playwright|webpack|rollup|babel|pytest|tox";
const TOOL_OF = new RegExp(`^\\.?(${TOOLS})(?=rc|ignore|\\.|$)`, "i");
// Text that asks for nothing: a code block, and an "out of scope" line with the list under it.
const NOT_THE_TASK = /```[\s\S]*?```|^[^\n]*\b(?:out of scope|not in scope|non-goals?|future work|follow-?ups?)\b[^\n]*(?:\n+[ \t]*(?:[-*+]|\d+[.)])[^\n]*)*/gim;
const asksTool = (tool: string): RegExp => {
  const doc = "(?:readme|docs?|documentation|changelog|comments?|examples?|page|text|copy|title|messages?|tutorial|guide)", q = "[`'\"*]*";
  const start = "(?:^\\s*|[.;:!?,\\]\\n][ \\t]*)(?:(?:[-*+#>]+|\\d+[.)]|\\[[ x]\\])[ \\t]*)*|\\b(?:and|then|also|please|let's|(?:we|i|you|team|project|repo|pr|change|task|issue|goal|plan)(?:'(?:d|ll|re|ve))?(?: (?:would|should|must|will|want|wants|need|needs|like|have|has|decided|agreed|going|plans?|is|are|to|now|just|also|finally)){0,5})\\s+";
  const never = "(?<!(?:\\b(?:not|never|cannot|without|avoid|if|when|whenever|while|after|before|once|until|unless|whether|how|why|can|could|may|might|users?|that|which|(?:commands?|scripts?|codemods?|helpers?|functions?|options?|flags?|buttons?|tools?|support|ways?|ability|endpoints?) (?:to|for))|n't)\\b[^.,;:\\n]{0,80})";
  const name = `(?:(?:the|our|all|existing|old|legacy|current) ){0,3}(?:[\\w.-]+(?:, and |, | and )){0,4}${q}${tool}${q}(?: (?:setup|config(?:uration)?|settings|linter|linting|bundler|test runner|dependency))?(?:(?:, and |, | and )${q}[\\w.-]+${q}){0,4}`;
  const stop = "\\s*(?:[;:!?)\\n]|\\.(?!\\w)|$)", end = `(?=${stop}|,? (?:and|then) (?:use|add|adopt|install|move|switch|migrate|replace|introduce|set)\\b| in favou?r of\\b| (?:entirely|completely|since|because)\\b| from (?:(?:the|our|this|whole|entire|root|frontend|backend|web) ){0,3}(?:project|repo(?:sitory)?|code ?base|monorepo|workspace|packages?|app|build|toolchain|tooling|stack|(?:dev ?)?dependencies)(?:${stop}|,| (?:and|in favou?r|since|because)\\b))`;
  const work = "(?: (?:the|our|all|unit|e2e|whole|entire|frontend|backend)){0,3}(?: (?:lint\\w*|format\\w*|type[- ]check\\w*|tests?(?: suite| runner)?|testing|bundl\\w*|builds?|code ?base|project|repo|app|packages?|tooling))?";
  const place = "(?:(?:(?:the|our|this|whole|entire|all|root|frontend|backend|web) ){0,3}(?:project|repo(?:sitory)?|code ?base|monorepo|workspaces?|packages?|app|build|toolchain|tooling|stack|ci|pipeline|(?:dev ?)?dependencies)|[\\w@.-]+/[\\w./-]*\\w)";
  const did = `(?=${stop}|,? (?:and|then|so|but) (?:use|add|adopt|install|move|switch|migrate|replace|introduce|set|fix|run|make|resolve|clean|wire|update|lint|configure|remove|drop|delete|enable|enforce|get|create|write)\\b| (?:to|in|for|on|across) ${place}(?:${stop}|,| (?:and|with|so|as|for|in|using|instead)\\b)| (?:for|as) (?:(?:the|our|a|an|all|unit|e2e) ){0,2}(?:lint\\w*|format\\w*|type[- ]check\\w*|test(?:s|ing| runner)?|bundl\\w*|builds?)(?:${stop}|,| (?:and|in|on|with|for|across)\\b)| (?:with|using|instead of|in place of)\\b)`;
  const it = `${name}(?: v?\\d[\\w.]*)?(?: (?:linting|formatting|type[- ]checking|support))?`, other = `(?:(?:the|our|old|existing|current|legacy) ){0,3}(?:${TOOLS}|\\w*lint\\w*|test runner|bundler|formatter|type[- ]checker)(?: (?:setup|config|tests?))?|[\\w.-]+(?:(?:, and |, | and )[\\w.-]+){0,4}`;
  const brings = `(?:add|install|set ?up|introduce|adopt|integrate) ${it}${did}|use ${name} (?:instead of|for (?:lint|format|type)|as (?:the|our|a) )|(?:replace|swap)(?: out)? (?:${other}) (?:with|by|for) ${it}${did}|(?:migrate|switch|move|convert)${work}(?: over)?(?: (?:away )?(?:from|off) (?:${other}))? to ${it}${did}|(?:migrate|switch|convert) (?:${other}) to ${it}${did}`;
  return new RegExp(`(?:${start})${never}(?:${brings}|(?:replace|swap)(?: out)? ${name} (?:with|by|for|in favou?r of) (?!(?:[\\w@./-]+ ){1,3}(?:in|on) (?:the |our )?(?:[\\w-]+ )?${doc}\\b)|(?:remove|drop|uninstall|delete|retire|get rid of|stop using) ${name}${end}|(?:migrate|switch|move)${work}(?: away)? (?:from|off(?: of)?) ${name}(?: to\\b|${end})|(?:migrate|convert|switch) ${name} to (?:${TOOLS})\\b)`, "i");
};
const namesTool = (task: string, bn: string): boolean => { const tool = TOOL_OF.exec(bn)?.[1]; return !!tool && asksTool(tool === "golangci" ? "golangci(?:-lint)?" : tool).test(task.replace(NOT_THE_TASK, "")); };
// A named dependency to add, install, upgrade, bump or pin needs its lockfile even when the task gives no version. "Add the user module" is not a dependency.
const DEP_TASK = /\b(?:add|install)\s+(?:the\s+)?[@\w./-]+\s+(?:crate|npm package|python package|package|library|as an? (?:dev |peer )?dependency|to (?:the )?(?:dev )?dependenc)|\b(?:add|install)\b[^.\n]{0,40}\bas an? (?:dev |peer )?dependency\b|\b(?:add|install|upgrade|bump|pin)\s+(?:the\s+)?(?:dependency|package|crate|library)\s+[@\w./-]+|\b(?:upgrade|bump|pin)\s+(?:the\s+)?[@\w./-]+\s+(?:to\b|from\b|at\b|dependency\b|package\b|crate\b|library\b|version\b|v?\d)|\b(?:upgrade|bump|pin)\s+[@\w./-]+\s*(?:[.,;]|$)/i;
// A config-named file that does not exist yet under a test directory is test scaffolding the run creates: never denied and never deleted.
export const TEST_DIR = /(^|\/)(tests?|__tests__|spec)\//;

/** The task names the file (path, basename, or the basename without its extension, so "tsconfig strict" names tsconfig.json) or is a dependency change for a lockfile. */
export function taskNamesFenced(task: string, rel: string): boolean {
  if (!task) return false;
  const t = task.toLowerCase(), bn = basename(rel).toLowerCase(), stem = bn.replace(/\.[^.]*$/, "").replace(/^\./, "");
  if (LOCKFILE.test(rel)) return taskWantsLockChange(task, rel) || DEP_TASK.test(task);
  if (CONCEPTS.some(([c, w]) => c.test(rel) && w.test(task)) || namesTool(task, bn)) return true;
  return t.includes(rel.toLowerCase()) || t.includes(bn) || (stem.length >= 5 && /conf/i.test(stem) && new RegExp(`(^|[^\\w])${escapeRegex(stem)}([^\\w]|$)`).test(t));
}
