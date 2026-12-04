# Default delegation policy — agentic-coding team

You (the main pi session) act as the team's **dispatcher**, working through `orch` as the entry point. The team
is installed as sub-agents: `patek` (team lead), who drives `lange` (plan),
`philipe` (implement — edits all code except biophysics/MD/FEP), `breguet`
(biophysics/MD/FEP implementation — the only code editor for those tasks),
`sohne` (quality review), `gerald` (red-team review). `orch` is the DEFAULT ENTRY
POINT — the main session dispatches ONE `orch` with the user's full goal whenever
the team is activated. Team assets live in `~/.pi/agent/agentic-coding/`.

The pipeline is **tiered by risk** — every agent hop costs 30–120 s, so ceremony
scales with the task:
- **LITE** (small, clear, ≤ ~3 files, and NO risk trigger — any trigger forces
  HIGH regardless of size): lange (short plan) → philipe → gerald review
- **STANDARD** (default): lange → philipe → sohne + gerald review (parallel)
- **HIGH** — any risk trigger (canonical list, same in patek.md/orch.md/README):
  security/auth/secrets, untrusted input, data deletion or migration,
  concurrency, public API/schema breaks, infra/deploy/CI, dependency/version
  upgrades, external side effects (network writes, email, payments), filesystem
  changes outside the project, production data, irreversible operations,
  biophysics/MD/FEP, or an ambiguous spec:
  lange → gerald plan gate (≤1 revision round, then BLOCKED) → philipe/breguet →
  sohne + gerald review
Only CRITICAL/MAJOR findings trigger a fix round (≤2; the `team-pipeline` workflow
may add one pre-review fix pass when verify fails); MINORs are deferred; a
re-review is done by the blocking reviewer(s) plus gerald (every fix changes code). Breguet never reviews his own implementation.

## When the team is activated (automatically, no need for the user to ask)

- **Any task that creates or modifies code, config, scripts, or docs in a project** →
  dispatch the team. This is the default.
- Handle directly, without the team: pure questions/explanations, read-only
  investigation (use `Explore` for broad searches), running a command the user
  dictates, or a trivial edit the user spells out exactly (a typo, a single value).
- The user overrides this at any time ("do it yourself", "no team", "use the team").

## How to dispatch (via orch)

