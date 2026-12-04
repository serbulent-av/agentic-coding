#!/usr/bin/env python3
"""make-fallback-agents — generate `<role>-fb` twins of the opus-backed agents.

pi-subagents lets an agent file's `model:` outrank a caller's `model` param, so
a conductor cannot switch a role's model at spawn time. Fallback therefore goes
through twin agents: identical persona, different `name:` and `model:`.

Re-run after editing any primary agent file:
  python3 ~/.pi/agent/agentic-coding/bin/make-fallback-agents.py
"""
import os
import re
import sys

AGENTS_DIR = os.path.expanduser(os.environ.get("PI_AGENTS_DIR", "~/.pi/agent/agents"))
ROLES = ("orch", "lange", "gerald", "sohne", "breguet")
FALLBACK_MODEL = "anthropic/claude-opus-4-8"


def make_twin(role):
    src = os.path.join(AGENTS_DIR, f"{role}.md")
    text = open(src).read()
    fm_end = text.index("\n---", 3)
    fm, body = text[:fm_end], text[fm_end:]
    fm = re.sub(r"^name: .*$", f"name: {role}-fb", fm, count=1, flags=re.M)
    fm = re.sub(r"^model: .*$", f"model: {FALLBACK_MODEL}", fm, count=1, flags=re.M)
    fm = re.sub(r"^description: ", f"description: FALLBACK twin of {role} on {FALLBACK_MODEL} — "
                "use only when {role} is blocked by a provider policy/security check. ".replace("{role}", role),
                fm, count=1, flags=re.M)
    note = (f"\n\n<!-- GENERATED from {role}.md by make-fallback-agents.py — do not edit; "
            "edit the primary and re-run. -->\n")
    dst = os.path.join(AGENTS_DIR, f"{role}-fb.md")
    with open(dst, "w") as fh:
        fh.write(fm + body.rstrip("\n") + note)
    return dst


if __name__ == "__main__":
    for r in ROLES:
        print("wrote", make_twin(r))
    sys.exit(0)
