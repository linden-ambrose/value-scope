#!/usr/bin/env python3
"""PreToolUse hook for the QA subagent: allow only read-only / verification Bash commands.

Allowlist-based. Exit 2 blocks the call and returns stderr to the agent.
Limitation: test/build runners (pytest, npm test, ...) execute project code, which can
still write files. This guard stops direct edits via the shell, not malicious test code.
"""
import json, re, sys

ALLOWED = {
    "ls", "cat", "head", "tail", "wc", "grep", "rg", "find", "file", "stat", "diff",
    "cd", "sort", "uniq", "cut", "tr", "echo", "pwd", "which", "date", "tree", "du", "jq",
}
GIT_OK = {"status", "diff", "log", "show", "blame", "ls-files", "rev-parse", "branch", "grep", "cat-file", "check-ignore"}
RUNNERS = {  # (cmd, first-arg) pairs for verification tooling
    ("uv", "run"), ("python", "-m"), ("python3", "-m"), ("pytest", None), ("ruff", None), ("mypy", None),
    ("pyright", None), ("npm", "test"), ("npm", "run"), ("npx", "tsc"), ("npx", "vitest"),
    ("npx", "eslint"), ("npx", "wrangler"), ("tsc", None), ("vitest", None), ("eslint", None),
}
DENY_PATTERNS = [
    r"(^|[^<])>(?!&)",            # output redirection
    r"\btee\b", r"\bsed\b.*\s-i", r"\b(rm|mv|cp|mkdir|rmdir|touch|chmod|chown|ln|dd|truncate)\b",
    r"\bgit\s+(add|commit|push|pull|merge|rebase|reset|checkout|switch|restore|clean|stash|rm|mv|tag|fetch|apply|cherry-pick)\b",
    r"\b(curl|wget|ssh|scp|nc)\b", r"\bwrangler\s+(deploy|publish|d1\s+(execute|migrations\s+apply)|secret|delete|queues)\b",
    r"\.env\b", r"\b(npm|pnpm|yarn|pip|uv)\s+(install|add|remove|publish|sync)\b", r"\bsudo\b",
    r"\b(python3?|uv\s+run)\b.*brightdata_(amazon_cache|prefetch_queue)\.py",   # may call the paid Bright Data API
    r"\bfind\b.*\s-(delete|exec|execdir|fprint\w*|fls)\b",
    r"\$\(|`",                    # command substitution can hide writes
]

def main():
    cmd = json.load(sys.stdin).get("tool_input", {}).get("command", "")
    for pat in DENY_PATTERNS:
        if re.search(pat, cmd):
            return block(f"matches blocked pattern {pat!r}")
    for seg in re.split(r"\|\||&&|;|\|", cmd):
        words = seg.strip().split()
        while words and re.match(r"^\w+=", words[0]):
            words.pop(0)
        if not words:
            continue
        c, arg = words[0], (words[1] if len(words) > 1 else None)
        if c in ALLOWED:
            continue
        if c == "git" and arg in GIT_OK:
            continue
        if any(c == rc and (ra is None or arg == ra) for rc, ra in RUNNERS):
            continue
        return block(f"command {c!r} is not on the QA allowlist")
    return 0

def block(why):
    print(f"QA Bash guard blocked this command: {why}. QA is read-only; use allowlisted "
          "inspection/test commands or report BLOCKED.", file=sys.stderr)
    return 2

sys.exit(main())
