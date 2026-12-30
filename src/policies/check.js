#!/usr/bin/env node
'use strict';

// Policy gate entry point, called by the engine10 PR gate (loki-ts
// util/run_outputs.ts policyGate), `loki deploy --execute`, `loki merge` and
// `loki policy`.
//
//   node check.js <enforcement_point> [context_json | -]   (- reads the context JSON from stdin)
//     stdout: {allowed, decision, reason, requiresApproval, violations} and, when
//     a policy file is loaded, a `record` key (the decision record: id, action,
//     scope?, rule, decision, reason, inputs, policy_revision, named, approval?). Exit 0 allow,
//     2 require approval, 1 deny. No policy file: the output has no record key.
//     LOKI_POLICY_RECORD=1 also appends a policy.decided event to
//     .loki/policy/events.jsonl (a change stream, run change-policy; change_id from
//     LOKI_CHANGE_ID, else the run whose receipt head_sha is the subject commit,
//     else policy:<action>:<subject>) when the policy names the action.
//
//   node check.js --approve <decision-id> [--by <name>] [--note <text>]
//     records an approval for one require_approval decision (who defaults to
//     LOKI_ACTOR). stdout: the approval as JSON. Exit 0 recorded (or already
//     recorded), 1 refused, 2 usage.
//
//   node check.js --approve deploy:<target> [--by <name>]   (for example deploy:vercel-preview)
//     records a person's yes for one deploy target in .loki/policies.json (deploy_targets). Same exit codes.
//   node check.js --target-yes <target>
//     stdout: {"by","at"} of the recorded yes, or null. Exit 0 recorded, 1 not.

var PolicyEngine = require('./engine').PolicyEngine;

var projectDir = process.env.LOKI_PROJECT_DIR || process.cwd();

if (process.argv[2] === '--approve') {
    var args = process.argv.slice(3), id = args[0], by = process.env.LOKI_ACTOR || '', note = '';
    for (var i = 1; i < args.length; i++) {
        if (args[i] === '--by' && i + 1 < args.length) { by = args[++i]; }
        else if (args[i] === '--note' && i + 1 < args.length) { note = args[++i]; }
        else { process.stderr.write('Usage: node check.js --approve <decision-id> [--by <name>] [--note <text>]\n'); process.exit(2); }
    }
    if (!id) { process.stderr.write('Usage: node check.js --approve <decision-id> [--by <name>] [--note <text>]\n'); process.exit(2); }
    var ae;
    try { ae = new PolicyEngine(projectDir); } catch (e) { process.stderr.write('Policy engine failed to initialize: ' + e.message + '\n'); process.exit(1); }
    if (ae.hasLoadErrors()) { process.stderr.write('Policy file present but could not be loaded: ' + ae.getValidationErrors().join('; ') + '\n'); process.exit(1); }
    var res = id.indexOf('deploy:') === 0 ? ae.approveTarget(id.slice('deploy:'.length), by) : ae.approve(id, by, note);
    if (!res.ok) { process.stderr.write(res.error + '\n'); process.exit(1); }
    process.stdout.write(JSON.stringify(Object.assign({ existing: res.existing }, res.approval)) + '\n');
    process.exit(0);
}

if (process.argv[2] === '--target-yes') {
    var yes = null;
    try { yes = new PolicyEngine(projectDir).targetYes(process.argv[3]); } catch (e) { process.stderr.write('Policy engine failed to initialize: ' + e.message + '\n'); }
    process.stdout.write(JSON.stringify(yes) + '\n');
    process.exit(yes ? 0 : 1);
}

if (process.argv[2] === '--record-unevaluable') {
    // node check.js --record-unevaluable <action> <subject> <reason>: a gate refused because the policy could not be evaluated
    try { new PolicyEngine(projectDir).recordUnevaluable(process.argv[3], process.argv[4], process.argv[5]); process.exit(0); } catch (e) { process.stderr.write('refusal not recorded: ' + e.message + '\n'); process.exit(1); }
}

if (process.argv[2] === '--budget-plan') {
    // node check.js --budget-plan [context_json]: the budgets that may apply to a run here, with their period windows (B3; the caller reads
    // the usage for each, then asks pre_deployment {"action":"spend","usage":{...}}). stdout {declares, run_repo, budgets}; exit 0. A file
    // that declares budgets but cannot be read whole (or one that does not parse): stdout {declares: true, error}, exit 1; the start is denied.
    var pctx = {};
    try { pctx = process.argv[3] ? JSON.parse(process.argv[3]) : {}; } catch (e) { process.stdout.write(JSON.stringify({ declares: true, error: 'Invalid context JSON: ' + e.message })); process.exit(1); }
    var pe;
    try { pe = new PolicyEngine(projectDir); } catch (e) { process.stdout.write(JSON.stringify({ declares: true, error: 'Policy engine failed to initialize: ' + e.message })); process.exit(1); }
    if (pe.hasLoadErrors()) { process.stdout.write(JSON.stringify({ declares: true, error: 'Policy file present but could not be loaded (fail-closed): ' + pe.getValidationErrors().join('; ') })); process.exit(1); }
    if (!pe.declaresBudgets()) { process.stdout.write(JSON.stringify({ declares: false, run_repo: null, budgets: [] })); process.exit(0); }
    if (pe._structuralErrors.length) { process.stdout.write(JSON.stringify({ declares: true, error: 'policy file is invalid (fail-closed): ' + pe._structuralErrors.join('; ') })); process.exit(1); }
    var plan = pe.budgetPlan(pctx);
    process.stdout.write(JSON.stringify({ declares: pe.declaresBudgets(), run_repo: plan.length ? pe.budgetRunRepo() : null, budgets: plan }));
    process.exit(0);
}

