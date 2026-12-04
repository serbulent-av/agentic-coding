#!/usr/bin/env python3
"""team-watch — wall-clock watchdog for an agentic-coding team run.

Nested conductors (orch, patek) have no clock, so wall-clock limits are
enforced by the dispatcher (main session) with this script. It reads the
pi-subagents transcripts (<tasks dir>/<agent-id>.output, one JSONL per agent,
nested agents included) and reports every agent of the run: role, state,
elapsed time, turns, and its latest activity.

Usage:
  team-watch.py ROOT_AGENT_ID [--deadline SECONDS] [--poll SECONDS]

Without --deadline it prints one snapshot. With --deadline it blocks until the
root agent finishes (exit 0), fails — stopReason error/aborted — (exit 4), or the
deadline passes (exit 3), then prints the snapshot so the dispatcher can
diagnose and intervene (steer_subagent). The deadline counts from the root
agent's first transcript entry, so a watcher started late does not get extra
time. A root whose transcript has not appeared yet is waited for (up to the
deadline). Exit 2 = bad/ambiguous root id.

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
    ap.add_argument("--poll", type=float, default=10)
    a = ap.parse_args()
    if len(a.root) < 6:
        print("team-watch: give at least 6 characters of the root agent id", file=sys.stderr)
        return 2
    started = time.monotonic()
    while True:
        root_path = find_root(a.root)
        root, rows = snapshot(root_path) if root_path else (None, [])
        if a.deadline is None:
            if root is None:
                print(f"team-watch: no transcript yet for agent {a.root}", file=sys.stderr)
                return 2
            report(root, rows)
            return 0
        if root and root["state"] == "done":
            print("FINISHED within deadline" if root["elapsed"] <= a.deadline
                  else f"FINISHED, but past the {a.deadline:.0f}s deadline")
            report(root, rows)
            return 0
        if root and root["state"] == "failed":
            print("ROOT FAILED (error/aborted) — read its result; provider block → fallback")
            report(root, rows)
            return 4
        # Deadline counts from the root's own start once it is known.
        spent = root["elapsed"] if root else time.monotonic() - started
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
