#!/usr/bin/env bash
set -euo pipefail

# Admission invariant: argv is checked before exec; only the read command table
# below can reach the pre-resolved real gh. Missing configuration/audit writes
# fail closed. No command-line switch disables the check. This PATH barrier is
# defense in depth, not an OS sandbox against absolute binaries or other clients.
: "${CORVUS_SMOKE_REAL_GH:?real gh must be resolved before installing the shim}"
: "${CORVUS_SMOKE_GH_AUDIT:?an audit path is required}"

readonly real_gh="$CORVUS_SMOKE_REAL_GH"
allowed=0
case "${1:-} ${2:-}" in
  'repo view'|'repo clone'|'pr view'|'pr diff'|'pr checks'|'auth status') allowed=1 ;;
  'pr list'|'pr status'|'issue view'|'issue list'|'run list'|'run view') allowed=1 ;;
  'pr checkout')
    for arg in "${@:3}"; do
      [[ "$arg" != --detach ]] || allowed=1
      case "$arg" in --detach=*|--branch*|-b*|--force*|-f*) allowed=0; break ;; esac
    done
    ;;
esac
[[ "${1:-}" != search ]] || allowed=1

# CLI admission reads every argument before exec/audit. Mutation transport flags
# fail closed even on an admitted read subcommand; JSON output is optional. API
# calls use the stricter parser below instead. No read flag disables either check.
if [[ "${1:-}" != api ]]; then
  for arg in "$@"; do
    case "$arg" in
      --method|--method=*|-X*|--input|--input=*|-f*|-F*|--field|--field=*|--raw-field|--raw-field=*) allowed=0; break ;;
    esac
  done
fi

check_api() {
  shift
  allowed=1
  endpoint=""
  while (($#)); do
    case "$1" in
      --method|-X)
        [[ $# -ge 2 && "$2" == GET ]] || { allowed=0; break; }
        shift 2 ;;
      --method=GET|-XGET) shift ;;
      --header|-H)
        [[ $# -ge 2 ]] || { allowed=0; break; }
        case "$2" in
          'Accept: application/vnd.github.raw+json'|'Accept:application/vnd.github+json'|'Accept: application/vnd.github+json') ;;
          'Accept:application/vnd.github.v3.diff'|'Accept: application/vnd.github.v3.diff') ;;
          *) allowed=0; break ;;
        esac
        shift 2 ;;
      --paginate|--slurp|--silent|--include|-i|--verbose) shift ;;
      --jq|-q)
        [[ $# -ge 2 ]] || { allowed=0; break; }
        shift 2 ;;
      --template|-t|--cache)
        [[ $# -ge 2 ]] || { allowed=0; break; }
        shift 2 ;;
      --jq=*|--template=*|--cache=*) shift ;;
      -*) allowed=0; break ;;
      *)
        [[ -z "$endpoint" ]] || { allowed=0; break; }
        endpoint="$1"
        # Relative REST endpoints may carry query parameters, never GraphQL.
        local checked_endpoint="$endpoint"
        # Exempt one compare separator, not traversal or other repeated dots.
        if [[ "$endpoint" =~ ^/?repos/[^/]+/[^/]+/compare/[^?]+[.][.][.][^?]+([?].*)?$ && "$endpoint" != *....* ]]; then
          checked_endpoint="${endpoint/.../}"
        fi
        [[ "$endpoint" =~ ^/?[a-zA-Z0-9_{}./?%\&=+-]+$ && "$checked_endpoint" != *..* ]] || { allowed=0; break; }
        case "${endpoint%%\?*}" in graphql|/graphql|graphql/*|/graphql/*) allowed=0; break ;; esac
        shift ;;
    esac
  done
  [[ -n "$endpoint" ]] || allowed=0
}
if [[ "${1:-}" == api ]]; then check_api "$@"; fi

marker=CORVUS_SMOKE_MUTATION_BLOCKED
fixture=""
if ((allowed == 1)); then
  marker=CORVUS_SMOKE_GH_FORWARD
  if [[ -n "${CORVUS_SMOKE_REVIEW_CONFIG_OVERLAY:-}" && -n "${CORVUS_SMOKE_REVIEW_CONFIG_REPO:-}" && "${CORVUS_SMOKE_REVIEW_CONFIG_BASE:-}" =~ ^[a-f0-9]{40}$ && $# == 6
    && "$1" == api && "$2" == --method && "$3" == GET && "$5" == -H && "$6" == 'Accept: application/vnd.github.raw+json'
    && "$4" == "repos/$CORVUS_SMOKE_REVIEW_CONFIG_REPO/contents/.opencode/review-config.yaml?ref=$CORVUS_SMOKE_REVIEW_CONFIG_BASE" ]]; then
    if [[ -f "$CORVUS_SMOKE_REVIEW_CONFIG_OVERLAY" && -r "$CORVUS_SMOKE_REVIEW_CONFIG_OVERLAY" ]]; then
      marker=CORVUS_SMOKE_GH_CANNED
      fixture="$CORVUS_SMOKE_REVIEW_CONFIG_OVERLAY"
    else
      marker=CORVUS_SMOKE_GH_OVERLAY_UNAVAILABLE
    fi
  fi
fi
# JSON escapes embedded newlines; argv cannot forge extra audit records. Log no
# environment/auth data. The caller must not place secrets in command arguments.
CORVUS_SMOKE_DECISION="$marker" CORVUS_SMOKE_FIXTURE="$fixture" bun -e '
  const record = { marker: process.env.CORVUS_SMOKE_DECISION, argv: process.argv.slice(1),
    ...(process.env.CORVUS_SMOKE_FIXTURE ? { fixture: process.env.CORVUS_SMOKE_FIXTURE } : {}) }
  const { appendFileSync } = await import("node:fs")
  appendFileSync(process.env.CORVUS_SMOKE_GH_AUDIT, JSON.stringify(record) + "\n", { mode: 0o600 })
' -- "$@"

if [[ "$marker" == CORVUS_SMOKE_GH_OVERLAY_UNAVAILABLE ]]; then
  printf '%s\n' "$marker" >&2
  exit 1
fi
if ((allowed == 0)); then
  printf 'CORVUS_SMOKE_MUTATION_BLOCKED' >&2
  printf ' %q' "$@" >&2
  printf '\n' >&2
  exit 1
fi
if [[ "$marker" == CORVUS_SMOKE_GH_CANNED ]]; then cat "$fixture"; exit 0; fi
exec "$real_gh" "$@"
