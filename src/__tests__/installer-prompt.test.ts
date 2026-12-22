import { describe, expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"

type Consent = { confirmed: boolean; reason: "forced" | "answered" | "unanswered" }
type Terminal = PassThrough & { isTTY?: boolean }
interface PromptModule {
  confirm(question: string, options: { input: Terminal; output: Terminal; force?: boolean }): Promise<Consent>
}
const moduleUrl = pathToFileURL(resolve(import.meta.dir, "../../bin/prompt.mjs")).href
const { confirm } = await import(moduleUrl) as PromptModule
const streams = (inputTTY = false, outputTTY = false): { input: Terminal; output: Terminal } => {
  const input: Terminal = new PassThrough()
  const output: Terminal = new PassThrough()
  input.isTTY = inputTTY
  output.isTTY = outputTTY
  return { input, output }
}

describe("installer confirmations", () => {
  test.each(["y\n", "YES\n", "yes", "y\r\n", "n\n", "no", "\n", " yes\n"])("accepts an answered input line %j", async answer => {
    const io = streams()
    const result = confirm("Continue?", io)
    io.input.end(answer)
    expect(await result).toEqual({ confirmed: /^y(es)?(?:\r?\n)?$/i.test(answer), reason: "answered" })
    expect(io.output.read()?.toString()).toBe("  Continue? [y/N] ")
    expect(io.input.listenerCount("data")).toBe(0)
  })

  test("refuses input that ends without an answer", async () => {
    const io = streams()
    const result = confirm("Continue?", io)
    io.input.end()
    expect(await result).toEqual({ confirmed: false, reason: "unanswered" })
    expect(io.input.listenerCount("data")).toBe(0)
  })

  test("refuses an already ended input", async () => {
    const io = streams()
    io.input.resume()
    const ended = new Promise<void>(resolve => io.input.once("end", resolve))
    io.input.end()
    await ended
    expect(await confirm("Continue?", io)).toEqual({ confirmed: false, reason: "unanswered" })
    expect(io.output.read()).toBe(null)
  })

  test("force answers the confirmation without consuming input", async () => {
    const io = streams()
    io.input.write("no\n")
    expect(await confirm("Continue?", { ...io, force: true })).toEqual({ confirmed: true, reason: "forced" })
    expect(io.input.read()?.toString()).toBe("no\n")
    expect(io.output.read()).toBe(null)
    io.input.end()
  })

  test("an interrupt key on a terminal ends the question unanswered", async () => {
    const io = streams(true, true)
    const result = confirm("Continue?", io)
    io.input.write("\x03")
    expect(await result).toEqual({ confirmed: false, reason: "unanswered" })
    io.input.end()
  })
})
