#!/usr/bin/env bash
set -euo pipefail

# Admission invariant: argv is checked before exec; only the read command table
# below can reach the pre-resolved real gh. Missing configuration/audit writes
# fail closed. No command-line switch disables the check. This PATH barrier is
# defense in depth, not an OS sandbox against absolute binaries or other clients.
readonly real_gh="${CORVUS_SMOKE_REAL_GH:-}"
allowed=0
reason_class=write
rule=command
case "${1:-} ${2:-}" in
  'repo view'|'repo clone'|'pr view'|'pr diff'|'pr checks'|'auth status') allowed=1 ;;
  'pr list'|'pr status'|'issue view'|'issue list'|'run list'|'run view') allowed=1 ;;
  'pr checkout')
    reason_class=read
    rule=checkout
    for arg in "${@:3}"; do
      [[ "$arg" != --detach ]] || allowed=1
      case "$arg" in --detach=*|--branch*|-b*|--force*|-f*) allowed=0; reason_class=write; break ;; esac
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
      --method|--method=*|-X*|--input|--input=*|-f*|-F*|--field|--field=*|--raw-field|--raw-field=*) allowed=0; reason_class=write; rule=cli-transport; break ;;
    esac
  done
fi

api_transport() {
  local get=0 fields=0 write=0 graphql=0 query=""
  shift
  while (($#)); do
    case "$1" in
      --method|-X)
        if [[ $# -ge 2 && "$2" == GET ]]; then get=1; else write=1; fi
        shift; (($#)) && shift ;;
      --method=GET|-XGET) get=1; shift ;;
      --method=*|-X*|--input|--input=*) write=1; shift ;;
      -f|-F|--field|--raw-field)
        fields=1
        [[ $# -lt 2 ]] || query="$query $2"
        shift; (($#)) && shift ;;
      -f*|-F*|--field=*|--raw-field=*) fields=1; query="$query $1"; shift ;;
      -H|--header|--jq|-q|--template|-t|--cache) shift; (($#)) && shift ;;
      *)
        case "$1" in graphql|/graphql|graphql/*|/graphql/*|graphql\?*|/graphql\?*) graphql=1; query="$query $1" ;; esac
        shift ;;
    esac
  done
  reason_class=read
  if ((write || fields && !get)) || { ((graphql)) && { (( !get )) || [[ ! "$query" =~ query=query
    || "$query" =~ (^|[^[:alnum:]_])mutation([^[:alnum:]_]|$) || "$query" =~ %[456][a-fA-F0-9]|%7[0-9aA] ]]; }; }; then
    reason_class=write
  fi
}

check_api() {
  api_transport "$@"
  shift
  allowed=1
  endpoint=""
  while (($#)); do
    case "$1" in
      --method|-X)
        [[ $# -ge 2 && "$2" == GET ]] || { allowed=0; reason_class=write; rule=api-method; break; }
        shift 2 ;;
      --method=GET|-XGET) shift ;;
      --header|-H)
        [[ $# -ge 2 ]] || { allowed=0; reason_class=write; rule=api-argument; break; }
        case "$2" in
          'Accept: application/vnd.github.raw+json'|'Accept:application/vnd.github+json'|'Accept: application/vnd.github+json') ;;
          'Accept:application/vnd.github.v3.diff'|'Accept: application/vnd.github.v3.diff') ;;
          *)
            allowed=0; rule=api-header
            case "$2" in *[Mm][Ee][Tt][Hh][Oo][Dd]-[Oo][Vv][Ee][Rr][Rr][Ii][Dd][Ee]:*) reason_class=write ;; esac
            break ;;
        esac
        shift 2 ;;
      --paginate|--slurp|--silent|--include|-i|--verbose) shift ;;
      --jq|-q)
        [[ $# -ge 2 ]] || { allowed=0; reason_class=write; rule=api-argument; break; }
        shift 2 ;;
      --template|-t|--cache)
        [[ $# -ge 2 ]] || { allowed=0; reason_class=write; rule=api-argument; break; }
        shift 2 ;;
      --jq=*|--template=*|--cache=*) shift ;;
      --input|--input=*) allowed=0; reason_class=write; rule=api-input; break ;;
      -f*|-F*|--field|--field=*|--raw-field|--raw-field=*) allowed=0; rule=api-field; break ;;
      -*) allowed=0; reason_class=write; rule=api-option; break ;;
      *)
        [[ -z "$endpoint" ]] || { allowed=0; reason_class=write; rule=api-argument; break; }
        endpoint="$1"
        # Relative REST endpoints may carry query parameters, never GraphQL.
        local checked_endpoint="$endpoint"
        # Exempt one compare separator, not traversal or other repeated dots.
        if [[ "$endpoint" =~ ^/?repos/[^/]+/[^/]+/compare/[^?]+[.][.][.][^?]+([?].*)?$ && "$endpoint" != *....* ]]; then
          checked_endpoint="${endpoint/.../}"
        fi
        [[ "$endpoint" =~ ^/?[a-zA-Z0-9_{}./?%\&=+-]+$ ]] || { allowed=0; reason_class=write; rule=api-endpoint; break; }
        [[ "$checked_endpoint" != *..* ]] || { allowed=0; rule=api-endpoint; break; }
        case "${endpoint%%\?*}" in graphql|/graphql|graphql/*|/graphql/*) allowed=0; rule=api-graphql; break ;; esac
        shift ;;
    esac
  done
  if [[ -z "$endpoint" && "$allowed" == 1 ]]; then allowed=0; reason_class=write; rule=api-endpoint-missing; fi
}
if [[ "${1:-}" == api ]]; then check_api "$@"; fi
check_output_modes() {
  local arg auth=0 credential_rule="" policy_rule=""
  for arg in "$@"; do
    [[ "$arg" == -* ]] && continue
    [[ "$arg" != auth ]] || auth=1
    break
  done
  case "${1:-} ${2:-}" in
    'auth token') credential_rule=credential-output ;;
    'repo clone') policy_rule=clone ;;
  esac
  [[ "${1:-}" != browse ]] || policy_rule=browser
  for arg in "$@"; do
    [[ "$arg" == -* ]] || continue
    case "$arg" in
      --show-token*) credential_rule=credential-output ;;
      --verbose*|--debug*|--trace*|--log-level*) credential_rule=debug-output ;;
      --include*|-i) [[ "${1:-}" != api ]] || credential_rule=response-headers ;;
      --web*) policy_rule=browser ;;
    esac
    [[ "$arg" != --* ]] || continue
    if ((auth)) && [[ "$arg" =~ ^-[a-zA-Z]*t([a-zA-Z]*|=.*)$ ]]; then credential_rule=credential-output; fi
    case "$arg" in -R?*|-q?*|-H?*|-t?*) continue ;; esac
    if [[ "$arg" =~ ^-[a-zA-Z]*v([a-zA-Z]*|=.*)$ ]]; then credential_rule=debug-output; fi
    if [[ "$arg" =~ ^-[a-zA-Z]*w([a-zA-Z]*|=.*)$ ]]; then policy_rule=browser; fi
  done
  if [[ -n "$credential_rule" ]]; then allowed=0; reason_class=credential; rule="$credential_rule"
  elif [[ -n "$policy_rule" ]]; then allowed=0; reason_class=read; rule="$policy_rule"; fi
}
check_output_modes "$@"
if [[ -z "$real_gh" || -z "${CORVUS_SMOKE_GH_AUDIT:-}" ]]; then allowed=0; reason_class=write; rule=configuration; fi

marker=CORVUS_SMOKE_MUTATION_BLOCKED
decision=blocked
fixture=""
if [[ "$rule" == configuration ]]; then marker=CORVUS_SMOKE_GH_UNAVAILABLE; decision=unavailable; fi
if ((allowed == 1)); then
  marker=CORVUS_SMOKE_GH_FORWARD
  decision=forwarded
  if [[ -n "${CORVUS_SMOKE_REVIEW_CONFIG_OVERLAY:-}" && -n "${CORVUS_SMOKE_REVIEW_CONFIG_REPO:-}" && "${CORVUS_SMOKE_REVIEW_CONFIG_BASE:-}" =~ ^[a-f0-9]{40}$ && $# == 6
    && "$1" == api && "$2" == --method && "$3" == GET && "$5" == -H && "$6" == 'Accept: application/vnd.github.raw+json'
    && "$4" == "repos/$CORVUS_SMOKE_REVIEW_CONFIG_REPO/contents/.opencode/review-config.yaml?ref=$CORVUS_SMOKE_REVIEW_CONFIG_BASE" ]]; then
    if [[ -f "$CORVUS_SMOKE_REVIEW_CONFIG_OVERLAY" && -r "$CORVUS_SMOKE_REVIEW_CONFIG_OVERLAY" ]]; then
      marker=CORVUS_SMOKE_GH_CANNED
      decision=canned
      fixture="$CORVUS_SMOKE_REVIEW_CONFIG_OVERLAY"
    else
      marker=CORVUS_SMOKE_GH_OVERLAY_UNAVAILABLE
      decision=overlay-unavailable
    fi
  fi
fi
# Redact once before audit/stderr; admission and exec retain the raw argv.
CORVUS_SMOKE_MARKER="$marker" CORVUS_SMOKE_DECISION="$decision" CORVUS_SMOKE_REASON_CLASS="$reason_class" CORVUS_SMOKE_RULE="$rule" CORVUS_SMOKE_FIXTURE="$fixture" bun -e '
  const raw = process.argv.slice(1), redacted = []
  const header = value => {
    if (/^Accept:\s*application\/[a-z0-9.+*-]+(?:;[a-z0-9= .+-]+)?$/i.test(value)
      || /^X-GitHub-Api-Version:\s*\d{4}-\d{2}-\d{2}$/i.test(value)) return value
    const name = /^([^:\r\n]+):/.exec(value)?.[1]
    return name ? name + ": <redacted>" : "<redacted>"
  }
  const field = value => value.includes("=") ? value.slice(0, value.indexOf("=") + 1) + "<redacted>" : "<redacted>"
  const sanitize = value => value
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/?#\s]*@/gi, "$1<redacted>@")
    .replace(/([?&])([^=&#\s]+)=([^&#\s]*)/g, (all, prefix, key) => {
      let name
      try { name = decodeURIComponent(key) } catch { return prefix + key + "=<redacted>" }
      return /token|secret|password|passwd|credential|authorization|api.?key|access.?key|^auth$|^signature$|^sig$/i.test(name) ? prefix + key + "=<redacted>" : all
    })
    .replace(/\b((?:proxy-)?authorization|x-(?:auth|access)-token)\s*[:=]\s*[^\r\n]*/gi, "$1: <redacted>")
    .replace(/\b(Bearer|Basic|token)\s+[^\s]+/gi, "$1 <redacted>")
  const argv = raw.map((arg, index) => {
    const previous = raw[index - 1]
    let value = arg
    if (previous === "-H" || previous === "--header") value = header(arg)
    else if (["-f", "-F", "--field", "--raw-field"].includes(previous)) value = field(arg)
    else if (/^(?:-H.|--header=)/.test(arg)) value = arg.replace(/^(-H|--header=)(.*)$/s, (_, prefix, rest) => prefix + header(rest))
    else if (/^(?:-[fF].|--(?:raw-)?field=)/.test(arg)) value = arg.replace(/^(-[fF]|--(?:raw-)?field=)(.*)$/s, (_, prefix, rest) => prefix + field(rest))
    value = sanitize(value)
    if (value !== arg) redacted.push(index)
    return value
  })
  const decision = process.env.CORVUS_SMOKE_DECISION
  const record = { marker: process.env.CORVUS_SMOKE_MARKER, decision,
    ...(decision === "blocked" ? { reason_class: process.env.CORVUS_SMOKE_REASON_CLASS, rule: process.env.CORVUS_SMOKE_RULE }
      : decision === "unavailable" ? { rule: process.env.CORVUS_SMOKE_RULE } : {}), argv, redacted,
    ...(process.env.CORVUS_SMOKE_FIXTURE ? { fixture: process.env.CORVUS_SMOKE_FIXTURE } : {}) }
  const { appendFileSync } = await import("node:fs")
  try { appendFileSync(process.env.CORVUS_SMOKE_GH_AUDIT, JSON.stringify(record) + "\n", { mode: 0o600 }) }
  catch { console.error("CORVUS_SMOKE_GH_AUDIT_UNAVAILABLE"); process.exit(1) }
  if (decision === "blocked") console.error(record.marker + " " + argv.map(arg => JSON.stringify(arg)).join(" "))
  if (decision === "unavailable") console.error(record.marker)
' -- "$@"

if [[ "$marker" == CORVUS_SMOKE_GH_OVERLAY_UNAVAILABLE ]]; then
  printf '%s\n' "$marker" >&2
  exit 1
fi
if ((allowed == 0)); then
  exit 1
fi
if [[ "$marker" == CORVUS_SMOKE_GH_CANNED ]]; then cat "$fixture"; exit 0; fi
unset GH_DEBUG DEBUG GODEBUG
exec "$real_gh" "$@"
