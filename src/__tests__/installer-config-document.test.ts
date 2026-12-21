import { describe, expect, test } from "bun:test"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import jsonc from "jsonc-parser"

type Span = { offset: number; length: number }
type Entry = { index: number; form: "string" | "object" | "tuple" | "other"; spec?: string; span: Span; packageSpan?: Span }
type Token = { kind: "env" | "file"; raw: string; offset: number; site: "plugins" | "plugin" | "property-name" | "other"; quoted: boolean; index?: number }
type Refusal = Span & { code: string }
type Certainty = "resolved" | "environment-dependent" | "unresolved"
interface Document {
  text?: string | null
  status: "absent" | "empty" | "refused" | "unresolved" | "editable"
  refusal?: Refusal
  tokens: Token[]
  certainty: Certainty
  bom: boolean
  eol: string
  topLevelKeys: string[]
  plugins: { present: boolean; entries: Entry[]; hasComments?: boolean }
  legacy: { present: boolean; entries: Entry[] }
}
type Operation = { type: "append" | "replace" | "remove" | "drop"; index?: number; spec?: string }
interface ConfigModule {
  readDocument(text: string | null, options?: { env?: Record<string, string | undefined> }): Document
  planEdit(doc: Document, ops: Operation[], options?: { env?: Record<string, string | undefined> }): { text?: string; certainty?: Certainty; refused?: Refusal }
}

const BIN = resolve(import.meta.dir, "../../bin")
const load = async <T>(name: string): Promise<T> => (await import(pathToFileURL(join(BIN, name)).href)) as T
const { readDocument, planEdit } = await load<ConfigModule>("config-document.mjs")
const append: Operation = { type: "append", spec: "corvus-ai@0.12.0" }
const parse = (text: string) => {
  const errors: jsonc.ParseError[] = []
  const result = jsonc.parse(text.replace(/^\uFEFF/, ""), errors, { allowTrailingComma: true })
  expect(errors).toEqual([])
  return result
}
const edit = (text: string | null, ops: Operation[], env: Record<string, string | undefined> = {}) => {
  const result = planEdit(readDocument(text, { env }), ops, { env })
  expect(result.refused).toBeUndefined()
  expect(typeof result.text).toBe("string")
  parse(result.text!)
  return result
}

