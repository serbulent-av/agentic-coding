#!/usr/bin/env python3
"""team-watch — wall-clock watchdog for an agentic-coding team run.

Nested conductors (orch, patek) have no clock, so wall-clock limits are
enforced by the dispatcher (main session) with this script. It reads the
pi-subagents transcripts (<tasks dir>/<agent-id>.output, one JSONL per agent,
nested agents included) and reports every agent of the run: role, state,
elapsed time, turns, and its latest activity.

Usage:
  team-watch.py ROOT_AGENT_ID [--deadline SECONDS] [--from-now] [--idle-warn SECONDS] [--poll SECONDS]

Without --deadline it prints one snapshot. With --deadline it blocks until the
root agent finishes (exit 0), fails — stopReason error/aborted — (exit 4), or the
deadline passes (exit 3), then prints the snapshot so the dispatcher can
diagnose and intervene (steer_subagent). The deadline counts from the root
agent's first transcript entry, so a watcher started late does not get extra
time. A root whose transcript has not appeared yet is waited for (up to the
deadline). Exit 2 = bad/ambiguous root id.

--from-now counts the deadline from when the watcher starts instead — use it to
re-arm after an intervention or after resuming orch (a resume appends to the
same transcript, so the root's start would include the user's think time). A
root that already finished before the watcher started gets a 30 s grace period
for the resumed turn to appear.
Exit 5 = a leaf agent (one with no running child) has been idle in the same
step for more than --idle-warn seconds (default 300), or longer than its pending
tool call's own `timeout` + 60 s if that is larger: probably a hung tool.
Conductors waiting on a child are never flagged.

The tree is rebuilt by matching each child's first message to a parent's
`Agent` call prompt (transcripts carry no parent id); resumes and steers
append to the existing child transcript.
"""
import argparse
import datetime as dt
import glob
import json
import os
import sys
import time

ROLES = ("orch", "patek", "lange", "gerald", "philipe", "breguet", "sohne")


def find_root(root_id):
    """Path of the root transcript; None if not there yet. Exits 2 if ambiguous."""
    hits = glob.glob(f"/tmp/pi-subagents-*/**/tasks/{glob.escape(root_id)}*.output", recursive=True)
    if len(hits) > 1:
        print(f"team-watch: id {root_id!r} is ambiguous ({len(hits)} transcripts)", file=sys.stderr)
        sys.exit(2)
    return hits[0] if hits else None


def parse_ts(s):
    return dt.datetime.fromisoformat(s.replace("Z", "+00:00"))


def load(path):
    entries = []
    with open(path) as fh:
        for line in fh:
            try:
                entries.append(json.loads(line))
            except json.JSONDecodeError:
                pass  # partially written last line
    return entries


def text_of(content):
    if isinstance(content, str):
        return content
    return " ".join(b.get("text", "") for b in content or [] if isinstance(b, dict) and b.get("type") == "text")


def guess_role(brief, entries):
    head = brief[:400].lower()
    for pat in ("role: {}", "you are {}"):
        for r in ROLES:
            if pat.format(r) in head:
                return r
    # Fallback heuristics for briefs without a ROLE: line.
    delegated = [b.get("arguments", {}).get("subagent_type") for e in entries
                 for b in (e.get("message", {}).get("content") or [])
                 if isinstance(b, dict) and b.get("name") == "Agent" and isinstance(b.get("arguments"), dict)]
    if "patek" in delegated:
        return "orch"
    if delegated:
        return "patek"
    return next((r for r in ROLES if r in head), "?")


def ts_of(e):
    v = e.get("timestamp")
    try:
        if isinstance(v, (int, float)):
            return dt.datetime.fromtimestamp(v / 1000, dt.timezone.utc)
        return parse_ts(v) if isinstance(v, str) else None
    except ValueError:
        return None


def agent_prompts(entries):
    return [b["arguments"].get("prompt", "") for e in entries if e.get("type") == "assistant"
            for b in (e.get("message", {}).get("content") or [])
            if isinstance(b, dict) and b.get("name") == "Agent" and isinstance(b.get("arguments"), dict)]


def summarize(path, now):
    entries = [e for e in load(path) if isinstance(e, dict) and ts_of(e)]
    if not entries:
        return None
    first = entries[0]
    brief = text_of(first.get("message", {}).get("content"))
    start = ts_of(first)
    last = entries[-1]
    turns, last_tool, model = 0, "-", "-"
    for e in entries:
        m = e.get("message", {})
        if e.get("type") == "assistant":
            turns += 1
            model = f"{m.get('provider', '?')}/{m.get('model', '?')}"
            for b in m.get("content") or []:
                if isinstance(b, dict) and b.get("type") in ("toolCall", "tool_use"):
                    args = json.dumps(b.get("arguments") or b.get("input") or {})[:70]
                    last_tool = f"{b.get('name')} {args}"
    lm = last.get("message", {})
    stop = lm.get("stopReason") if last.get("type") == "assistant" else None
    done = stop in ("stop", "end_turn") and not any(
        isinstance(b, dict) and b.get("type") in ("toolCall", "tool_use") for b in lm.get("content") or []
    )
    state = "done" if done else "failed" if stop in ("error", "aborted") else "running"
    # A pending tool call with its own timeout (bash `timeout`, seconds) may
    # legitimately stay idle that long — e.g. an MD run with timeout 900.
    pending_timeout = 0
    if state == "running" and last.get("type") == "assistant":
        for b in lm.get("content") or []:
            if isinstance(b, dict) and b.get("type") in ("toolCall", "tool_use"):
                try:
                    pending_timeout = max(pending_timeout, float((b.get("arguments") or b.get("input") or {}).get("timeout") or 0))
                except (TypeError, ValueError):
                    pass
    end = ts_of(last) if state != "running" else now
    idle = (now - ts_of(last)).total_seconds()
    return {
        "id": os.path.basename(path)[:8],
        "role": guess_role(brief, entries),
        "state": state,
        "path": path,
        "brief": brief.strip(),
        "prompts": [p.strip() for p in agent_prompts(entries)],
        "start": start,
        "elapsed": (end - start).total_seconds(),
        "idle": idle,
        "pending_timeout": pending_timeout,
        "turns": turns,
        "model": model,
        "last_tool": last_tool,
        "last_text": text_of(lm.get("content"))[-120:].replace("\n", " "),
    }


