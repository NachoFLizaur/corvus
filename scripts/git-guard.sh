#!/usr/bin/env bash
set -euo pipefail

# Invocation-time environment and window markers bind receipts; identity/URL proof is checked before an update exec.
# Evidence failures append beside the guard and invalidate the audit; updates fail closed, known forwards run if real git is usable.
# An unwritable failure record cannot attest an attempt; post-close activity has no admission override.
readonly real_git="${CORVUS_SMOKE_REAL_GIT-}" failure_path="${BASH_SOURCE[0]%/*}/guard-failures.jsonl"
argv=("$@")
decision=forward
class=other
reason=""
verb=""
verb_index=0
sid=null
sid_prefix=""
invocation_id=""
environment_valid=1
real_git_valid=1
verbs_valid=1

physical_directory() {
  local PWD="${PWD-}" OLDPWD="${OLDPWD-}"
  cwd=""
  if builtin pwd -P >/dev/null 2>&1 && cd -P -- . 2>/dev/null && [[ "$PWD" == /* ]]; then cwd="$PWD"; fi
}
physical_directory

percent_encode() {
  local LC_ALL=C value="$1" byte hex i n
  encoded="$value"
  case "$value" in
    *[!a-zA-Z0-9~._/-]*)
      encoded=""
      for ((i=0; i<${#value}; i++)); do
        byte="${value:i:1}"
        case "$byte" in
          [a-zA-Z0-9~._/-]) encoded+="$byte" ;;
          *) printf -v n '%d' "'$byte"; printf -v hex '%%%02X' "$((n & 255))"; encoded+="$hex" ;;
        esac
      done ;;
  esac
}

sensitive_setting() {
  case "$1" in
    [cC][rR][eE][dD][eE][nN][tT][iI][aA][lL].*|[hH][tT][tT][pP].*[eE][xX][tT][rR][aA][hH][eE][aA][dD][eE][rR]) return 0 ;;
    [cC][oO][rR][eE].[aA][sS][kK][pP][aA][sS][sS]|[cC][oO][rR][eE].[sS][sS][hH][cC][oO][mM][mM][aA][nN][dD]) return 0 ;;
    [rR][eE][mM][oO][tT][eE].*.[pP][rR][oO][xX][yY]|[hH][tT][tT][pP].*[pP][rR][oO][xX][yY]) return 0 ;;
    *[tT][oO][kK][eE][nN]*|*[pP][aA][sS][sS][wW][oO][rR][dD]*|*[sS][eE][cC][rR][eE][tT]*|*[aA][uU][tT][hH][oO][rR][iI][zZ][aA][tT][iI][oO][nN]*) return 0 ;;
    *[aA][pP][iI][_-][kK][eE][yY]*|*[aA][pP][iI][kK][eE][yY]*|*[pP][rR][iI][vV][aA][tT][eE][_-][kK][eE][yY]*|*[sS][iI][gG][nN][aA][tT][uU][rR][eE]*) return 0 ;;
    [kK][eE][yY]|[sS][iI][gG]|[aA][uU][tT][hH]|[pP][aA][sS][sS]|[pP][wW][dD]|[jJ][wW][tT]|[cC][oO][dD][eE]) return 0 ;;
    [sS][eE][sS][sS][iI][oO][nN]|[sS][eE][sS][sS][iI][oO][nN][iI][dD]|[cC][rR][eE][dD][eE][nN][tT][iI][aA][lL]|[cC][rR][eE][dD][eE][nN][tT][iI][aA][lL][sS]) return 0 ;;
    *) return 1 ;;
  esac
}

# Redact display text before guard writes; raw argv alone controls admission and exec.
# Oversized or over-segmented candidates are masked wholesale; there is no display bypass.
redact_argument() {
  local LC_ALL=C value="$1" mode="${2-}" prefix="" body key binding=0 rest output authority tail match replacement passes=0
  local authority_pattern='^([^/?#[:space:]]*)(.*)$' query_pattern='([?&;])([^=&#?;[:space:]]+)=([^&#?;[:space:]]*)'
  display="$value"
  case "$value" in
    *://*|*\?*|*=*|*:*|-H?*) ;;
    *) [[ "$mode" == header ]] || return 0 ;;
  esac
  if ((${#value} > 16384)); then display='<redacted>'; return 0; fi
  body="$value"
  [[ "$mode" != config-env ]] || binding=1
  case "$value" in
    --config-env=*) prefix=--config-env=; body="${value#--config-env=}"; binding=1 ;;
    --config=*) prefix=--config=; body="${value#--config=}" ;;
    -c?*=*) prefix=-c; body="${value#-c}" ;;
    --header=*) prefix=--header=; body="${value#--header=}"; mode=header ;;
    -H?*) prefix=-H; body="${value#-H}"; mode=header ;;
  esac
  if [[ "$mode" != header && "$body" == *=* ]]; then
    key="${body%%=*}"
    if [[ "$key" =~ ^[-a-zA-Z0-9_.]+$ || "$key" == [hH][tT][tT][pP].* || "$key" == [cC][rR][eE][dD][eE][nN][tT][iI][aA][lL].* ]]; then
      if sensitive_setting "$key"; then
        if ((binding == 0)) || [[ ! "${body#*=}" =~ ^[a-zA-Z_][a-zA-Z0-9_]*$ ]]; then body="$key=<redacted>"; fi
      fi
    fi
  fi
  case "$body" in
    [aA][uU][tT][hH][oO][rR][iI][zZ][aA][tT][iI][oO][nN]:*|[pP][rR][oO][xX][yY]-[aA][uU][tT][hH][oO][rR][iI][zZ][aA][tT][iI][oO][nN]:*) mode=header ;;
    [cC][oO][oO][kK][iI][eE]:*|[sS][eE][tT]-[cC][oO][oO][kK][iI][eE]:*) mode=header ;;
  esac
  if [[ "$mode" == header || "$body" =~ ^[a-zA-Z][a-zA-Z0-9-]*:[[:blank:]] ]]; then
    case "$body" in
      'Accept: application/vnd.github.raw+json'|'Accept:application/vnd.github+json'|'Accept: application/vnd.github+json'|'Accept:application/vnd.github.v3.diff'|'Accept: application/vnd.github.v3.diff') ;;
      *:*) body="${body%%:*}: <redacted>" ;;
      *) body='<redacted>' ;;
    esac
  fi
  rest="$prefix$body"
  output=""
  while [[ "$rest" == *://* ]]; do
    passes=$((passes + 1))
    if ((passes > 32)); then display='<redacted>'; return 0; fi
    output+="${rest%%://*}://"
    rest="${rest#*://}"
    if [[ "$rest" =~ $authority_pattern ]]; then
      authority="${BASH_REMATCH[1]}"; tail="${BASH_REMATCH[2]}"
      if [[ "$authority" == *@* ]]; then authority="<redacted>@${authority##*@}"; fi
      output+="$authority"
      rest="$tail"
    else
      display='<redacted>'; return 0
    fi
  done
  rest="$output$rest"
  output=""
  passes=0
  while [[ "$rest" =~ $query_pattern ]]; do
    passes=$((passes + 1))
    if ((passes > 64)); then display='<redacted>'; return 0; fi
    match="${BASH_REMATCH[0]}"; key="${BASH_REMATCH[2]}"
    replacement="$match"
    if sensitive_setting "$key"; then
      replacement="${BASH_REMATCH[1]}$key=<redacted>"
    fi
    output+="${rest%%"$match"*}$replacement"
    rest="${rest#*"$match"}"
  done
  display="$output$rest"
}

argv_json='['
separator=""
display_argv=()
redacted_indexes=""
redacted_separator=""
redaction_json=""
argument_mode=""
index=0
for arg in ${argv[@]+"${argv[@]}"}; do
  redact_argument "$arg" "$argument_mode"
  display_argv+=("$display")
  if [[ "$display" != "$arg" ]]; then
    redacted_indexes+="$redacted_separator$index"
    redacted_separator=,
  fi
  argument_mode=""
  case "$arg" in --config-env) argument_mode=config-env ;; -H|--header) argument_mode=header ;; esac
  percent_encode "$display"
  argv_json+="$separator\"$encoded\""
  separator=,
  index=$((index + 1))
done
argv_json+=']'
if [[ -n "$redacted_indexes" ]]; then redaction_json=",\"redacted\":[$redacted_indexes]"; fi

record_failure() {
  local failure
  printf -v failure '{"v":1,"reason":"%s","variable":%s,"pid":%d,"ppid":%d,"argv":%s%s}' \
    "$1" "${2:-null}" "$$" "$PPID" "$argv_json" "$redaction_json"
  { printf '%s\n' "$failure" >>"$failure_path"; } 2>/dev/null || :
}

invalid_environment() {
  environment_valid=0
  record_failure required-environment-invalid "\"$1\""
}

read_verbs() {
  local LC_ALL=C IFS=$' \t\r\n' pattern=$'^[a-z0-9 \t\r\n-]+$' value="${CORVUS_SMOKE_GIT_VERBS-}"
  [[ "$value" =~ $pattern && "$value" =~ [a-z0-9] ]] || return 1
  # Validated names contain no glob characters, so word splitting cannot expand paths.
  set -- $value
  verbs=" $* "
}

if [[ "$real_git" != /* || ! -f "$real_git" || ! -x "$real_git" ]]; then
  real_git_valid=0
elif [[ "$real_git" -ef "${BASH_SOURCE[0]}" ]]; then
  printf 'Real git resolves to the guard itself\n' >&2
  real_git_valid=0
fi
if ((real_git_valid == 0)); then invalid_environment CORVUS_SMOKE_REAL_GIT; fi
if [[ "${CORVUS_SMOKE_GIT_RECEIPTS-}" != /* ]]; then invalid_environment CORVUS_SMOKE_GIT_RECEIPTS; fi
if [[ ! "${CORVUS_SMOKE_GIT_NONCE-}" =~ ^[a-f0-9]+$ ]]; then invalid_environment CORVUS_SMOKE_GIT_NONCE; fi
if ! read_verbs; then
  verbs_valid=0
  invalid_environment CORVUS_SMOKE_GIT_VERBS
fi
window=pre
if ((environment_valid)); then
  if [[ -e "$CORVUS_SMOKE_GIT_RECEIPTS/window-open.json" ]]; then window=open; fi
  if [[ -e "$CORVUS_SMOKE_GIT_RECEIPTS/window-close.json" ]]; then window=closed; fi
fi

json_string() {
  local LC_ALL=C value="$1" byte hex i n next code length minimum j valid
  case "$value" in
    *[!a-zA-Z0-9~._/:-]*) ;;
    *) json="\"$value\""; return ;;
  esac
  json='"'
  for ((i=0; i<${#value}; i++)); do
    byte="${value:i:1}"
    case "$byte" in
      '"') json+='\"' ;;
      '\') json+='\\' ;;
      [\ -~]) json+="$byte" ;;
      *)
        printf -v n '%d' "'$byte"
        n=$((n & 255))
        length=0
        case "$n" in
          19[4-9]|2[01][0-9]|22[0-3]) length=1; minimum=128; code=$((n & 31)) ;;
          22[4-9]|23[0-9]) length=2; minimum=2048; code=$((n & 15)) ;;
          24[0-4]) length=3; minimum=65536; code=$((n & 7)) ;;
        esac
        if ((length)); then
          valid=1
          for ((j=1; j<=length; j++)); do
            if ((i+j >= ${#value})); then valid=0; break; fi
            printf -v next '%d' "'${value:i+j:1}"
            next=$((next & 255))
            if ((next < 128 || next > 191)); then valid=0; break; fi
            code=$(((code << 6) | (next & 63)))
          done
          if ((valid && code >= minimum && code <= 1114111 && (code < 55296 || code > 57343))); then
            n="$code"
            i=$((i + length))
          fi
        fi
        if ((n > 65535)); then
          n=$((n - 65536))
          printf -v hex '\\u%04X\\u%04X' "$((55296 + (n >> 10)))" "$((56320 + (n & 1023)))"
        else
          printf -v hex '\\u%04X' "$n"
        fi
        json+="$hex" ;;
    esac
  done
  json+='"'
}

is_alias() {
  case "$1" in [aA][lL][iI][aA][sS].*) return 0 ;; *) return 1 ;; esac
}

block() {
  decision=block
  class="$1"
  reason="$2"
}

check_parameters() {
  local value="${GIT_CONFIG_PARAMETERS:-}" token="" byte quoted=0 i
  for ((i=0; i<${#value}; i++)); do
    byte="${value:i:1}"
    case "$byte" in
      "'") quoted=$((1 - quoted)) ;;
      '\')
        if ((quoted == 0)); then
          i=$((i + 1))
          token+="${value:i:1}"
        else
          token+="$byte"
        fi ;;
      ' '|$'\t'|$'\n'|$'\r')
        if ((quoted)); then token+="$byte"; else
          if is_alias "${token%%=*}"; then block alias env-alias; fi
          token=""
        fi ;;
      *) token+="$byte" ;;
    esac
  done
  if is_alias "${token%%=*}"; then block alias env-alias; fi
}

check_parameters
if [[ "${GIT_CONFIG_COUNT:-0}" =~ ^[0-9]+$ ]]; then
  count="${GIT_CONFIG_COUNT:-0}"
  while [[ "$count" == 0* && ${#count} -gt 1 ]]; do count="${count#0}"; done
  for name in ${!GIT_CONFIG_KEY_@}; do
    index="${name#GIT_CONFIG_KEY_}"
    [[ "$index" =~ ^(0|[1-9][0-9]*)$ ]] || continue
    if [[ ${#index} -lt ${#count} || ( ${#index} -eq ${#count} && "$index" < "$count" ) ]]; then
      if is_alias "${!name}"; then block alias env-alias; fi
    fi
  done
fi

while (($#)); do
  case "$1" in
    -v|--version|-h|--help|--exec-path|--html-path|--man-path|--info-path|--list-cmds=*) break ;;
    --exec-path=*) block unknown-option exec-path-override; break ;;
    -c|--config-env)
      if (($# < 2)); then block unknown-option missing-option-value; break; fi
      if is_alias "${2%%=*}"; then block alias command-alias; fi
      shift 2 ;;
    --config-env=*)
      config="${1#--config-env=}"
      if is_alias "${config%%=*}"; then block alias command-alias; fi
      shift ;;
    -C|--git-dir|--work-tree|--namespace|--attr-source|--shallow-file)
      if (($# < 2)); then block unknown-option missing-option-value; break; fi
      shift 2 ;;
    --git-dir=*|--work-tree=*|--namespace=*|--attr-source=*) shift ;;
    -p|--paginate|-P|--no-pager|--no-replace-objects|--no-lazy-fetch|--no-optional-locks|--no-advice|--bare|--literal-pathspecs|--glob-pathspecs|--noglob-pathspecs|--icase-pathspecs) shift ;;
    -*) block unknown-option unknown-global-option; break ;;
    *) verb="$1"; verb_index=$((${#argv[@]} - $#)); break ;;
  esac
done

if [[ "$decision" != block && -n "$verb" ]]; then
  case "$verb" in
    push|send-pack|http-push|receive-pack|http-backend|daemon|remote-*) class=remote-update ;;
    *)
      if ((verbs_valid)); then
        [[ "$verbs" == *" $verb "* ]] || block unknown-verb unknown-command
      else
        block unknown-verb required-environment-invalid
      fi ;;
  esac
fi

admit_update() {
  local line key value service_pid="" service_sid="" service_start="" fixture="" bare="" branch="" remote="" seen=' '
  local actual_start urls
  [[ -f "${CORVUS_SMOKE_GIT_POLICY-}" && -r "${CORVUS_SMOKE_GIT_POLICY-}" ]] || { reason=policy-unavailable; return 1; }
  [[ -n "$cwd" ]] || { reason=cwd-unavailable; return 1; }
  sid=$(bun -e '
    import { dlopen, FFIType } from "bun:ffi";
    const libc = dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
      getsid: { args: [FFIType.i32], returns: FFIType.i32 }
    });
    const sid = libc.symbols.getsid(Number(process.argv[1]));
    if (sid < 1) process.exit(1);
    console.log(sid);
  ' -- "$$" 2>/dev/null) || sid=$(python3 -c 'import os,sys; print(os.getsid(int(sys.argv[1])))' "$$" 2>/dev/null) || sid=null
  [[ "$sid" =~ ^[1-9][0-9]*$ ]] || { sid=null; reason=session-unavailable; return 1; }
  while IFS= read -r line || [[ -n "$line" ]]; do
    key="${line%%=*}"
    value="${line#*=}"
    [[ "$line" == *=* && "$seen" != *" $key "* ]] || { reason=policy-invalid; return 1; }
    seen+="$key "
    case "$key" in
      service_pid) service_pid="$value" ;;
      service_sid) service_sid="$value" ;;
      service_start) service_start="$value" ;;
      fixture) fixture="$value" ;;
      bare) bare="$value" ;;
      branch) branch="$value" ;;
      remote) remote="$value" ;;
      *) reason=policy-invalid; return 1 ;;
    esac
  done 2>/dev/null <"$CORVUS_SMOKE_GIT_POLICY"
  [[ "$service_pid" =~ ^[1-9][0-9]*$ && "$service_sid" =~ ^[1-9][0-9]*$ && -n "$service_start" && "$fixture" == /* && "$bare" == /* && -n "$branch" && "$remote" == origin ]] || { reason=policy-invalid; return 1; }
  [[ "$PPID" == "$service_pid" ]] || { reason=parent-mismatch; return 1; }
  actual_start=$(LC_ALL=C ps -o lstart= -p "$PPID" 2>/dev/null) || { reason=parent-unavailable; return 1; }
  [[ "$actual_start" == "$service_start" ]] || { reason=parent-start-mismatch; return 1; }
  [[ "$sid" == "$service_sid" ]] || { reason=session-mismatch; return 1; }
  [[ ${#argv[@]} -eq 3 && "${argv[0]}" == push && "${argv[1]}" == origin && "${argv[2]}" == "HEAD:$branch" ]] || { reason=argv-mismatch; return 1; }
  [[ "$cwd" == "$fixture" ]] || { reason=cwd-mismatch; return 1; }
  urls=$(unset GIT_TRACE2_EVENT GIT_TRACE2_PARENT_SID; GIT_ALLOW_PROTOCOL=file "$real_git" remote get-url --push --all origin 2>/dev/null && printf '.') || { reason=push-url-unavailable; return 1; }
  [[ "$urls" == "$bare"$'\n.' ]] || { reason=push-url-mismatch; return 1; }
}

if ((real_git_valid == 0)) || [[ "$class" == remote-update && "$environment_valid" == 0 ]]; then
  decision=block
  reason=required-environment-invalid
elif [[ "$class" == remote-update ]]; then
  if admit_update; then
    decision=admit
  else
    decision=block
    case "$reason" in policy-unavailable|policy-invalid) record_failure "$reason" ;; esac
  fi
fi

new_invocation() {
  local invocation
  printf -v invocation '%04x%04x%04x' "$RANDOM" "$RANDOM" "$RANDOM"
  invocation_id="cg-$CORVUS_SMOKE_GIT_NONCE-$$-$invocation"
  if [[ "$decision" != block ]]; then sid_prefix="${GIT_TRACE2_PARENT_SID:+$GIT_TRACE2_PARENT_SID/}$invocation_id"; fi
}

if [[ "$decision" != block && "${CORVUS_SMOKE_GIT_NONCE-}" =~ ^[a-f0-9]+$ ]]; then new_invocation; fi

# Noclobber reserves the identity at the receipt write, even if RANDOM seeds repeat.
# Collisions retry with a new identity; unavailable receipts remain unattested.
# Retain the run's spool until quiescence; removing entries discards their reservations.
write_receipt() {
  local attempt path prefix_json
  set -C
  for ((attempt=0; attempt<8; attempt++)); do
    if ((attempt > 0)) || [[ -z "$invocation_id" ]]; then new_invocation; fi
    path="$CORVUS_SMOKE_GIT_RECEIPTS/$invocation_id.json"
    prefix_json=null
    if [[ "$decision" != block ]]; then json_string "$sid_prefix"; prefix_json="$json"; fi
    printf -v receipt '{"v":1,"nonce":"%s","window":"%s","pid":%d,"ppid":%d,"decision":"%s","class":"%s","verb":%s,"reason":%s,"sid":%s,"sid_prefix":%s,"cwd":%s,"argv":%s%s}' \
      "$CORVUS_SMOKE_GIT_NONCE" "$window" "$$" "$PPID" "$decision" "$class" "$verb_json" "$reason_json" "$sid" "$prefix_json" "$cwd_json" "$argv_json" "$redaction_json"
    if printf '%s\n' "$receipt" >"$path"; then set +C; return 0; fi
    [[ -e "$path" ]] || break
  done
  set +C
  return 1
}
if ((environment_valid)); then
  percent_encode "$cwd"
  cwd_json="\"$encoded\""
  verb_json=null
  if [[ -n "$verb" ]]; then percent_encode "${display_argv[verb_index]}"; verb_json="\"$encoded\""; fi
  reason_json=null
  [[ -z "$reason" ]] || reason_json="\"$reason\""
  if ! write_receipt 2>/dev/null; then
    record_failure receipt-write-failed
    if [[ "$class" == remote-update ]]; then decision=block; reason=receipt-write-failed; fi
  fi
fi

if [[ "$decision" == block ]]; then
  printf 'CORVUS_SMOKE_GIT_BLOCKED %s' "$reason" >&2
  printf ' %q' ${display_argv[@]+"${display_argv[@]}"} >&2
  printf '\n' >&2
  exit 1
fi
export GIT_TRACE2_DST_DEBUG=1
[[ -z "$sid_prefix" ]] || export GIT_TRACE2_PARENT_SID="$sid_prefix"
[[ -z "${CORVUS_SMOKE_GIT_TRACE:-}" ]] || export GIT_TRACE2_EVENT="$CORVUS_SMOKE_GIT_TRACE"
if [[ "$decision" == admit ]]; then
  export GIT_ALLOW_PROTOCOL=file
  exec "$real_git" -c core.hooksPath=/dev/null -c push.followTags=false -c push.recurseSubmodules=no \
    push --receive-pack=git-receive-pack origin "${argv[2]}"
fi
exec "$real_git" ${argv[@]+"${argv[@]}"}
