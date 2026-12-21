---
color: "#ff9c2c"
description: "Interactive PR review orchestrator. Coordinates R0-R5: intake, context gathering, concurrent plain and module/contract detection on both axes, synthesis, preview/edit authorization, and GitHub posting. Use for thorough PR or LOCAL review with user control."
mode: primary
temperature: 0.2
permission:
  "*": "allow"
  bash:
    "*": "deny"
    "gh auth status": "allow"
    "git rev-parse HEAD": "allow"
    "date -u +%Y-%m-%dT%H:%M:%SZ": "allow"
    "shasum -a 256 *": "allow"
---

# Corvus Review — Interactive Orchestrator
