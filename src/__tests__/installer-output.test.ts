import { describe, expect, test } from "bun:test"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"

const moduleUrl = pathToFileURL(resolve(import.meta.dir, "../../bin/output.mjs")).href
const { createOutput, lineColumn, message, parseFailure, quote, removalHint, shellWord } = await import(moduleUrl)

describe("installer output", () => {
  test("quotes controls, Unicode and lone surrogates as printable ASCII", () => {
    const value = '"\\\n\r\t\x00\x1b]0;title\x07\x85\x7f\u202e\u2028\u2029\ud800\udfffé😀'
    const encoded = quote(value)
    expect(encoded).toMatch(/^[\x20-\x7e]*$/)
    expect(JSON.parse(encoded)).toBe(value)
    expect(encoded).toContain("\\u0085")
    expect(encoded).toContain("\\u007f")
    expect(encoded).toContain("\\u202e")
    expect(encoded).toContain("\\ud800")
    expect(encoded).toContain("\\ud83d\\ude00")
    expect(message`File ${value} has ${[value]}.`).toBe(`File ${encoded} has ${quote([value])}.`)
  })

  test("shell-quotes printable paths as one word and declines non-printable paths", () => {
    expect(shellWord("a b'c\";$HOME")).toBe("'a b'\"'\"'c\";$HOME'")
    expect(removalHint("a b'c")).toBe("rm -rf -- 'a b'\"'\"'c'")
    for (const char of ["\n", "\x1b", "\x85", "\x7f", "\u202e", "\u2028", "é"]) {
      expect(shellWord(`path${char}`)).toBeNull()
      expect(removalHint(`path${char}`)).toBe(`Remove ${quote(`path${char}`)} manually.`)
    }
  })

  test("uses nonrecursive removal hints for files and links while retaining directory and manual hints", () => {
    for (const kind of ["file", "link", "directory"]) {
      expect(removalHint("a b'c", kind)).toBe(`rm ${kind === "directory" ? "-rf " : ""}-- 'a b'"'"'c'`)
      expect(removalHint("path\x1b", kind)).toBe('Remove "path\\u001b" manually.')
    }
    expect(removalHint("directory")).toBe("rm -rf -- 'directory'")
  })

  test.each(["\n", "\r\n", "\r"])("locates parse failures across %j line endings without parser text", (eol) => {
    const text = `first${eol}second${eol}!`
    expect(lineColumn(text, text.length - 1)).toEqual({ line: 3, column: 1 })
    expect(lineColumn(text, text.indexOf("second") + 3)).toEqual({ line: 2, column: 4 })
    expect(parseFailure("config\x1b.json", text, text.length - 1)).toBe('Failed to parse "config\\u001b.json" at line 3, column 1.')
    expect(parseFailure("config.json", text)).toBe('Failed to parse "config.json".')
    expect(lineColumn(text, -1)).toBeNull()
    expect(lineColumn(text, text.length + 1)).toBeNull()
  })

  test("preserves levels and streams without a terminal and limits color to terminals", () => {
    const stdout: string[] = []
    const stderr: string[] = []
    const out = { isTTY: false, write: (text: string) => stdout.push(text) }
    const error = { isTTY: false, write: (text: string) => stderr.push(text) }
    const output = createOutput({ stdout: out, stderr: error })
    output.info("note")
    output.ok("saved")
    output.warn("retained")
    output.error("refused")
    output.result("warn", "Still configured.")
    output.result("ok", "Complete.")
    expect(stdout.join("")).toBe("[info]  note\n[ok]    saved\n[warn]  retained\n\n[warn]  Still configured.\n\n[ok]    Complete.\n")
    expect(stderr.join("")).toBe("[error] refused\n")
    out.isTTY = true
    const terminal = createOutput({ stdout: out, stderr: error })
    terminal.result("warn", "Retained.")
    terminal.error("refused again")
    expect(stdout.at(-1)).toBe("\n\x1b[0;33m\x1b[1m[warn]\x1b[0m  Retained.\n")
    expect(stderr.at(-1)).toBe("[error] refused again\n")
    createOutput({ stdout: out, stderr: error, color: false }).ok("plain")
    expect(stdout.at(-1)).toBe("[ok]    plain\n")
  })
})