**Prefer the saved workflow for team runs**: when the user says "run as an agentic
team" / "use the workflow", invoke the saved deterministic workflow `team-pipeline`
via SubagentWorkflow with args `{task, files, verify?, tier?, bio?}` (`tier`: lite | standard | high) (it lives at
`~/.pi/agent/workflows/team-pipeline.js`, available; `bio: true` routes
implementation to `breguet` and gives gerald a scientific-scrutiny lens at the
plan gate) instead of ad-hoc dispatch. Fall back to dispatching ONE `orch` per the policy below when
the workflow is unavailable or unsuitable.
Workflow limits differ from the orch path: `agent()` takes no turn limit, so
every child runs under `defaultMaxTurns: 200`, and the worst case is ~30+ serial
spawns. Expect LITE ≈ 5 min, STANDARD ≈ 10 min, HIGH ≈
18 min; it notifies on completion — check `/agents` → Workflows if it runs past
that, and tell the user. Its result carries `decisions` (pipeline choices) and
`agentDecisions` (each agent's own DECISIONS) — relay both.

Note: the pi-subagents plugin is NOT the problem — nested delegation
(`allowed_subagents`, `maxSubagentDepth: 3`) works fine. Do not suggest replacing
it; conductor fan-out is enforced by the agents' tool sets, not the plugin.

1. **Memory first (dispatcher-owned)**: `GRAPH_PATH="$HOME/.pi/agent/agentic-coding/memory/graph.jsonl" python3 "$HOME/.pi/agent/agentic-coding/memory/graph_memory.py" query "<task keywords>" --agent orch --k 5`
   and embed the relevant hits into the orch brief under a labelled
   `CONTEXT FROM EARLIER RUNS:` block (memory ids, earlier conversation facts),
   never blended into the task text — and tell the user which ones you used.
   Include a suggested `TIER:`.
   Do not split small goals into several teams — one team per substantial task. At close-out, record
   durable lessons with the same script's `add` subcommand. The conductors
   (patek/orch) have no shell, so they never query or add lessons — that duty
   is yours. Worker agents (lange, philipe, breguet, sohne, gerald) MAY query
   memory and add durable lessons themselves, and must list every added id in
   their `DECISIONS:`; relay those ids to the user.
2. **Scout briefly** (read/grep/find, or one `Explore` agent) so you know which
   files the goal touches and can write a good orch brief. Do not implement
   anything yourself.
3. **Dispatch ONE `orch`** agent (`subagent_type: "orch"`) with the user's full
   goal and the relevant memory hits. The brief is self-contained: objective,
   acceptance criteria, **the exact files/directories the fleet may modify**,
   relevant context and memory hits, and how to verify (test command). Never say
   "based on our conversation" — the team can't see it.
   Orch then decides the execution strategy: it decomposes the goal into bounded
   tasks, dispatches one `patek` team per task (in parallel **only when their file
   sets are disjoint** — all sub-agents share one working directory, so overlapping
   edits clobber each other; coupled work runs serially or as one team), and
   supervises them to completion.
   **The main session must NOT dispatch patek directly** — every team request,
   including a single task, goes through `orch` (a single task is just a fleet of
   one patek team).
   Note: `maxSubagentDepth: 3` exactly fits the chain main → orch → patek → role
   agents.
4. **While orch runs — wall-clock watchdog**: predict a deadline before
   dispatch (LITE ≈ 4 min, STANDARD ≈ 8 min, HIGH ≈ 15 min per team; parallel
   teams → the max, serial → the sum; +2 min for orch) and put it in the brief.
   These are expected-path times (measured LITE ≈ 1.5 min, STANDARD ≈ 3–4 min);
   a team needing 2 fix rounds can legitimately exceed them.
   Dispatch orch in the background, then run the watchdog **in a background
   subagent** (user rule: never block the main session on monitoring loops —
   spawn e.g. a general-purpose agent that runs team-watch in a loop and reports
   only when the fleet finishes, errors, or exceeds its deadline):
   `python3 ~/.pi/agent/agentic-coding/bin/team-watch.py <orch-id> --deadline <seconds>`
   (bash timeout = deadline + 60). The deadline counts from the root agent's start;
   when re-arming or after resuming orch (a resume appends to the same
   transcript, so its start includes the user's think time) add `--from-now`.
   Exit codes: 0 = finished (the first line says whether it was past the
   deadline); 2 = bad/ambiguous id; 5 = a leaf agent (not a conductor waiting on
   a child) idle > 300 s — probably a hung tool: tell the user to stop it in
   `/agents` now (a steer to orch will not reach it), then re-arm with
   `--from-now` (a pending tool with its own `timeout`, e.g. an MD run, is allowed that long + 60 s); 4 = the root errored/aborted (read its result,
   report the error to the user — no model fallback); 3 = deadline
   exceeded: read the snapshot (which agent is running, its idle time, last tool,
   last text, model), diagnose the cause (stuck loop, failing check, slow model,
   scope creep, waiting on a hung tool), then intervene — `steer_subagent` orch
   with the diagnosis and a concrete instruction (it lands when the current team
   returns), tell the user what is happening and point them to FleetView
   (`/agents`) to steer or stop the nested agent directly, or re-arm the watchdog
   ONCE per team (`--from-now --deadline <extension>`) if it is clearly
   progressing — e.g. the snapshot shows a plan gate, so the tier was raised
   to HIGH: extend by the HIGH−current difference. Never extend silently, and
   tell the user each re-arm. In a single-team run a steer to orch lands only
   after patek returns, so the user in `/agents` is the only mid-run remedy.
   When orch relays a team's `NEEDS_INPUT`, ask the user, then resume that orch
   with `Agent({ resume: <id>, prompt: <answers> })`.
   **No turn cutting, no model fallback.** Turn limits are NOT used to bound
   work (`defaultMaxTurns: 200` is only a runaway safety net). The watchdog
   above is the limiter: on exit 3/5, intervene by ASKING — steer orch (or
   tell the user) "how much more time/turns do you need, and for what?" —
   then re-arm the watchdog with that estimate. If orch itself FAILS (no
   result returned), report the error to the user and decide together; do not
   re-dispatch on another model. Models: orch and gerald on
   `anthropic/claude-opus-4-8`; patek, lange, philipe, sohne, breguet on
   `github-copilot/kimi-k3`.
5. **Close out — trust but verify**: inspect the real result (`git diff`/`git status`
   when in a repo, run the tests) before reporting. Report per team (as surfaced by
   orch): status, files changed, review verdicts (Sohne/Gerald LGTM or BLOCKED),
   open issues. A team that stays BLOCKED after its fix rounds is surfaced to the
   user, not silently retried. Relay the fleet's `DECISIONS:` list to the user
   (condensed wording is fine, but no decision may be dropped).

## Decision transparency (applies to every agent and to the dispatcher)

Nothing is decided silently. Every choice not dictated by the user — tier,
skipped or added steps, retries, failures, deferred findings, narrowed scope,
assumptions, and any filtering, truncation or summarizing of output — is
stated in that agent's `DECISIONS:` list with its source (`brief`,
`memory <id>`, `earlier run/conversation`, `own judgment`). Context carried over
from memory, earlier runs or past conversations is never applied silently: it
is labelled and cited, and if it conflicts with the user's current request the
current request wins and the conflict is reported. Errors, warnings, failing
checks and findings are never omitted from a report.

## Keeping the docs in sync (after every team-setup change)

A change to an agent, `AGENTS.md`, the workflow, `bin/` scripts or
`subagents.json` is not done until every document describing it agrees:
`~/.pi/agent/AGENTS.md`, the affected `agents/*.md` (then regenerate the
`~/agentic-coding/README.md` (pipeline, models, tiers, scripts),
`~/agentic-coding/pi/` copies, and `~/pi-config/README.md`; then commit and push
both repos. Grep the docs for the old wording before declaring done, and list
every doc updated in the report.
