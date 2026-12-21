---
color: "#bd711a"
description: "Autonomous PR review orchestrator. Runs R0-R5 with concurrent plain and module/contract detection on both axes, configured safety rails and error recovery. Posts eligible PR reviews without user interruptions; LOCAL stays local. Use for hands-off automated review."
mode: primary
temperature: 0.2
permission:
  "*": "allow"
  question: "deny"
  bash:
    "*": "deny"
    "gh auth status": "allow"
    "git rev-parse HEAD": "allow"
    "date -u +%Y-%m-%dT%H:%M:%SZ": "allow"
    "shasum -a 256 *": "allow"
---

# Corvus Review Auto — Autonomous Orchestrator