var enforcementPoint = process.argv[2];
if (!enforcementPoint) {
    process.stderr.write('Usage: node check.js <enforcement_point> [context_json]\n');
    process.exit(1);
}

var context = {};
if (process.argv[3]) {
    try {
        // "-" reads the context JSON from stdin, at most 64 KiB (lane D2: no payload value on a command line); too big is a malformed context.
        context = JSON.parse(process.argv[3] === '-' ? (function () { var b = require('fs').readFileSync(0); if (b.length > 65536) throw new Error('context on stdin is over 65536 bytes'); return b.toString('utf8'); })() : process.argv[3]);
    } catch (e) {
        process.stderr.write('Invalid context JSON: ' + e.message + '\n');
        process.exit(1);
    }
}

var engine;
try {
    engine = new PolicyEngine(projectDir);
} catch (e) {
    // A security control that cannot instantiate must FAIL CLOSED (deny),
    // never allow by default. An unexpected error here means we cannot make
    // a sound policy decision, so we deny rather than silently disable
    // enforcement.
    process.stdout.write(JSON.stringify({
        allowed: false,
        decision: 'DENY',
        reason: 'Policy engine failed to initialize: ' + e.message,
        requiresApproval: false,
        violations: [],
    }));
    process.stderr.write('Policy engine failed to initialize: ' + e.message + '\n');
    process.exit(1);
}

// Fail-closed on a present-but-unparseable policy file. If a policy file
// exists on disk but could not be loaded (corrupt JSON / bad YAML), the engine
// records the error and leaves _policies null. Falling through to evaluate()
// would return the misleading "No policies configured" ALLOW, silently
// disabling all policy enforcement. A security control that disables itself on
// malformed config is fail-open; deny instead.
if (engine.hasLoadErrors()) {
    var loadErrors = engine.getValidationErrors();
    process.stdout.write(JSON.stringify({
        allowed: false,
        decision: 'DENY',
        reason: 'Policy file present but could not be loaded (fail-closed): ' + loadErrors.join('; '),
        requiresApproval: false,
        violations: [],
    }));
    process.stderr.write('Policy file present but could not be loaded; denying (fail-closed): ' + loadErrors.join('; ') + '\n');
    process.exit(1);
}

var decided = engine.decide(enforcementPoint, context);
var result = decided.result;
var observeUse = process.argv[4] === '--observe-deploy-use' && context && context.action === 'deploy' && enforcementPoint === 'pre_deployment';
if (decided.record && decided.record.approval_note) {
    process.stderr.write('policy: decision ' + decided.record.id.slice(0, 12) + ' accepts a local approval; ' + decided.record.approval_note + '\n');
}
if (!observeUse && decided.record && decided.record.approval_ignored) {
    decided.record.approval_ignored.forEach(function (w) { process.stderr.write('policy: decision ' + decided.record.id.slice(0, 12) + ': ' + w + '\n'); });
}
if (decided.record) {
    if (process.env.LOKI_POLICY_RECORD === '1' && decided.record.named) {
        // Mark the approval used before the decision is recorded or acted on: if the machine's use store cannot be
        // written, the approval must not lift the gate (fail closed), and the recorded decision says deny.
        try {
            engine.consumeApproval(decided.record, observeUse ? function (use) {
                result = Object.assign({}, result, { deployment_use: use });
            } : undefined);
        } catch (e) {
            result = { allowed: false, decision: 'DENY', reason: 'the approval for decision ' + decided.record.id.slice(0, 12) + ' could not be marked used (' + e.message + '), so it does not lift the gate (fail-closed)', requiresApproval: false, violations: [] };
            decided.record.decision = 'deny';
            decided.record.reason = result.reason;
            process.stderr.write('policy: ' + result.reason + '\n');
        }
        try { engine.recordDecision(decided.record); } catch (e) { process.stderr.write('policy decision not recorded: ' + e.message + '\n'); }
    }
    result = Object.assign({}, result, { record: decided.record });
}
// A busy project can have a long list of older approvals. Keep the full
// decision in its event log. The move needs only the exact consumed use.
if (observeUse && result.allowed) {
    var row = decided.record;
    result = { allowed: true, record: row && { id: row.id, action: row.action, decision: row.decision, approval: !!row.approval },
        deployment_use: result.deployment_use };
}
process.stdout.write(JSON.stringify(result));
process.exitCode = result.allowed ? 0 : result.requiresApproval ? 2 : 1;
