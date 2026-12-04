// team-pipeline — deterministic Plan -> Plan Gate -> Implement -> Review -> Fix
// pipeline for the agentic-coding team (lange, gerald, philipe/breguet, sohne).
//
// Tiered by risk (args.tier: 'lite' | 'standard' (default) | 'high'; args.bio
// forces 'high'). Every hop costs 30-120 s, so ceremony scales with risk:
//   lite:     lange (short plan) → philipe → gerald (code review)
//   standard: lange → philipe → sohne + gerald (parallel)
//   high:     lange → gerald (plan gate, ≤1 revision) → philipe/breguet → sohne + gerald
// breguet implements when args.bio (never reviews). Only CRITICAL/MAJOR findings
// trigger a fix round; MINORs are returned as deferred. Re-review is done only by
// the reviewer(s) who blocked.

export const meta = {
  name: 'team-pipeline',
  description: 'Plan, (HIGH tier) gate the plan, implement, review, and fix a task with the agentic-coding team — ceremony sized by args.tier',
  phases: [
    { title: 'Plan', detail: 'lange drafts the plan (short for lite)' },
    { title: 'Plan Gate', detail: 'high tier only: gerald approves the plan (at most 1 revision round)' },
    { title: 'Implement', detail: 'philipe builds (breguet when args.bio); a separate verify step runs the verify command' },
    { title: 'Review', detail: 'gerald (lite) or sohne + gerald in parallel' },
    { title: 'Fix', detail: 'implementer fixes blocking findings; blocking reviewer re-checks' },
  ],
};

const VERDICT_SCHEMA = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['APPROVE', 'REQUEST_CHANGES'] },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          severity: { type: 'string', enum: ['CRITICAL', 'MAJOR', 'MINOR'] },
          title: { type: 'string' },
          detail: { type: 'string' },
        },
        required: ['severity', 'title', 'detail'],
      },
    },
  },
  required: ['verdict', 'findings'],
};

// --- Validate args ---
// Models sometimes pass args as a JSON-encoded string instead of an object;
// accept and parse that form rather than failing the whole run.
if (typeof args === 'string') {
  try {
    args = JSON.parse(args);
  } catch (e) {
    throw new Error('team-pipeline: args was a string but not valid JSON: ' + e.message);
  }
}
const task = args && args.task;
const files = args && args.files;
if (typeof task !== 'string' || task.trim() === '') {
  throw new Error('team-pipeline: args.task must be a non-empty string');
}
if (!Array.isArray(files) || files.length === 0 || !files.every(f => typeof f === 'string')) {
  throw new Error('team-pipeline: args.files must be a non-empty array of strings');
}
const verify = typeof args.verify === 'string' && args.verify.trim() !== '' ? args.verify : null;
const fileList = files.join(', ');


// --- Model fallback on provider blocks ---
// Opus roles run on github-copilot/claude-opus-5.5. If a provider policy /
// content block makes a call FAIL (agent() returns null), re-run it once on its
// `<role>-fb` twin (same persona on anthropic/claude-opus-4-8). A spawn-level
// `model` option cannot do this: the agent file's model outranks it. Only
// failed calls are checked — a returned verdict is never second-guessed.
const FALLBACK_ROLES = ['lange', 'gerald', 'sohne', 'breguet'];
const BLOCK_RE = /content.?(filter|management|policy)|usage policy|\bpolicy\b.*(violat|block|filter)|violative|refus|forbidden|\b403\b/i;
const usedFallbacks = [];
// base label → label of the child that actually completed. `resume` of a
// label that never completed is fatal, so resumes always target doneLabel[base].
const doneLabel = {};
const errorOf = label => (typeof agentError === 'function' ? agentError(label) : null) || null;
async function agentFb(prompt, opts, base) {
  base = base || opts.label;
  const r = await agent(prompt, opts);
  if (r !== null) { doneLabel[base] = opts.label; return r; }
  if (!FALLBACK_ROLES.includes(opts.agentType)) return r;
  const why = errorOf(opts.label);
  if (!why || !BLOCK_RE.test(why)) return r;
  const fbLabel = opts.label + '-fb';
  log('FALLBACK ' + opts.agentType + ' → ' + opts.agentType + '-fb (' + why.slice(0, 120) + ')');
  const r2 = await agent(prompt, Object.assign({}, opts, { label: fbLabel, agentType: opts.agentType + '-fb' }));
  usedFallbacks.push({ role: opts.agentType, label: opts.label, error: why.slice(0, 300), succeeded: r2 !== null });
  if (r2 !== null) doneLabel[base] = fbLabel;
  return r2;
}
let tier = args.bio ? 'high' : (['lite', 'standard', 'high'].includes(args.tier) ? args.tier : 'standard');
log('Tier: ' + tier);

