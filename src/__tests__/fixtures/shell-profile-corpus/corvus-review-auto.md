---
permission:
  "*": "allow"
  question: "deny"
  websearch: "deny"
  bash:
    "*": "deny"
    "gh auth status": "allow"
    "git rev-parse HEAD": "allow"
    "date -u +%Y-%m-%dT%H:%M:%SZ": "allow"
    "shasum -a 256 *": "allow"
---
