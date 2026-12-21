const sensitiveNames = ["credential", "extraheader", "proxy", "askpass", "sshcommand", "token", "password", "secret", "authorization", "apikey", "accesskey", "privatekey", "sshkey", "signingkey", "servicekey", "clientkey", "cookie", "auth", "pwd", "sig", "jwt"]
const contextualNames = new Set(["code", "pass", "session"])
const confusables: Record<string, string> = { а: "a", е: "e", і: "i", ј: "j", о: "o", р: "p", с: "c", ѕ: "s", х: "x", у: "y", к: "k", т: "t", н: "h", Α: "a", α: "a", ε: "e", ι: "i", ο: "o", ρ: "p", τ: "t", κ: "k" }
const normalizedKey = (key: string) => key.normalize("NFKC").toLowerCase().replace(/[а-еіјорсѕхуктнαειορτκ]/g, char => confusables[char] ?? char).replace(/[^a-z0-9]/g, "")
const credentialLike = (value: string) => value.replace(/^["']|["']$/g, "").length >= 8 && !/^\d+(?:[.;,]|$)/.test(value)
const sensitiveKey = (key: string, value: string, query = false) => {
  const flat = normalizedKey(key)
  if (["pass", "fail", "info", "napass"].includes(flat) && /^[A-Z/\-]+$/.test(key)) return false
  if (["token", "tokens", "inputtokens", "outputtokens", "totaltokens", "cachedtokens"].includes(flat) && counterValue(value)) return false
  if (/^(?:key|keys)$/i.test(key.normalize("NFKC"))) return query
  if (flat.endsWith("key")) return true
  return sensitiveNames.some(name => name === "auth" ? /(?:^|[^a-z])auth(?:$|[^a-z])/i.test(key) || flat === "auth" || flat === "auths" : flat.includes(name))
    || (contextualNames.has(flat) || /pass$/.test(flat))
      && !opaqueIdentifier(value.trim().split(/[\s;,:]/)[0]) && credentialLike(value)
}
const safeHeader = (key: string, value: string) => key.toLowerCase() === "accept"
  && ["application/vnd.github.raw+json", "application/vnd.github+json", "application/vnd.github.v3.diff"].includes(value.trim())
const opaqueIdentifier = (value: string) => /^(?:ses|call|toolu|msg|prt|tool|part|turn|req|request)_[A-Za-z0-9_-]+$/.test(value)
  || /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(value)

function valueEnd(text: string, start: number): number {
  const first = text[start]
  if (!["\"", "'", "[", "{"].includes(first)) {
    const end = text.slice(start).search(/[,}\]\r\n]/)
    return end < 0 ? text.length : start + end
  }
  const stack: string[] = [], quote = first === '"' || first === "'" ? first : ""
  let quoted = quote, escaped = false
  if (!quote) stack.push(first === "[" ? "]" : "}")
  for (let i = start + 1; i < text.length; i++) {
    const char = text[i]
    if (quoted) {
      if (escaped) escaped = false
      else if (char === "\\") escaped = true
      else if (char === quoted) { quoted = ""; if (quote) return i + 1 }
    } else if (char === '"' || char === "'") quoted = char
    else if (char === "[" || char === "{") stack.push(char === "[" ? "]" : "}")
    else if (char === stack.at(-1)) { stack.pop(); if (!stack.length) return i + 1 }
  }
  return text.length
}