const boundary =
  'You may ONLY modify files: ' + fileList +
  '. All agents share one working directory with other teams.';

const diffHint =
  'To see the changes: if this is a git repo run `git diff -- ' + fileList +
  '` (also `git status` for untracked files); otherwise read the files directly.';

const deferred = [];
let planSummary = null;
let approvedGateRound = null;
// Every return goes through here so all paths carry the same fields.
function finish(status, extra) {
  log('Pipeline finished: ' + status);
  return Object.assign({
    status, files, tier, planSummary, reviews: {}, rounds: 0, openFindings: [],
    deferredFindings: deferred, fallbacks: usedFallbacks, gateOk: false,
    planGate: tier === 'high' ? 'APPROVED' : 'SKIPPED (' + tier + ')', planGateRound: approvedGateRound,
  }, extra);
}
const pipelineFinding = (title, detail) => ({ reviewer: '(pipeline)', severity: 'MAJOR', title, detail });

function gateFindings(verdict) {
  const open = [];
  if (verdict && Array.isArray(verdict.findings)) {
    for (const f of verdict.findings) open.push({ reviewer: 'gerald (plan gate)', severity: f.severity, title: f.title, detail: f.detail });
  }
  if (open.length === 0) {
    open.push({ reviewer: 'gerald (plan gate)', severity: 'MAJOR', title: 'Plan not approved', detail: 'Gerald did not approve the plan and gave no actionable findings' });
  }
  return open;
}
// Shared blocking-finding predicate — an APPROVE verdict carrying
// CRITICAL/MAJOR findings is treated as open at both gates.
function hasBlockingFindings(verdict) {
  return Boolean(verdict && Array.isArray(verdict.findings) &&
    verdict.findings.some(f => f.severity === 'CRITICAL' || f.severity === 'MAJOR'));
}

// --- Plan (lange ALWAYS runs) ---
phase('Plan');
log('Planning with lange');
const planPrompt =
  boundary + '\n\nPlan (do NOT implement) this task:\n' + task +
  '\n\nFiles in scope: ' + fileList +
  (tier === 'lite'
    ? '\n\nReturn a SHORT plan (≤ 15 lines): steps, acceptance criteria, verify command, and a `Risk triggers:` line.'
    : '\n\nReturn a concise plan: ordered implementation steps, acceptance criteria, and a `Risk triggers:` line.');
planSummary = await agentFb(planPrompt, { label: 'plan', agentType: 'lange' });
if (planSummary === null) {
  log('lange returned null for the initial plan; retrying once with a fresh dispatch');
  planSummary = await agentFb(planPrompt, { label: 'plan-retry', agentType: 'lange' }, 'plan');
}
if (planSummary === null) {
  return finish('BLOCKED', {
    planSummary: '(no plan produced)', planGate: 'NO_PLAN',
    openFindings: [pipelineFinding('No plan produced', 'lange returned null for every planning attempt')],
  });
}

// Any risk trigger in lange's plan forces HIGH (never lowers the tier).
const riskLine = String(planSummary).match(/Risk triggers:[*_`\s]*([^\n]*)/i);
if (!riskLine) {
  log('Plan has no `Risk triggers:` line — keeping tier ' + tier);
} else if (tier !== 'high' && !/^none\b/i.test(riskLine[1].replace(/[*_`]/g, '').trim())) {
  log('Risk triggers in plan (' + riskLine[1].trim().slice(0, 80) + ') — raising tier ' + tier + ' → high');
  tier = 'high';
}

// --- Plan Gate (HIGH only; at most 1 revision round) ---
phase('Plan Gate');
const planGateLens =
  'Review this plan adversarially before any implementation begins: are the steps executable, ' +
  'are the acceptance criteria real, what assumptions or failure modes are unaddressed? Report only issues that would make the implementation wrong, unsafe, or unverifiable.' +
  (args.bio
    ? ' This is biophysics/MD/FEP work — also scrutinize the scientific claims and protocol: force field/water model choice, ensembles, equilibration, sampling, convergence and error reporting, reproducibility.'
    : '');
