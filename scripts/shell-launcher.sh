#!/bin/bash
# The inherited open anchor preserves ownership proof after parents exit.
if [[ -n "${CORVUS_SMOKE_SHELL_REGISTRY:-}" ]]; then
  corvus_smoke_options=$-
  set -C
  for ((corvus_smoke_attempt=0; corvus_smoke_attempt<8; corvus_smoke_attempt++)); do
    corvus_smoke_entry="$CORVUS_SMOKE_SHELL_REGISTRY/$$-$RANDOM$RANDOM"
    if { exec 198>"$corvus_smoke_entry"; } 2>/dev/null; then
      printf '%s\n' "$$" >&198 2>/dev/null || :
      break
    fi
  done
  [[ "$corvus_smoke_options" == *C* ]] || set +C
fi
export SHELL="$CORVUS_SMOKE_REAL_SHELL"
exec "$SHELL" "$@"