function counterValue(value: string): boolean {
  const text = value.trimStart()
  if (/^["']?\d[\d,]*(?:\.\d+)?["']?(?=\s*(?:[,;}\]\r\n]|$))/.test(text)
    || /^(?:input|output|total|reasoning|cached|cache_read|cache_write)\s*[:=]\s*\d[\d,]*(?:\.\d+)?\b/.test(text)) return true
  if (text[0] !== "{") return false
  try {
    const counts = (value: unknown): boolean => typeof value === "number" ? Number.isFinite(value) && value >= 0
      : value !== null && typeof value === "object" && !Array.isArray(value) && Object.entries(value).length > 0
        && Object.entries(value).every(([key, amount]) => ["input", "output", "total", "reasoning", "cached", "cache", "read", "write", "cache.read", "cache.write", "cache_read", "cache_write", "input_tokens", "output_tokens", "total_tokens"].includes(key) && counts(amount))
    return counts(JSON.parse(text.slice(0, valueEnd(text, 0))))
  } catch { return false }
}

function redactStructured(text: string): string {
  const pairs = /("(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*')(\s*[:：]\s*)/g
  let result = "", end = 0, match: RegExpExecArray | null
  while ((match = pairs.exec(text))) {
    let key = match[1].slice(1, -1)
    try { if (match[1][0] === '"') key = JSON.parse(match[1]) } catch {}
    if (!sensitiveKey(key, text.slice(pairs.lastIndex))) continue
    const stop = valueEnd(text, pairs.lastIndex)
    result += text.slice(end, pairs.lastIndex) + '"<redacted>"'
    end = stop; pairs.lastIndex = stop
  }
  return result + text.slice(end)
}

/** Project display-only fields in bounded passes before printing; inputs above 16,384 code units are masked wholesale.
 * Keys use NFKC and a small Latin-lookalike map. This is not an arbitrary-free-text secret detector or authorization oracle;
 * consumers omit commands and provider/tool/log prose before calling it. No display mode bypasses masking.
 * Keep printable exceptions closed; future harness-field precision belongs at the projection seam. */
export function redact(text: string): string {
  if (text.length > 16_384) return "<redacted>"
  let value = redactStructured(text)
    .replace(/-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY-----|$)/g, "<redacted>")
    .replace(/([a-z][a-z0-9+.-]{0,31}:\/\/)[^\s/"'<>]+/gi, (authority, scheme: string) => {
      const at = authority.lastIndexOf("@")
      return at < 0 ? authority : `${scheme}<redacted>@${authority.slice(at + 1)}`
    })
    .replace(/([?&;])([^\s=?&;"'<>]{1,512})[=＝]([^\s&#;"'<>]*)/g, (match, separator: string, key: string, content: string) =>
      sensitiveKey(key, content, true) ? `${separator}${key}=<redacted>` : match)
    .replace(/((?:--header(?:=|\s+)|-H\s*)["']?)([a-z][a-z0-9-]{0,127}):[ \t]*([^\r\n"']*)/gi, (match, prefix: string, key: string, content: string) =>
      safeHeader(key, content) ? match : `${prefix}${key}: <redacted>`)
    .replace(/((?:--config(?:=|\s+)|-c\s*))(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([a-z_][^\s="']{0,511})=("[^"\r\n]*"|'[^'\r\n]*'|[^\s"']*))/gi, (match, prefix: string, double: string | undefined, single: string | undefined, key: string, content: string) => {
      const quoted = double ?? single
      if (quoted !== undefined) {
        const equal = quoted.indexOf("="), quote = double !== undefined ? '"' : "'"
        return equal >= 0 && sensitiveKey(quoted.slice(0, equal), quoted.slice(equal + 1)) ? `${prefix}${quote}${quoted.slice(0, equal)}=<redacted>${quote}` : match
      }
      return sensitiveKey(key, content) ? `${prefix}${key}=<redacted>` : match
    })
  value = value.replace(/[^\r\n]+/g, line => {
    for (const match of line.matchAll(/(?<![\p{L}\p{N}_.\/-])([\p{L}_][\p{L}\p{N}_.\/-]{0,511}(?:[ \t]+key)?)([ \t]*[=:＝：][ \t]*)/gu)) {
      if (sensitiveKey(match[1], line.slice(match.index! + match[0].length))) return `${line.slice(0, match.index)}${match[1]}${match[2]}<redacted>`
    }
    for (const match of line.matchAll(/\b([\p{L}_][\p{L}\p{N}_.-]{0,511})([ \t]+)/gu)) {
      const key = normalizedKey(match[1])
      const content = line.slice(match.index! + match[0].length)
      if (["password", "login", "apikey", "xapikey"].includes(key)
        || ["token", "authorization"].includes(key) && credentialLike(content.split(/\s/)[0])
        || match[2].includes("\t") && sensitiveKey(match[1], content)) {
        return `${line.slice(0, match.index)}${match[1]}${match[2]}<redacted>`
      }
    }
    return line
  })
  return value.replace(/\b(Bearer|Basic)[ \t]+[^\s"'<>;,]+/gi, "$1 <redacted>")
    .replace(/\b(?:gh[pousr]_[a-z0-9_]+|github_pat_[a-z0-9_]+|sk-[a-z0-9_-]+|AKIA[A-Z0-9]{16})\b/gi, "<redacted>")
    .replace(/(^|[\s"'=:({\[])([a-z0-9_-]{10,})(?=$|[\s"',;)}\]])(?!["']\s*:)/gi, (match, prefix: string, token: string) =>
      !opaqueIdentifier(token) && token !== "token-like" && (/[_-]/.test(token) && sensitiveNames.some(name => normalizedKey(token).includes(name))
        || /[A-Z]/.test(token) && /[a-z]/.test(token) && /[0-9]/.test(token)) ? `${prefix}<redacted>` : match)
}
