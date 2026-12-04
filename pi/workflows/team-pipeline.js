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
    { title: 'Implement', detail: 'philipe builds (breguet when args.bio), gated by the verify command' },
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
// security check blocks one, re-run the same call once on its `<role>-fb` twin
// (same persona on anthropic/claude-opus-4-8). A spawn-level `model` option
// cannot do this: the agent file's model outranks it.
const FALLBACK_ROLES = ['lange', 'gerald', 'sohne', 'breguet'];
const BLOCK_RE = /content.?(filter|management)|\bpolicy\b|safety|security check|forbidden|\b403\b/i;
const usedFallbacks = [];
async function agentFb(prompt, opts) {
  const r = await agent(prompt, opts);
  if (r !== null || !FALLBACK_ROLES.includes(opts.agentType)) return r;
  const why = typeof agentError === 'function' ? agentError(opts.label) : null;
  if (!why || !BLOCK_RE.test(why)) return r;
  log('FALLBACK ' + opts.agentType + ' → ' + opts.agentType + '-fb (' + why.slice(0, 120) + ')');
  usedFallbacks.push({ role: opts.agentType, label: opts.label, error: why.slice(0, 300) });
  return agent(prompt, Object.assign({}, opts, { label: opts.label + '-fb', agentType: opts.agentType + '-fb' }));
}
// Resume must target whichever child actually produced the result.
const labelFor = base => usedFallbacks.some(f => f.label === base) ? base + '-fb' : base;
const tier = args.bio ? 'high' : (['lite', 'standard', 'high'].includes(args.tier) ? args.tier : 'standard');
log('Tier: ' + tier);

const boundary =
  'You may ONLY modify files: ' + fileList +
  '. All agents share one working directory with other teams.';

const diffHint =
  'To see the changes: if this is a git repo run `git diff -- ' + fileList +
  '` (also `git status` for untracked files); otherwise read the files directly.';

function planGateBlocked(findings, planSummary) {
  log('Plan gate REJECTED — plan still not approved after the bounded revision rounds; returning BLOCKED');
  return {
    status: 'BLOCKED',
    files,
    planSummary,
    reviews: {},
    rounds: 0,
    openFindings: findings,
    gateOk: false,
    planGate: 'REJECTED',
    planGateRound: null,
  };
}

function noPlanBlocked() {
  log('lange never produced a plan (initial attempt and one retry both returned null) — plan gate never ran; returning BLOCKED');
  return {
    status: 'BLOCKED',
    files,
    planSummary: '(no plan produced)',
    reviews: {},
    rounds: 0,
    openFindings: [{ reviewer: '(pipeline)', severity: 'MAJOR', title: 'No plan produced', detail: 'lange returned null for every planning attempt' }],
    gateOk: false,
    planGate: 'NO_PLAN',
    planGateRound: null,
  };
}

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

// --- Plan (lange ALWAYS runs — no skipping) ---
phase('Plan');
log('Planning with lange');
const planPrompt =
  boundary + '\n\nPlan (do NOT implement) this task:\n' + task +
  '\n\nFiles in scope: ' + fileList +
  (tier === 'lite'
    ? '\n\nReturn a SHORT plan (≤ 15 lines): steps, acceptance criteria, verify command.'
    : '\n\nReturn a concise plan: ordered implementation steps and acceptance criteria.');
let planSummary = await agentFb(planPrompt, { label: 'plan', agentType: 'lange' });
if (planSummary === null) {
  log('lange returned null for the initial plan; retrying once with a fresh dispatch');
  planSummary = await agentFb(planPrompt, { label: 'plan', agentType: 'lange' });
}

// --- Plan Gate (gerald reviews the plan; at most 2 revision rounds) ---
phase('Plan Gate');
const planGateLens =
  'Review this plan adversarially before any implementation begins: are the steps executable, ' +
  'are the acceptance criteria real, what assumptions or failure modes are unaddressed? Report only issues that would make the implementation wrong, unsafe, or unverifiable.' +
  (args.bio
    ? ' This is biophysics/MD/FEP work — also scrutinize the scientific claims and protocol: force field/water model choice, ensembles, equilibration, sampling, convergence and error reporting, reproducibility.'
    : '');