for (let gateRound = 0; tier === 'high' && gateRound <= 1; gateRound++) {
  log('Plan gate round ' + (gateRound + 1) + ': gerald reviewing the plan');
  const gateVerdict = await agentFb(
    boundary + '\n\nTask:\n' + task +
    '\n\nProposed plan:\n' + planSummary + '\n\n' + planGateLens +
    '\nReturn your verdict via the structured output tool.',
    { label: 'gate-r' + (gateRound + 1), agentType: 'gerald', schema: VERDICT_SCHEMA }
  );
  if (gateVerdict !== null && gateVerdict.verdict === 'APPROVE' && !hasBlockingFindings(gateVerdict)) {
    approvedGateRound = gateRound + 1;
    log('Plan gate APPROVED on round ' + approvedGateRound);
    break;
  }
  const findings = gateFindings(gateVerdict);
  if (gateRound === 1) {
    log('Plan gate REJECTED after the revision round');
    return finish('BLOCKED', { planGate: 'REJECTED', openFindings: findings });
  }
  log('Plan gate round 1: ' + (gateVerdict === null ? 'null verdict' : gateVerdict.verdict) + ' — lange revises');
  const findingsText = findings.map((f, i) => (i + 1) + '. [' + f.severity + '] ' + f.title + ' — ' + f.detail).join('\n');
  const revised = await agent(
    boundary + '\n\nGerald rejected the plan for this task:\n' + task +
    '\n\nYour previous plan:\n' + planSummary +
    '\n\nPlan-gate findings to address:\n' + findingsText +
    '\n\nRevise the plan (do NOT implement). Return the full revised plan.',
    { label: doneLabel.plan, resume: doneLabel.plan }
  );
  if (revised !== null) planSummary = revised;
  else log('lange returned null during plan revision; gerald re-reviews the unrevised plan');
}

// --- Implement (philipe, or breguet when args.bio) ---
// The implementer runs WITHOUT a gate: a gate failure would make agent() return
// null, indistinguishable from a crash, and breaks resume bookkeeping. A
// separate verify step (re-run after every fix) decides gateOk.
phase('Implement');
const implType = args.bio ? 'breguet' : 'philipe';
let verifyN = 0;
async function runVerify() {
  if (!verify) return true;
  verifyN++;
  const v = await agent(
    boundary + '\n\nRun `' + verify + '` and report the result. Change nothing.',
    { label: 'verify-' + verifyN, phase: 'Implement', gate: verify, disallowedTools: ['write', 'edit'] }
  );
  log('Verification ' + verifyN + (v === null ? ' FAILING' : ' passed'));
  return v !== null;
}
// Continue the implementer that completed; start a fresh one if none did.
let implAttempt = 1;
async function implement(prompt) {
  if (doneLabel.impl) return agent(prompt, { label: doneLabel.impl, resume: doneLabel.impl });
  implAttempt++;
  return agentFb(implPrompt + '\n\n' + prompt, { label: 'impl-' + implAttempt, agentType: implType }, 'impl');
}
log('Implementing with ' + implType);
const implPrompt =
  boundary + '\n\nImplement this task:\n' + task +
  '\n\nPlan / acceptance criteria:\n' + planSummary +
  (verify ? '\n\nVerification command (MUST pass): `' + verify + '`' : '') +
  '\n\nReturn a short summary of what you changed and the verification result.';
let implResult = await agentFb(implPrompt, { label: 'impl', agentType: implType });
if (implResult === null) {
  log(implType + ' failed (' + (errorOf('impl') || 'no error text') + ') — one fresh attempt');
  implResult = await implement('A previous attempt failed before finishing; check the files and complete the task.');
}
if (implResult === null) {
  return finish('BLOCKED', { openFindings: [pipelineFinding('Implementation failed', implType + ' returned null twice: ' + (errorOf('impl-' + implAttempt) || errorOf('impl') || 'no error text'))] });
}
let gateOk = await runVerify();
if (!gateOk) {
  await implement('The verification command `' + verify + '` is failing. Find the cause and fix it.');
  gateOk = await runVerify();
}

