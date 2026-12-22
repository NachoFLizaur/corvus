import jsonc from 'jsonc-parser'

const PARSE_OPTIONS = { allowTrailingComma: true }
const end = (node) => node.offset + node.length
const propertyNodes = (root) => root?.type === 'object' ? root.children : []
const properties = (root, key) => propertyNodes(root).filter((node) => node.children[0].value === key)
const valueNode = (property) => property?.children[1]
const lastProperty = (root, key) => properties(root, key).at(-1)
const span = (node, shift = 0) => ({ offset: node.offset + shift, length: node.length })
const refusal = (code, offset = 0, length = 0) => ({ code, offset, length })
const newline = (text) => text.match(/\r\n|\n|\r/)?.[0] ?? '\n'

function same(left, right) {
  if (left === right) return true
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false
  if (Array.isArray(left) !== Array.isArray(right)) return false
  const keys = Object.keys(left)
  return keys.length === Object.keys(right).length
    && keys.every((key) => Object.hasOwn(right, key) && same(left[key], right[key]))
}

function scan(text) {
  const scanner = jsonc.createScanner(text, false)
  const tokens = []
  let kind
  while ((kind = scanner.scan()) !== jsonc.SyntaxKind.EOF) {
    tokens.push({ kind, offset: scanner.getTokenOffset(), length: scanner.getTokenLength(), error: scanner.getTokenError() })
  }
  return tokens
}

function parseSource(text) {
  const bom = text.startsWith('\uFEFF')
  const shift = Number(bom)
  const body = text.slice(shift)
  const errors = []
  const root = jsonc.parseTree(body, errors, PARSE_OPTIONS)
  const parseErrors = []
  jsonc.parse(body, parseErrors, PARSE_OPTIONS)
  const scanned = scan(body)
  const state = { text, body, bom, shift, root, scanned }
  const significant = scanned.filter(({ kind }) => ![
    jsonc.SyntaxKind.Trivia, jsonc.SyntaxKind.LineBreakTrivia,
    jsonc.SyntaxKind.LineCommentTrivia, jsonc.SyntaxKind.BlockCommentTrivia,
  ].includes(kind))
  if (!significant.length && scanned.some(({ kind }) => [jsonc.SyntaxKind.LineCommentTrivia, jsonc.SyntaxKind.BlockCommentTrivia].includes(kind))
    && scanned.every(({ error }) => error === jsonc.ScanError.None)) {
    return { ...state, refused: refusal('comments-only', shift, body.length) }
  }
  const error = errors[0] ?? parseErrors[0]
  if (error) return { ...state, refused: refusal('malformed', error.offset + shift, error.length) }
  if (root?.type !== 'object') return { ...state, refused: refusal('non-object-root', root?.offset + shift || shift, root?.length ?? 0) }
  const native = properties(root, 'plugins')
  if (native.length > 1) return { ...state, refused: { code: 'duplicate-plugins', ...span(native[1].children[0], shift) } }
  const array = valueNode(native[0])
  if (array && array.type !== 'array') return { ...state, refused: { code: 'non-array-plugins', ...span(array, shift) } }
  return state
}

function entry(node, index, legacy, shift) {
  const base = { index, form: 'other', span: span(node, shift) }
  if (node.type === 'string') return { ...base, form: 'string', spec: node.value }
  if (legacy && node.type === 'array' && node.children[0]?.type === 'string') {
    return { ...base, form: 'tuple', spec: node.children[0].value }
  }
  const packageNode = node.type === 'object' && valueNode(lastProperty(node, 'package'))
  if (!legacy && packageNode?.type === 'string') {
    const options = valueNode(lastProperty(node, 'options'))
    return { ...base, form: 'object', spec: packageNode.value, ignored: Boolean(options) && options.type !== 'object' }
  }
  return base
}