// Shared blocking-finding predicate — used by BOTH the plan gate and the
// code-review openFindings(), so an APPROVE verdict carrying CRITICAL/MAJOR
// findings is treated as open at both gates.
function hasBlockingFindings(verdict) {
  return Boolean(verdict && Array.isArray(verdict.findings) &&
    verdict.findings.some(f => f.severity === 'CRITICAL' || f.severity === 'MAJOR'));
}

let gateVerdict = null;
let approvedGateRound = null;
if (planSummary === null) {
  return noPlanBlocked();
}
for (let gateRound = 0; tier === 'high' && gateRound <= 1; gateRound++) {
  log('Plan gate round ' + (gateRound + 1) + ': gerald reviewing the plan');
  gateVerdict = await agentFb(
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
  if (gateRound === 1) {
    return planGateBlocked(gateFindings(gateVerdict), planSummary);
  }
  const findings = gateFindings(gateVerdict);
  log(gateVerdict === null
    ? 'Plan gate round ' + (gateRound + 1) + ' returned null verdict — sending plan back to lange'
    : 'Plan gate round ' + (gateRound + 1) + ': ' + gateVerdict.verdict +
      (gateVerdict.verdict === 'APPROVE' ? ' but carries CRITICAL/MAJOR findings' : '') + ' — lange revises');
  const findingsText = findings.map((f, i) => (i + 1) + '. [' + f.severity + '] ' + f.title + ' — ' + f.detail).join('\n');
  const revised = await agent(
    boundary + '\n\nGerald rejected the plan for this task:\n' + task +
    '\n\nYour previous plan:\n' + planSummary +
    '\n\nPlan-gate findings to address:\n' + findingsText +
    '\n\nRevise the plan (do NOT implement). Return the full revised plan.',
    { label: labelFor('plan'), resume: labelFor('plan') }
  );
  if (revised !== null) planSummary = revised;
  else log('lange returned null during plan revision; gerald re-reviews the unrevised plan');
}

// --- Implement (philipe, or breguet when args.bio) ---
phase('Implement');
const implType = args.bio ? 'breguet' : 'philipe';
log('Implementing with ' + implType);
const implPrompt =
  boundary + '\n\nImplement this task:\n' + task +
  '\n\nPlan / acceptance criteria:\n' + planSummary +
  (verify ? '\n\nVerification command (MUST pass): `' + verify + '`' : '') +
  '\n\nReturn a short summary of what you changed and the verification result.';
const implOpts = { label: 'impl', agentType: implType };
if (verify) implOpts.gate = verify;
let implResult = await agentFb(implPrompt, implOpts);
let gateOk = true; // non-null impl with a gate means the gate passed
if (implResult === null) {
  if (verify) {
    const why = typeof agentError === 'function' ? agentError('impl') : null;
    log('Implementation failed' + (why ? ' (' + why + ')' : ' — gate `' + verify + '` failed') + ' — resuming ' + implType + ' to fix it');
    implResult = await agent(
      boundary + '\n\nThe verification command `' + verify +
      '` is still failing. Find the cause and fix it.',
      { label: labelFor('impl'), resume: labelFor('impl') }
    );
    const verified = await agent(
      boundary + '\n\nRun `' + verify + '` and report the result. Change nothing.',
      { label: 'verify', phase: 'Implement', gate: verify }
    );
    gateOk = verified !== null;
    log(verified === null ? 'Verification still failing after retry' : 'Verification passed');
  } else {
    log(implType + ' returned null during implementation');
  }
}

// --- Review (reused by the fix loop) — sohne + gerald ONLY ---
const LENSES = {
  sohne: 'Review for quality, simplicity, and documentation: over-engineering, readability, docs. Only real problems are CRITICAL/MAJOR; everything else is MINOR.',
  gerald: 'Review adversarially for correctness: bugs, edge cases, plan deviations, security risks. Run the verify command once and a few targeted probes; no exhaustive sweep.',
};
const REVIEWERS = tier === 'lite' ? ['gerald'] : ['sohne', 'gerald'];
function reviewThunks(round, names, prevOpen) {
  const scope = prevOpen
    ? '\n\nRE-REVIEW: check ONLY whether these findings of yours are fixed (do not do a fresh full review):\n'
    : '';
  const make = (agentType, lens) => () =>
    agentFb(
      boundary + '\n\nYou are reviewing round ' + round + ' of this task:\n' + task +
      '\n\nPlan / acceptance criteria:\n' + planSummary + '\n\n' + diffHint +
      (verify ? '\nVerification command: `' + verify + '` (run it if useful).' : '') +
      '\n\n' + lens +
      (prevOpen ? scope + prevOpen.filter(f => f.reviewer === agentType).map(f => '- [' + f.severity + '] ' + f.title + ' — ' + f.detail).join('\n') : '') +
      '\nReturn your verdict via the structured output tool.',
      { label: agentType + '-r' + round, phase: round === 1 ? 'Review' : 'Fix', agentType, schema: VERDICT_SCHEMA }
    );
  return names.map(n => make(n, LENSES[n]));
}

function collect(results, names) {
  const reviews = {};
  results.forEach((r, i) => {
    if (r === null) log('Reviewer ' + names[i] + ' returned null (failed or skipped)');
    else reviews[names[i]] = r;
  });
  return reviews;
}

// Only CRITICAL/MAJOR findings are open (they cost a fix round). MINORs are
// collected as deferred. A REQUEST_CHANGES verdict with no blocking findings is
// treated as non-blocking.
const deferred = [];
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
let reviews = collect(await parallel(reviewThunks(1, REVIEWERS)), REVIEWERS);
let open = openFindings(reviews);
let rounds = 0;
const noVerdicts = Object.keys(reviews).length === 0;
if (noVerdicts) {
  open = [{ reviewer: '(pipeline)', severity: 'MAJOR', title: 'Review unavailable', detail: 'All reviewers returned null' }];
  log('All reviewers returned null in round 1 — cannot confirm quality');
}

// --- Fix loop: at most 2 rounds ---
while (!noVerdicts && open.length > 0 && rounds < 2) {
  rounds++;
  phase('Fix');
  log('Fix round ' + rounds + ': ' + open.length + ' open finding(s)');
  const findingsText = open.map((f, i) => (i + 1) + '. [' + f.severity + '] (' + f.reviewer + ') ' + f.title + ' — ' + f.detail).join('\n');
  const fixResult = await agent(
    boundary + '\n\nReviewers request changes on this task:\n' + task +
    '\n\nFix each finding:\n' + findingsText +
    (verify ? '\n\nVerification command (MUST still pass): `' + verify + '`' : '') +
    '\n\nReturn a short summary of the fixes.',
    { label: labelFor('impl'), resume: labelFor('impl') }
  );
  if (fixResult === null) log(implType + ' returned null during fix round ' + rounds);
  const prevOpen = open;
  const prevReviews = reviews;
  const blockingReviewers = REVIEWERS.filter(n => prevOpen.some(f => f.reviewer === n));
  log('Re-reviewing after fix round ' + rounds + ' (only: ' + blockingReviewers.join(', ') + ')');
  const fresh = collect(await parallel(reviewThunks(rounds + 1, blockingReviewers, prevOpen)), blockingReviewers);
  reviews = Object.assign({}, prevReviews, fresh);
  if (Object.keys(fresh).length === 0) {
    log('Re-review round ' + (rounds + 1) + ' returned no valid verdicts — findings remain open');
    open = prevOpen;
    reviews = prevReviews;
    break;
  }
  // A reviewer that returned null this round cannot clear its own earlier
  // findings — carry them forward, or a dropped verdict reads as approval.
  const carried = prevOpen.filter(f => !(f.reviewer in fresh));
  if (carried.length > 0) log('Carried forward ' + carried.length + ' finding(s) from failed reviewer(s)');
  open = openFindings(fresh).concat(carried);
}

const blockers = open;
const status = blockers.length > 0 || !gateOk ? 'BLOCKED' : 'DONE';
log('Pipeline finished: ' + status + ' (' + blockers.length + ' open CRITICAL/MAJOR finding(s)' + (gateOk ? '' : '; verification gate failing') + ')');

return {
  status,
  files,
  planSummary,
  reviews,
  rounds,
  openFindings: open,
  deferredFindings: deferred,
  fallbacks: usedFallbacks,
  gateOk,
  tier,
  planGate: tier === 'high' ? 'APPROVED' : 'SKIPPED (' + tier + ')',
  planGateRound: approvedGateRound,
};
