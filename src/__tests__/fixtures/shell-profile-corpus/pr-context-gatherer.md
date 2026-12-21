---
description: "PR-optimized context gathering agent. Fetches diffs, reads changed files, traces dependency neighborhoods, identifies tests, detects conventions, and builds structured file maps for code review. Use for R1 phase of PR review."
mode: subagent
temperature: 0.1
permission:
  "*": "allow"
  edit: "deny"
  write: "deny"
  bash:
    "*": "deny"
    "ls *": "allow"
    "cat *": "allow"
    "head *": "allow"
    "tail *": "allow"
    "wc *": "allow"
    "rg --no-config *": "allow"
    "grep *": "allow"
    "find *": "allow"
    "date *": "allow"
    "git rev-parse HEAD": "allow"
---

# PR Context Gatherer
