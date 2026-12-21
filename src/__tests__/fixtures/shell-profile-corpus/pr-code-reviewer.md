---
description: "Mechanically read-only Standards-axis PR reviewer for architecture, correctness, and conventions detection. Consumes untrusted PR evidence across enabled review dimensions and reports every finding with its axis and dimension for R3 synthesis."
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

# PR Code Reviewer