describe("configuration documents", () => {
  test("distinguishes comments the native property carries from lookalikes and trivia outside it", () => {
    for (const [text, comments] of [
      ['{"plugins":[/* keep */"old"]}', true], ['{"plugins":["old"// keep\n]}', true],
      ['{"plugins" /* keep */:["old"]}', true], ['{"plugins": // keep\n["old"]}', true], ['{"plugins":/* keep */[]}', true],
      ['{/* outside */"plugins":["old"]}', false], ['{"plugins":["old"]/* outside */,"note":1}', false], ['{"plugins":["old"] // outside\n}', false],
      ['{"plugins":["/* not a comment */"]}', false], ['{"plugin" /* legacy */:["old"],"plugins":["old"]}', false],
      ['{"plugins":[{"package":"old","options":{"note":"// string"}}]}', false],
    ] as const) {
      const doc = readDocument(text)
      expect(doc.plugins.hasComments).toBe(comments)
      expect(doc.text).toBe(text)
    }
  })

  test("finds the real property without changing lookalikes in comments or strings", () => {
    const text = '{ /* "plugins": [] */ "note":"\\\"plugins\\\": []", "plugins":["old"] }'
    const doc = readDocument(text)
    expect(doc.status).toBe("editable")
    expect(doc.topLevelKeys).toEqual(["note", "plugins"])
    expect(doc.plugins.entries.map(({ spec }) => spec)).toEqual(["old"])
    expect(edit(text, [{ type: "replace", index: 0, spec: "new" }]).text).toBe(text.replace('["old"]', '["new"]'))
  })

  test("inserts a real property when only a comment mentions it", () => {
    const text = '{ /* "plugins": [] */ "note":1 }'
    const result = edit(text, [append])
    expect(result.text).toContain('/* "plugins": [] */')
    expect(parse(result.text!)).toEqual({ note: 1, plugins: [append.spec] })
  })

  test("accepts comments and trailing commas and preserves them on append", () => {
    const text = '{\n  // preferences\n  "plugins": ["other", /* keep */],\n  "note": 1,\n}\n'
    const result = edit(text, [append])
    expect(result.text).toBe(text.replace('"other",', '"other", "corvus-ai@0.12.0",'))
    expect(parse(result.text!)).toEqual({ plugins: ["other", append.spec], note: 1 })
  })

  test("preserves the byte order mark and absolute string spans", () => {
    const text = '\uFEFF{"plugins":["old"],"note":1}'
    const doc = readDocument(text)
    expect(doc.bom).toBe(true)
    expect(doc.plugins.entries[0]!.span).toEqual({ offset: text.indexOf('"old"'), length: 5 })
    expect(edit(text, [{ type: "replace", index: 0, spec: "new" }]).text).toBe(text.replace('"old"', '"new"'))
  })

  test("uses existing carriage return line endings for inserted lines", () => {
    const text = '{\r\n  "plugins": [\r\n    "other"\r\n  ],\r\n  "note": 1\r\n}\r\n'
    expect(readDocument(text).eol).toBe("\r\n")
    const result = edit(text, [append])
    expect(result.text).toBe(text.replace('"other"', '"other",\r\n    "corvus-ai@0.12.0"'))
    expect(result.text!.replaceAll("\r\n", "")).not.toContain("\n")
  })

  test("keeps lone carriage returns and mixed existing line endings byte-identical", () => {
    for (const eol of ["\r", "\r\n", "\n"]) {
      const text = `{${eol}  "plugins": [${eol}    "old"${eol}  ]${eol}}\n`
      expect(edit(text, [{ type: "replace", index: 0, spec: "new" }]).text).toBe(text.replace('"old"', '"new"'))
    }
  })

  test.each([null, "", " \t\r\n ", "\uFEFF", "\uFEFF \r\n"])("creates a verified object from absent or blank input %j", (text) => {
    expect(readDocument(text).status).toBe(text === null ? "absent" : "empty")
    const result = edit(text, [append])
    expect(parse(result.text!)).toEqual({ plugins: [append.spec] })
    expect(result.text!.startsWith("\uFEFF")).toBe(Boolean(text?.startsWith("\uFEFF")))
    if (text) expect(result.text!.endsWith(text.replace(/^\uFEFF/, ""))).toBe(true)
  })

  test.each([
    ["// comment\n /* another */", "comments-only"],
    ['{"plugins":[}', "malformed"],
    ['{"plugins":,"note":"{env:KEY}"}', "malformed"],
    ["/* unfinished", "malformed"],
    ["[]", "non-object-root"],
    ['["x"]', "non-object-root"],
    ['"text"', "non-object-root"],
    ["null", "non-object-root"],
    ['{"plugins":[],"plugins":[]}', "duplicate-plugins"],
    ['{"plugins":[],"\\u0070lugins":[]}', "duplicate-plugins"],
    ['{"plugins":{}}', "non-array-plugins"],
    ['{"plugins":null}', "non-array-plugins"],
    ["\u00a0", "malformed"],
  ])("refuses unsafe document shapes with a position-only diagnostic %s", (text, code) => {
    const doc = readDocument(text!)
    expect(doc.status).toBe("refused")
    expect(doc.refusal!.code).toBe(code!)
    expect(Object.keys(doc.refusal!).sort()).toEqual(["code", "length", "offset"])
    expect(Number.isInteger(doc.refusal!.offset)).toBe(true)
    expect(planEdit(doc, [append])).toEqual({ refused: doc.refusal })
  })

  test("does not put malformed file contents into refusal results", () => {
    const doc = readDocument('{"apiKey":SECRET_LOOKING_VALUE}')
    expect(JSON.stringify(doc)).not.toContain("SECRET_LOOKING_VALUE")
    expect(JSON.stringify(planEdit(doc, [append]))).not.toContain("SECRET_LOOKING_VALUE")
    const duplicate = '\uFEFF{"plugins":[],"plugins":[]}'
    expect(readDocument(duplicate).refusal).toEqual({ code: "duplicate-plugins", offset: duplicate.lastIndexOf('"plugins"'), length: 9 })
  })

  test("recognizes both entry forms and preserves nested options during replacement", () => {
    const text = '{"plugins":["other]plugin",{"package":"old","options":{"nested":[[1,2],"]"],"enabled":true}},["tuple",{}],17],"plugin":["legacy",["tuple-legacy",{"nested":[1]}],{"package":"ignored"}]}'
    const doc = readDocument(text)
    expect(doc.plugins.entries.map(({ form, spec }) => [form, spec])).toEqual([
      ["string", "other]plugin"], ["object", "old"], ["tuple", "tuple"], ["other", undefined],
    ])
    expect(doc.legacy.entries.map(({ form, spec }) => [form, spec])).toEqual([
      ["string", "legacy"], ["tuple", "tuple-legacy"], ["other", undefined],
    ])
    const packageSpan = doc.plugins.entries[1]!.packageSpan!
    expect(text.slice(packageSpan.offset, packageSpan.offset + packageSpan.length)).toBe('"old"')
    expect(edit(text, [{ type: "replace", index: 1, spec: "new" }]).text).toBe(text.replace('"old"', '"new"'))
  })

  test("updates only the effective package property in an object", () => {
    const text = '{"plugins":[{"package":"shadowed","options":{},"package":"old"}]}'
    expect(edit(text, [{ type: "replace", index: 0, spec: "new" }]).text).toBe(text.replace('"old"', '"new"'))
  })

  test("preserves all comments outside a removed element and takes exactly one comma", () => {
    const text = '{"plugins":[/*a*/"first"/*b*/,/*c*/"last"/*d*/],"note":1}'
    expect(edit(text, [{ type: "remove", index: 1 }]).text).toBe('{"plugins":[/*a*/"first"/*b*//*c*//*d*/],"note":1}')
    expect(edit(text, [{ type: "remove", index: 0 }]).text).toBe('{"plugins":[/*a*//*b*//*c*/"last"/*d*/],"note":1}')
  })

  test.each([
    ['{"plugins":["a","b"]}', 1, '{"plugins":["a"]}'],
    ['{"plugins":["a"]}', 0, '{"plugins":[]}'],
    ['{"plugins":[/*before*/"a"/*after*/,/*tail*/]}', 0, '{"plugins":[/*before*//*after*//*tail*/]}'],
    ['{"plugins":["a","b",]}', 1, '{"plugins":["a",]}'],
    ['{"plugins":["a","b","c"]}', 1, '{"plugins":["a","c"]}'],
  ] as const)("removes compact entries without corrupting delimiters %s", (text, index, expected) => {
    expect(edit(text, [{ type: "remove", index }]).text).toBe(expected)
  })

  test.each([
    ['{"plugins":[],/*keep*/"note":1}', '{/*keep*/"note":1}'],
    ['{"note":1,/*keep*/"plugins":[]}', '{"note":1/*keep*/}'],
    ['{/*before*/"plugins":[]/*after*/}', '{/*before*//*after*/}'],
    ['{"note":1,"plugins":[],}', '{"note":1,}'],
    ['{"note":1}', '{"note":1}'],
  ])("drops only the native property and its comma %s", (text, expected) => {
    expect(edit(text!, [{ type: "drop" }]).text).toBe(expected!)
  })

  test.each([
    ["the only property", '{\n  "plugins": []\n}\n', '{\n}\n'],
    ["the first property", '{\n  "plugins": [],\n  "note": 1\n}\n', '{\n  "note": 1\n}\n'],
    ["a middle property", '{\n  "note": 1,\n  "plugins": [],\n  "theme": "x"\n}\n', '{\n  "note": 1,\n  "theme": "x"\n}\n'],
    ["the last property", '{\n  "note": 1,\n  "plugins": []\n}\n', '{\n  "note": 1\n}\n'],
    ["the last property before a trailing comma", '{\n  "note": 1,\n  "plugins": [],\n}\n', '{\n  "note": 1,\n}\n'],
    ["a property spread over several lines", '{\n  "note": 1,\n  "plugins": [\n  ]\n}\n', '{\n  "note": 1\n}\n'],
    ["a property in a file with carriage returns", '{\r\n  "note": 1,\r\n  "plugins": [\r\n  ],\r\n  "theme": "x"\r\n}\r\n', '{\r\n  "note": 1,\r\n  "theme": "x"\r\n}\r\n'],
    ["a property after a byte-order mark", '\uFEFF{\n\t"plugins": [],\n\t"note": 1\n}\n', '\uFEFF{\n\t"note": 1\n}\n'],
    ["a property after a commented line", '{\n  "note": 1, // why\n  "plugins": []\n}\n', '{\n  "note": 1 // why\n}\n'],
    ["a property whose comma follows on the next line", '{\n  "plugins": []\n  , "note": 1\n}\n', '{\n   "note": 1\n}\n'],
  ])("dropping %s takes its own line and its comma and nothing else", (_name, text, expected) => {
    expect(edit(text, [{ type: "drop" }]).text).toBe(expected)
  })

  test.each([
    ["a comment before it on its line", '{\n  /* a */ "plugins": [],\n  "note": 1\n}\n', '{\n  /* a */ \n  "note": 1\n}\n'],
    ["a comment after its comma", '{\n  "plugins": [], // b\n  "note": 1\n}\n', '{\n   // b\n  "note": 1\n}\n'],
    ["a comment between its value and its comma", '{\n  "plugins": [] /* c */,\n  "note": 1\n}\n', '{\n   /* c */\n  "note": 1\n}\n'],
    ["another property", '{\n  "note": 1, "plugins": []\n}\n', '{\n  "note": 1 \n}\n'],
  ])("dropping a property that shares its line with %s leaves the line and every byte outside the property", (_name, text, expected) => {
    expect(edit(text, [{ type: "drop" }]).text).toBe(expected)
  })

  test("keeps legacy bytes, duplicate unrelated keys and their original order", () => {
    const text = '{"note":1,"plugin" : [ [ "legacy", {"x": [1,2]} ] ],"plugins":["old"],"note":2}'
    const result = edit(text, [{ type: "replace", index: 0, spec: "new" }, append, { type: "remove", index: 0 }])
    expect(result.text).toBe(text.replace('["old"]', '[ "corvus-ai@0.12.0"]'))
    expect(readDocument(result.text!).topLevelKeys).toEqual(["note", "plugin", "plugins", "note"])
    expect(readDocument('{"plugin":["old"],"plugin":[["effective",{}]]}').legacy.entries[0]!.spec).toBe("effective")
  })

  test("reports removal directives as unmodified string entries", () => {
    const text = '{"plugins":["-corvus","-*","corvus"],"plugin":["-other"]}'
    expect(readDocument(text).plugins.entries.map(({ spec }) => spec)).toEqual(["-corvus", "-*", "corvus"])
    expect(edit(text, [append]).text).toBe(text.replace('"corvus"]', '"corvus", "corvus-ai@0.12.0"]'))
  })

  test("uses sequential indexes and escapes replacement strings", () => {
    const text = '{"plugins":["a","b","c"]}'
    const spec = 'quote"slash\\line\n]'
    const result = edit(text, [{ type: "remove", index: 0 }, { type: "replace", index: 1, spec }, { type: "append", spec: "d" }])
    expect(parse(result.text!)).toEqual({ plugins: ["b", spec, "d"] })
    expect(edit('{}', [append, { type: "drop" }, append]).text).toBe('{"plugins": ["corvus-ai@0.12.0"]}')
  })

  test("refuses unsupported operations and replacements without changing source", () => {
    const doc = readDocument('{"plugins":[["tuple",{}],{"package":2}]}')
    for (const index of [0, 1]) expect(planEdit(doc, [{ type: "replace", index, spec: "new" }]).refused!.code).toBe("unsupported-entry")
    for (const index of [-1, 2, 0.5]) expect(planEdit(doc, [{ type: "remove", index }]).refused!.code).toBe("invalid-index")
    expect(planEdit(doc, [{ type: "append" }]).refused!.code).toBe("invalid-spec")
    expect(planEdit(doc, [{ type: "legacy" } as unknown as Operation]).refused!.code).toBe("invalid-operation")
    expect(planEdit(doc, [{ type: "append", spec: "new", key: "plugin" } as Operation]).refused!.code).toBe("invalid-operation")
    expect(planEdit({} as Document, []).refused!.code).toBe("invalid-document")
    expect(planEdit(doc, null as unknown as Operation[]).refused!.code).toBe("invalid-operation")
    expect(doc.text).toBe('{"plugins":[["tuple",{}],{"package":2}]}')
  })
})