function entries(state, key) {
  const property = lastProperty(state.root, key)
  const node = valueNode(property)
  return {
    present: Boolean(property),
    hasComments: node?.type === 'array' && state.scanned.some((token) =>
      [jsonc.SyntaxKind.LineCommentTrivia, jsonc.SyntaxKind.BlockCommentTrivia].includes(token.kind)
      && token.offset > property.offset && token.offset < end(property)),
    entries: node?.type === 'array'
      ? node.children.map((child, index) => entry(child, index, key === 'plugin', state.shift)) : [],
  }
}

/** Read raw JSONC as written: its edit status, a position-only refusal, and the entries of "plugins" and the legacy "plugin" key. */
export function readDocument(text) {
  const absent = text === null
  const source = absent ? '' : text
  const bom = source.startsWith('\uFEFF')
  const empty = /^[ \t\r\n]*$/.test(source.slice(Number(bom)))
  const state = empty ? { text: source, body: source.slice(Number(bom)), shift: Number(bom) } : parseSource(source)
  const none = { present: false, entries: [] }
  if (state.refused) return { status: 'refused', refusal: state.refused, bom, eol: newline(source), plugins: none, legacy: none }
  return {
    text, status: absent ? 'absent' : empty ? 'empty' : 'editable', bom, eol: newline(source),
    plugins: entries(state, 'plugins'), legacy: entries(state, 'plugin'),
  }
}

function splice(text, edits) {
  return edits.sort((a, b) => b.offset - a.offset).reduce(
    (result, edit) => result.slice(0, edit.offset) + edit.text + result.slice(edit.offset + edit.length), text,
  )
}

function commaBetween(state, from, to) {
  return state.scanned.find((token) => token.kind === jsonc.SyntaxKind.CommaToken && token.offset >= from && token.offset < to)
}

function removeNode(state, parent, node) {
  const siblings = parent.children
  const index = siblings.indexOf(node)
  const after = commaBetween(state, end(node), siblings[index + 1]?.offset ?? end(parent) - 1)
  const before = index ? commaBetween(state, end(siblings[index - 1]), node.offset) : undefined
  const comma = after ?? before
  const edits = [{ ...span(node, state.shift), text: '' }]
  if (comma) edits.push({ offset: comma.offset + state.shift, length: 1, text: '' })
  return splice(state.text, edits)
}

function removeProperty(state, property) {
  const siblings = state.root.children
  const index = siblings.indexOf(property)
  const comma = commaBetween(state, end(property), siblings[index + 1]?.offset ?? end(state.root) - 1)
    ?? (index ? commaBetween(state, end(siblings[index - 1]), property.offset) : undefined)
  const lead = state.body.slice(0, property.offset).match(/(?:^|\r\n|\n|\r)([ \t]*)$/)?.[1]
  const tail = state.body.slice(end(property)).match(/^[ \t]*,?[ \t]*(?:\r\n|\n|\r)/)?.[0]
  const line = lead !== undefined && tail !== undefined
  const from = property.offset - (line ? lead.length : 0)
  const to = end(property) + (line ? tail.length : 0)
  const edits = [{ offset: from + state.shift, length: to - from, text: '' }]
  if (comma && (comma.offset < from || comma.offset >= to)) edits.push({ offset: comma.offset + state.shift, length: 1, text: '' })
  return splice(state.text, edits)
}

function indentation(state, parent) {
  const child = parent.children.at(-1)
  const prefix = child && state.body.slice(0, child.offset).match(/(?:^|\r\n|\n|\r)([ \t]*)$/)?.[1]
  if (prefix !== undefined) return prefix
  const parentIndent = state.body.slice(0, parent.offset).match(/(?:^|\r\n|\n|\r)([ \t]*)[^\r\n]*$/)?.[1] ?? ''
  return parentIndent + '  '
}

