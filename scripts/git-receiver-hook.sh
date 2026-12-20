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

updates='['
separator=''
while IFS=' ' read -r old new ref || [[ -n "$old$new$ref" ]]; do
  json_string "$old"; old_json="$json"
  json_string "$new"; new_json="$json"
  json_string "$ref"
  updates+="$separator{\"old\":$old_json,\"new\":$new_json,\"ref\":$json}"
  separator=,
done
updates+=']'
json_string "${1-}"; state="$json"
json_string "${GIT_TRACE2_PARENT_SID-}"
printf '{"v":1,"hook":"reference-transaction","state":%s,"updates":%s,"parent_sid":%s,"pid":%d,"ppid":%d}\n' \
  "$state" "$updates" "$json" "$$" "$PPID" >>"${0%/*}/../receiver.jsonl" || :
exit 0
