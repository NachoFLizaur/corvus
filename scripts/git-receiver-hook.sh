#!/usr/bin/env bash

json_string() {
  local LC_ALL=C value="$1" byte n hex i j next length minimum code valid
  json='"'
  for ((i=0; i<${#value}; i++)); do
    byte="${value:i:1}"
    case "$byte" in
      '"') json+='\"' ;;
      '\') json+='\\' ;;
      [\ -~]) json+="$byte" ;;
      *)
        printf -v n '%d' "'$byte"
        n=$((n & 255)); length=0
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
            n="$code"; i=$((i + length))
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

valid_ref() {
  local LC_ALL=C pattern='^(HEAD|refs/[^[:space:][:cntrl:]:?]+)$'
  [[ "$1" =~ $pattern ]]
}

# Check protocol fields before encoding; unstructured text becomes <redacted>.
# Redacted identities cannot authorize a transaction; all input text uses this encoder.
json_field() {
  local LC_ALL=C kind="$1" value="$2"
  case "$kind" in
    id)
      case "$value" in
        ref:*) valid_ref "${value#ref:}" || value='<redacted>' ;;
        *)
          case "${#value}" in
            40|64) [[ "$value" != *[!a-fA-F0-9]* ]] || value='<redacted>' ;;
            *) value='<redacted>' ;;
          esac ;;
      esac ;;
    ref) valid_ref "$value" || value='<redacted>' ;;
    sid) [[ "$value" =~ ^[a-zA-Z0-9_./-]*$ ]] || value='<redacted>' ;;
    state) case "$value" in prepared|committed|aborted) ;; *) value='<redacted>' ;; esac ;;
    *) value='<redacted>' ;;
  esac
  safe="$value"
  json_string "$value"
}

updates='['
separator=''
while IFS=' ' read -r old new ref || [[ -n "$old$new$ref" ]]; do
  json_field id "$old"; old_json="$json"
  json_field id "$new"; new_json="$json"
  json_field ref "$ref"
  updates+="$separator{\"old\":$old_json,\"new\":$new_json,\"ref\":$json}"
  separator=,
done
updates+=']'
json_field state "${1-}"; state="$json"; event="$safe"
json_field sid "${GIT_TRACE2_PARENT_SID-}"
log_path="${BASH_SOURCE[0]%/*}/../receiver.jsonl"
# Setup transactions may create a missing log; existing leaves must be regular, never links.
# Read the leaf just before append: prepared fails closed, later failures only report.
# Concurrent leaf replacement after the check is outside this proof.
if [[ ! -L "$log_path" && ( ! -e "$log_path" || -f "$log_path" ) ]] && {
  printf '{"v":1,"hook":"reference-transaction","state":%s,"updates":%s,"parent_sid":%s,"pid":%d,"ppid":%d}\n' \
    "$state" "$updates" "$json" "$$" "$PPID" >>"$log_path"
} 2>/dev/null; then
  exit 0
fi
printf 'CORVUS_SMOKE_RECEIVER_WRITE_FAILED %s\n' "$event" >&2
[[ "$event" != prepared ]] || exit 1
exit 0