// --- Review — gerald (lite) or sohne + gerald ---
const LENSES = {
  sohne: 'Review for quality, simplicity, and documentation: over-engineering, readability, docs. Only real problems are CRITICAL/MAJOR; everything else is MINOR.',
  gerald: 'Review adversarially for correctness: bugs, edge cases, plan deviations, security risks. Review the changed files plus direct callers of any changed function; run the verify command once and a few targeted probes; no exhaustive sweep.',
};
const REVIEWERS = tier === 'lite' ? ['gerald'] : ['sohne', 'gerald'];
function reviewThunks(round, names, prevOpen, suffix) {
  const scope = '\n\nRE-REVIEW: confirm whether each of these findings of yours is fixed, and scan the fix diff (only) for regressions — not a fresh full review:\n';
  const make = (agentType, lens) => () =>
    agentFb(
      boundary + '\n\nYou are reviewing round ' + round + ' of this task:\n' + task +
      '\n\nPlan / acceptance criteria:\n' + planSummary + '\n\n' + diffHint +
      (verify ? '\nVerification command: `' + verify + '` (run it once).' : '') +
      '\n\n' + lens +
      (prevOpen ? scope + (prevOpen.filter(f => f.reviewer === agentType).map(f => '- [' + f.severity + '] ' + f.title + ' — ' + f.detail).join('\n') ||
        '- (none of yours) the implementer changed code to make the failing verify command pass — check that fix, e.g. that no test or check was weakened') : '') +
      '\nReturn your verdict via the structured output tool.',
      { label: agentType + '-r' + round + (suffix || ''), phase: round === 1 ? 'Review' : 'Fix', agentType, schema: VERDICT_SCHEMA }
    );
  return names.map(n => make(n, LENSES[n]));
}
// One review round; a reviewer that returns null gets one retry.
async function reviewRound(round, names, prevOpen) {
  const got = {};
  const res = await parallel(reviewThunks(round, names, prevOpen));
  res.forEach((r, i) => { if (r !== null) got[names[i]] = r; });
  const missing = names.filter(n => !(n in got));
  if (missing.length) {
    log('Reviewer(s) ' + missing.join(', ') + ' returned null — retrying once');
    const again = await parallel(reviewThunks(round, missing, prevOpen, '-retry'));
    again.forEach((r, i) => { if (r !== null) got[missing[i]] = r; });
  }
  return got;
}
// Only CRITICAL/MAJOR findings are open (they cost a fix round); MINORs are deferred.
function openFindings(reviews) {
  const open = [];
  for (const name of Object.keys(reviews)) {
    const r = reviews[name];
    if (!r || !Array.isArray(r.findings)) continue;
    for (const f of r.findings) {
      const item = { reviewer: name, severity: f.severity, title: f.title, detail: f.detail };
      if (f.severity === 'CRITICAL' || f.severity === 'MAJOR') open.push(item);
      else if (!deferred.some(d => d.reviewer === name && d.title === f.title)) deferred.push(item);
    }
  }
  return open;
}

phase('Review');
log('Reviewing with ' + REVIEWERS.join(' + '));
let reviews = await reviewRound(1, REVIEWERS);
let open = openFindings(reviews);
let rounds = 0;
const unreviewed = REVIEWERS.filter(n => !(n in reviews));
if (unreviewed.length) {
  // A fix round cannot repair a missing review: stop and report it.
  open.push(pipelineFinding('Review unavailable', 'No verdict from: ' + unreviewed.join(', ')));
  log('No verdict from ' + unreviewed.join(', ') + ' — cannot confirm quality');
}

// --- Fix loop: at most 2 rounds (blocking findings or failing verify) ---
while (!unreviewed.length && (open.length > 0 || !gateOk) && rounds < 2) {
  rounds++;
  phase('Fix');
  log('Fix round ' + rounds + ': ' + open.length + ' open finding(s)' + (gateOk ? '' : ' + failing verify'));
  const items = open.map(f => '[' + f.severity + '] (' + f.reviewer + ') ' + f.title + ' — ' + f.detail);
  if (!gateOk) items.push('[MAJOR] (verify) `' + verify + '` is failing');
  const fixResult = await implement(
    'Reviewers request changes on this task:\n' + task + '\n\nFix each finding:\n' +
    items.map((s, i) => (i + 1) + '. ' + s).join('\n') +
    (verify ? '\n\nVerification command (MUST pass): `' + verify + '`' : '') +
    '\n\nReturn a short summary of the fixes.');
  if (fixResult === null) log(implType + ' returned null during fix round ' + rounds);
  gateOk = await runVerify();
  const prevOpen = open;
  // A verify-only round still changed code: gerald must see that fix.
  let blocking = REVIEWERS.filter(n => prevOpen.some(f => f.reviewer === n));
  if (!blocking.length) blocking = ['gerald'];
  log('Re-reviewing after fix round ' + rounds + ' (only: ' + blocking.join(', ') + ')');
  const fresh = await reviewRound(rounds + 1, blocking, prevOpen);
  Object.assign(reviews, fresh);
  // A reviewer with no verdict this round cannot clear its earlier findings.
  const carried = prevOpen.filter(f => !(f.reviewer in fresh));
  if (carried.length) log('Carried forward ' + carried.length + ' finding(s) from reviewer(s) with no verdict');
  open = openFindings(fresh).concat(carried);
}

return finish(open.length > 0 || !gateOk ? 'BLOCKED' : 'DONE', { reviews, rounds, openFindings: open, gateOk });
