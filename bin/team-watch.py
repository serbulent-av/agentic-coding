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
root agent finishes (exit 0) or the deadline passes (exit 3), then prints the
snapshot so the dispatcher can diagnose and intervene (steer_subagent).
"""
import argparse
import datetime as dt
import glob
import json
import os
import sys
import time

ROLES = ("orch", "patek", "lange", "gerald", "philipe", "breguet", "sohne")


def find_tasks_dir(root_id):
    hits = glob.glob(f"/tmp/pi-subagents-*/**/tasks/{root_id}*.output", recursive=True)
    if not hits:
        sys.exit(f"team-watch: no transcript found for agent {root_id}")
    return os.path.dirname(max(hits, key=os.path.getmtime)), hits[0]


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


def summarize(path, now):
    entries = load(path)
    if not entries:
        return None
    first = entries[0]
    brief = text_of(first.get("message", {}).get("content"))
    start = parse_ts(first["timestamp"])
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
    done = last.get("type") == "assistant" and lm.get("stopReason") in ("stop", "end_turn") and not any(
        isinstance(b, dict) and b.get("type") in ("toolCall", "tool_use") for b in lm.get("content") or []
    )
    end = parse_ts(last["timestamp"]) if done else now
    idle = (now - parse_ts(last["timestamp"])).total_seconds()
    return {
        "id": os.path.basename(path)[:8],
        "role": guess_role(brief, entries),
        "state": "done" if done else "running",
        "start": start,
        "elapsed": (end - start).total_seconds(),
        "idle": idle,
        "turns": turns,
        "model": model,
        "last_tool": last_tool,
        "last_text": text_of(lm.get("content"))[-120:].replace("\n", " "),
    }


def snapshot(tasks_dir, root_path):
    now = dt.datetime.now(dt.timezone.utc)
    root = summarize(root_path, now)
    rows = []
    for p in glob.glob(os.path.join(tasks_dir, "*.output")):
        s = summarize(p, now)
        if s and s["start"] >= root["start"] - dt.timedelta(seconds=1):
            rows.append(s)
    rows.sort(key=lambda r: r["start"])
    return root, rows


def report(root, rows):
    print(f"root {root['id']} ({root['role']}): {root['state']}, {root['elapsed']:.0f}s elapsed")
    for r in rows:
        flag = "  <-- RUNNING" if r["state"] == "running" else ""
        print(f"  {r['start']:%H:%M:%S} {r['role']:8} {r['id']} {r['state']:7} {r['elapsed']:5.0f}s "
              f"turns={r['turns']:<3} idle={r['idle']:.0f}s {r['model']}{flag}")
        if r["state"] == "running":
            print(f"      last tool: {r['last_tool']}")
            print(f"      last text: {r['last_text'] or '-'}")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("root")
    ap.add_argument("--deadline", type=float, help="seconds to wait for the root agent before reporting")
    ap.add_argument("--poll", type=float, default=10)
    a = ap.parse_args()
    tasks_dir, root_path = find_tasks_dir(a.root)
    if a.deadline is None:
        report(*snapshot(tasks_dir, root_path))
        return 0
    stop_at = time.monotonic() + a.deadline
    while True:
        root, rows = snapshot(tasks_dir, root_path)
        if root["state"] == "done":
            print("FINISHED within deadline")
            report(root, rows)
            return 0
        if time.monotonic() >= stop_at:
            print(f"DEADLINE EXCEEDED ({a.deadline:.0f}s) — diagnose and intervene")
            report(root, rows)
            return 3
        time.sleep(a.poll)


if __name__ == "__main__":
    sys.exit(main())