def snapshot(root_path):
    """(root, rows) with rows = root + its descendants in start order; root None if empty."""
    now = dt.datetime.now(dt.timezone.utc)
    root = summarize(root_path, now)
    if root is None:
        return None, []
    others = []
    for p in glob.glob(os.path.join(os.path.dirname(root_path), "*.output")):
        if p != root_path:
            s = summarize(p, now)
            if s and s["start"] >= root["start"] - dt.timedelta(seconds=1):
                others.append(s)
    tree, frontier = [root], [root]
    while frontier:
        parent = frontier.pop()
        wanted = set(parent["prompts"])
        kids = [s for s in others if s["brief"] in wanted and s["start"] >= parent["start"]]
        for k in kids:
            others.remove(k)
        tree += kids
        frontier += kids
    tree.sort(key=lambda r: r["start"])
    return root, tree


def hung_leaves(rows, limit):
    """Running agents with no running child, idle longer than limit (or than their
    pending tool's own timeout + 60 s, whichever is larger)."""
    if not limit:
        return []
    running = [r for r in rows if r["state"] == "running"]
    waiting = {id(p) for p in running for c in running if c is not p and c["brief"] in set(p["prompts"])}
    return [r for r in running if id(r) not in waiting
            and r["idle"] > max(limit, r["pending_timeout"] + 60 if r["pending_timeout"] else 0)]


def report(root, rows):
    print(f"root {root['id']} ({root['role']}): {root['state']}, {root['elapsed']:.0f}s elapsed")
    for r in rows:
        flag = {"running": "  <-- RUNNING", "failed": "  <-- FAILED"}.get(r["state"], "")
        print(f"  {r['start']:%H:%M:%S} {r['role']:8} {r['id']} {r['state']:7} {r['elapsed']:5.0f}s "
              f"turns={r['turns']:<3} idle={r['idle']:.0f}s {r['model']}{flag}")
        if r["state"] != "done":
            print(f"      last tool: {r['last_tool']}")
            print(f"      last text: {r['last_text'] or '-'}")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("root")
    ap.add_argument("--deadline", type=float, help="seconds to wait for the root agent before reporting")
    ap.add_argument("--from-now", action="store_true", help="count the deadline from now (re-arm/resume)")
    ap.add_argument("--idle-warn", type=float, default=300, help="exit 5 if a leaf agent is idle this long (0 = off)")
    ap.add_argument("--poll", type=float, default=10)
    a = ap.parse_args()
    if len(a.root) < 6:
        print("team-watch: give at least 6 characters of the root agent id", file=sys.stderr)
        return 2
    started = time.monotonic()
    global START_WALL
    START_WALL = dt.datetime.now(dt.timezone.utc)
    while True:
        root_path = find_root(a.root)
        root, rows = snapshot(root_path) if root_path else (None, [])
        if a.deadline is None:
            if root is None:
                print(f"team-watch: no transcript yet for agent {a.root}", file=sys.stderr)
                return 2
            report(root, rows)
            return 0
        watched = time.monotonic() - started
        # --from-now after a resume: the resumed root may not have appended its
        # new turn yet, so an already-finished root gets a 30 s grace period.
        if a.from_now and root and root["state"] == "done" and watched < 30 \
                and root["start"] + dt.timedelta(seconds=root["elapsed"]) < START_WALL:
            time.sleep(min(a.poll, 5))
            continue
        if root and root["state"] == "done":
            took = watched if a.from_now else root["elapsed"]
            print("FINISHED within deadline" if took <= a.deadline
                  else f"FINISHED, but past the {a.deadline:.0f}s deadline")
            report(root, rows)
            return 0
        if root and root["state"] == "failed":
            print("ROOT FAILED (error/aborted) — read its result; provider block → fallback")
            report(root, rows)
            return 4
        stuck = hung_leaves(rows, a.idle_warn)
        if stuck:
            names = ", ".join("%s %s idle %ds" % (r["role"], r["id"], r["idle"]) for r in stuck)
            print(f"IDLE LEAF: {names}"
                  " — probably a hung tool; stop it in /agents, then re-arm with --from-now")
            report(root, rows)
            return 5
        # Deadline counts from the root's own start once it is known (or from now).
        spent = watched if (a.from_now or not root) else root["elapsed"]
        remaining = a.deadline - spent
        if remaining <= 0:
            print(f"DEADLINE EXCEEDED ({a.deadline:.0f}s) — diagnose and intervene")
            if root:
                report(root, rows)
            else:
                print(f"  no readable transcript (yet) for agent {a.root}")
            return 3
        time.sleep(max(0.5, min(a.poll, remaining)))


if __name__ == "__main__":
    sys.exit(main())