describe("configuration substitutions", () => {
  for (const kind of ["env", "file"] as const) {
    const token = `{${kind}:SPEC}`
    for (const [text, site, index] of [
      [`{"plugins":["${token}"]}`, "plugins", 0],
      [`{"plugins":[{"package":"${token}","options":{}}]}`, "plugins", 0],
      [`{"plugin":["${token}"]}`, "plugin", 0],
      [`{"plugin":[["${token}",{}]]}`, "plugin", 0],
      [`{"${token}":[],"plugins":[]}`, "property-name", undefined],
      [`{"plugins":[{"package":"other","options":{"key":"${token}"}}]}`, "plugins", 0],
    ] as const) {
      test(`refuses editing ${kind} substitutions in ${site} fields ${text}`, () => {
        const env = { SPEC: "sensitive-package-value" }
        const doc = readDocument(text, { env })
        expect(doc.status).toBe("unresolved")
        expect(doc.certainty).toBe("unresolved")
        expect(doc.tokens).toEqual([{ kind, raw: token, offset: text.indexOf(token), site, quoted: true, ...(index === undefined ? {} : { index }) }])
        expect(planEdit(doc, [append], { env })).toEqual({ refused: { code: "substitution", offset: text.indexOf(token), length: token.length } })
        expect(JSON.stringify(doc)).not.toContain(env.SPEC)
      })
    }
  }

  test.each([
    '{"plugins":["other"],"note":"{env:KEY}"}',
    '{/* {env:KEY} */"plugins":["other"]}',
    '{"plugins":[// {env:KEY}\n"other"]}',
  ])("evaluates unrelated environment tokens without embedding their values %s", (text) => {
    const env = { KEY: "sensitive-provider-value" }
    const doc = readDocument(text, { env })
    expect(doc.status).toBe("editable")
    expect(doc.certainty).toBe("environment-dependent")
    expect(doc.tokens[0]!.site).toBe("other")
    const result = edit(text, [append], env)
    expect(result.certainty).toBe("environment-dependent")
    expect(result.text).toContain("{env:KEY}")
    expect(JSON.stringify({ doc, result })).not.toContain(env.KEY)
    expect(planEdit(doc, [append]).certainty).toBe("unresolved")
  })

  test("keeps raw edits possible when environment expansion injects later plugin operations", () => {
    const text = '{"plugins":["corvus-ai@0.12.0"],"note":"{env:REST}"}'
    const env = { REST: '", "plugins":["-corvus"], "note":"' }
    const doc = readDocument(text, { env })
    expect(doc.status).toBe("editable")
    expect(doc.certainty).toBe("unresolved")
    const result = edit(text, [{ type: "replace", index: 0, spec: "corvus-ai@0.13.0" }], env)
    expect(result.text).toBe(text.replace("0.12.0", "0.13.0"))
    expect(result.certainty).toBe("unresolved")
    expect(edit(text, [{ type: "remove", index: 0 }], env).certainty).toBe("unresolved")
    expect(JSON.stringify({ doc, result })).not.toContain(env.REST)
  })

  test.each([{}, { KEY: undefined }, { KEY: '"breaks-json' }, { KEY: '{file:secret}' }])("classifies supplied environment effects without resolving files %j", (env) => {
    const text = '{"plugins":[],"note":"{env:KEY}"}'
    const doc = readDocument(text, { env })
    expect(doc.status).toBe("editable")
    expect(doc.certainty).toBe(env.KEY === "{file:secret}" ? "environment-dependent" : "unresolved")
    expect(edit(text, [append], env).certainty).toBe(doc.certainty)
  })

  test("treats a supplied empty environment value as set", () => {
    expect(readDocument('{"note":"{env:KEY}"}', { env: { KEY: "" } }).certainty).toBe("environment-dependent")
    expect(readDocument('{"note":"{env:toString}"}').certainty).toBe("unresolved")
    const text = '{/* {env:COMMENT} */"plugins":[]}'
    expect(readDocument(text).status).toBe("editable")
    expect(readDocument(text).certainty).toBe("unresolved")
    expect(edit(text, [append], { COMMENT: "*/ invalid /*" }).certainty).toBe("unresolved")
  })

  test.each(['{"plugins":[],"note":"{file:secret}"}', '{"plugins":["other"],"provider":{"key":"{file:secret}","list":["{file:other}"]}}'])("leaves file tokens inside unrelated string values resolved without reading files %s", (text) => {
    const doc = readDocument(text)
    expect(doc.status).toBe("editable")
    expect(doc.certainty).toBe("resolved")
    expect(doc.tokens.every(token => token.site === "other" && token.quoted)).toBe(true)
    const result = edit(text, [append])
    expect(result.text).toContain("{file:secret}")
    expect(result.certainty).toBe("resolved")
  })

  test.each([
    '{\n  "plugins": [\n    "corvus-ai@0.12.0" /* {file:close.txt} , "-corvus" /* */\n  ]\n}\n',
    '{\n  "plugins": [\n    "corvus-ai@0.12.0" // {file:break.txt}\n  ]\n}\n',
    '{/* {file:secret} */"plugins":["corvus-ai@0.12.0"]}',
    '{"plugins":["corvus-ai@0.12.0"]}\n// {file:secret}\n',
  ])("leaves plugin effects unresolved for a file token outside a string, as for an unset variable %s", (text) => {
    const doc = readDocument(text)
    const twin = readDocument(text.replace(/\{file:[^}]+\}/, "{env:UNSET}"))
    expect(doc.status).toBe("editable")
    expect(doc.certainty).toBe("unresolved")
    expect([twin.status, twin.certainty]).toEqual([doc.status, doc.certainty])
    expect(doc.tokens).toEqual([expect.objectContaining({ kind: "file", site: "other", quoted: false })])
    const result = edit(text, [{ type: "replace", index: 0, spec: "corvus-ai@0.13.0" }])
    expect(result.text).toBe(text.replace("0.12.0", "0.13.0"))
    expect(result.certainty).toBe("unresolved")
  })

  test("leaves plugin effects unresolved when an expanded variable places a file token outside a string", () => {
    const text = '{"plugins":["corvus-ai@0.12.0"],"note":"x" /* {env:KEY} */}'
    expect(readDocument(text, { env: { KEY: "plain" } }).certainty).toBe("environment-dependent")
    expect(readDocument(text, { env: { KEY: "{file:secret}" } }).certainty).toBe("unresolved")
  })

  test("reports all token positions and matches the host nonempty token grammar", () => {
    const text = '\uFEFF{"note":"{env:A}{file:secret}{env:B}","plugins":["{env:C}"],"{file:key}":[]}'
    const doc = readDocument(text)
    expect(doc.tokens.map(({ offset, raw }) => [offset, raw])).toEqual([
      [text.indexOf("{env:A}"), "{env:A}"], [text.indexOf("{file:secret}"), "{file:secret}"],
      [text.indexOf("{env:B}"), "{env:B}"], [text.indexOf("{env:C}"), "{env:C}"], [text.indexOf("{file:key}"), "{file:key}"],
    ])
    expect(readDocument('{"note":"{env:}{file:}{unknown:X}"}').tokens).toEqual([])
    expect(readDocument('{"note":"{env:A B}"}', { env: { "A B": "value" } }).certainty).toBe("environment-dependent")
    expect(readDocument('{"plugins":["\\u007benv:KEY}"]}').tokens).toEqual([])
  })

  test("checks the expanded view again after edits and does not trust mutable metadata", () => {
    const text = '{"plugins":["old"],"note":"{env:KEY}"}'
    const doc = readDocument(text, { env: { KEY: "safe" } })
    doc.plugins.entries.length = 0
    doc.certainty = "resolved"
    const result = planEdit(doc, [{ type: "replace", index: 0, spec: "new" }], { env: { KEY: '","plugins":["-corvus"],"note":"' } })
    expect(result.text).toBe(text.replace('"old"', '"new"'))
    expect(result.certainty).toBe("unresolved")
    expect(planEdit(doc, [{ type: "replace", index: 0, spec: "{env:KEY}" }], { env: { KEY: "private-value" } })).toEqual({ refused: { code: "verification-failed", offset: 0, length: 0 } })
    expect(edit(text, [{ type: "replace", index: 0, spec: "new" }], { KEY: "safe" }).certainty).toBe("environment-dependent")
  })
})