function appendNode(state, parent, text) {
  const last = parent.children.at(-1)
  const comma = last && commaBetween(state, end(last), end(parent) - 1)
  const offset = comma ? comma.offset + 1 : last ? end(last) : parent.offset + 1
  const multiline = /[\r\n]/.test(state.body.slice(parent.offset, end(parent)))
  const separator = multiline ? newline(state.body) + indentation(state, parent) : last ? ' ' : ''
  const inserted = (last && !comma ? ',' : '') + separator + text + (comma ? ',' : '')
  return splice(state.text, [{ offset: offset + state.shift, length: 0, text: inserted }])
}

function otherProperties(state) {
  return state.root.children.filter((property) => property.children[0].value !== 'plugins')
    .map((property) => ({
      key: property.children[0].value, value: jsonc.getNodeValue(valueNode(property)),
      raw: state.body.slice(property.offset, end(property)),
    }))
}

const nativeValues = (state) => {
  const node = valueNode(lastProperty(state.root, 'plugins'))
  return node ? jsonc.getNodeValue(node) : undefined
}

function verified(state, baseline, expected, original) {
  const lineEndings = new Set((original.text ?? '').match(/\r\n|\n|\r/g) ?? [original.eol])
  return !state.refused && same(nativeValues(state), expected)
    && same(otherProperties(baseline), otherProperties(state)) && state.bom === original.bom
    && (state.text.match(/\r\n|\n|\r/g) ?? []).every((eol) => lineEndings.has(eol))
}

/** Apply native plugin edits and verify the result reparses with unrelated bytes, BOM and line-ending style preserved. */
export function planEdit(document, ops) {
  if (document?.status === 'refused') return { refused: document.refusal }
  if (!document || (document.text !== null && typeof document.text !== 'string')) return { refused: refusal('invalid-document') }
  const original = readDocument(document.text)
  if (original.status === 'refused') return { refused: original.refusal }
  if (!Array.isArray(ops)) return { refused: refusal('invalid-operation') }
  let text = document.text === null ? '{\n}\n'
    : original.status === 'empty' ? (original.bom ? '\uFEFF' : '') + '{}' + document.text.slice(Number(original.bom))
      : document.text
  const baseline = parseSource(text)
  let expected = nativeValues(baseline)
  for (const op of ops) {
    if (!op || !['append', 'replace', 'remove', 'drop'].includes(op.type)
      || Object.keys(op).some((key) => !['type', 'index', 'spec'].includes(key))) return { refused: refusal('invalid-operation') }
    if (['append', 'replace'].includes(op.type) && typeof op.spec !== 'string') return { refused: refusal('invalid-spec') }
    const state = parseSource(text)
    if (state.refused) return { refused: refusal('verification-failed') }
    const property = lastProperty(state.root, 'plugins')
    const array = valueNode(property)
    if (op.type === 'append') {
      text = appendNode(state, array ?? state.root, array ? JSON.stringify(op.spec) : '"plugins": [' + JSON.stringify(op.spec) + ']')
      expected = [...(expected ?? []), op.spec]
    } else if (op.type === 'drop') {
      if (property) text = removeProperty(state, property)
      expected = undefined
    } else {
      if (!Number.isInteger(op.index) || op.index < 0 || !array?.children[op.index]) return { refused: refusal('invalid-index') }
      const node = array.children[op.index]
      if (op.type === 'remove') {
        text = removeNode(state, array, node)
        expected = expected.filter((_, index) => index !== op.index)
      } else {
        const target = node.type === 'string' ? node : node.type === 'object' ? valueNode(lastProperty(node, 'package')) : undefined
        if (target?.type !== 'string') return { refused: { code: 'unsupported-entry', ...span(node, state.shift) } }
        text = splice(text, [{ ...span(target, state.shift), text: JSON.stringify(op.spec) }])
        expected = expected.map((value, index) => index !== op.index ? value
          : node.type === 'string' ? op.spec : { ...value, package: op.spec })
      }
    }
    const checked = parseSource(text)
    if (!verified(checked, baseline, expected, original)) return { refused: refusal('verification-failed') }
  }
  const checked = parseSource(text)
  if (!verified(checked, baseline, expected, original)) return { refused: refusal('verification-failed') }
  return { text }
}
