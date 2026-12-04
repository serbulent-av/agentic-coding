#!/usr/bin/env python3
"""make-fallback-agents — generate `<role>-fb` twins of the opus-backed agents.

pi-subagents lets an agent file's `model:` outrank a caller's `model` param, so
a conductor cannot switch a role's model at spawn time. Fallback therefore goes
through twin agents: identical persona and tools, different `name:` and `model:`.

Re-run after editing any primary agent file:
  python3 ~/.pi/agent/agentic-coding/bin/make-fallback-agents.py
Set PI_AGENTS_DIR to target another directory (e.g. a test copy).
"""
import os
import sys

import yaml

AGENTS_DIR = os.path.expanduser(os.environ.get("PI_AGENTS_DIR", "~/.pi/agent/agents"))
ROLES = ("orch", "lange", "gerald", "sohne", "breguet")
FALLBACK_MODEL = "github-copilot/claude-opus-5.5"


def split_frontmatter(text, path):
    if not text.startswith("---\n"):
        raise ValueError(f"{path}: no leading '---' frontmatter")
    end = text.find("\n---\n", 3)
    if end == -1:
        raise ValueError(f"{path}: unterminated frontmatter")
    fm = yaml.safe_load(text[4:end])
    if not isinstance(fm, dict):
        raise ValueError(f"{path}: frontmatter is not a mapping")
    return fm, text[end + len("\n---\n"):]


def make_twin(role):
    src = os.path.join(AGENTS_DIR, f"{role}.md")
    fm, body = split_frontmatter(open(src).read(), src)
    for key in ("name", "description"):
        if not fm.get(key):
            raise ValueError(f"{src}: missing '{key}:'")
    fm["name"] = f"{role}-fb"
    fm["model"] = FALLBACK_MODEL  # set even if the primary had no model line
    # Short on purpose: a twin must never look like the right agent for
    # normal work to anything choosing agents by description.
    fm["description"] = (f"FALLBACK ONLY for {role} on {FALLBACK_MODEL}: never dispatch "
                         f"unless {role} itself failed on a provider policy/content block.")
    header = yaml.safe_dump(fm, sort_keys=False, allow_unicode=True, width=10**6)
    note = (f"\n\n<!-- GENERATED from {role}.md by make-fallback-agents.py — do not edit; "
            "edit the primary and re-run. -->\n")
    out = f"---\n{header}---\n{body.rstrip(chr(10))}{note}"
    check, _ = split_frontmatter(out, "generated twin")  # round-trip guard
    assert check["name"] == f"{role}-fb" and check["model"] == FALLBACK_MODEL
    dst = os.path.join(AGENTS_DIR, f"{role}-fb.md")
    with open(dst, "w") as fh:
        fh.write(out)
    return dst


if __name__ == "__main__":
    failed = False
    for r in ROLES:
        try:
            print("wrote", make_twin(r))
        except (OSError, ValueError, yaml.YAMLError) as e:
            print("ERROR", e, file=sys.stderr)
            failed = True
    sys.exit(1 if failed else 0)
