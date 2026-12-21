const escapeAscii = (text) => text.replace(/[^\x20-\x7e]/g, (char) =>
  `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);

export function quote(value) {
  return escapeAscii(JSON.stringify(value) ?? String(value));
}

export function message(strings, ...values) {
  return strings.reduce((text, part, index) => text + part +
    (index < values.length ? quote(values[index]) : ''), '');
}

/** Single-quoted shell word for the value, or null when it is not printable ASCII. */
export function shellWord(value) {
  if (!/^[\x20-\x7e]*$/.test(value)) return null;
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

export function removalHint(filePath, kind = 'directory') {
  const word = shellWord(filePath);
  return word === null ? message`Remove ${filePath} manually.` : `rm ${kind === 'directory' ? '-rf ' : ''}-- ${word}`;
}

/** Line and column for a parser offset, or null when the offset is out of range. */
export function lineColumn(text, offset) {
  if (!Number.isInteger(offset) || offset < 0 || offset > text.length) return null;
  const lines = text.slice(0, offset).split(/\r\n|\r|\n/);
  return { line: lines.length, column: lines[lines.length - 1].length + 1 };
}

export function parseFailure(filePath, text, offset) {
  const position = lineColumn(text, offset);
  return message`Failed to parse ${filePath}` + (position
    ? ` at line ${position.line}, column ${position.column}.`
    : '.');
}

export function createOutput({ stdout = process.stdout, stderr = process.stderr, color = true } = {}) {
  const stylesFor = (stream) => {
    const enabled = color && stream.isTTY;
    return {
      RED: enabled ? '\x1b[0;31m' : '',
      GREEN: enabled ? '\x1b[0;32m' : '',
      YELLOW: enabled ? '\x1b[0;33m' : '',
      BLUE: enabled ? '\x1b[0;34m' : '',
      DIM: enabled ? '\x1b[2m' : '',
      BOLD: enabled ? '\x1b[1m' : '',
      RESET: enabled ? '\x1b[0m' : '',
    };
  };
  const styles = stylesFor(stdout);
  const levels = { info: ['BLUE', '  '], ok: ['GREEN', '    '], warn: ['YELLOW', '  '], error: ['RED', ' '] };
  const print = (level, text, result = false) => {
    const stream = level === 'error' ? stderr : stdout;
    const colors = stylesFor(stream);
    const [shade, gap] = levels[level];
    stream.write(`${result ? '\n' : ''}${colors[shade]}${result ? colors.BOLD : ''}[${level}]${colors.RESET}${gap}${text}\n`);
  };
  return {
    styles,
    info: (text) => print('info', text),
    ok: (text) => print('ok', text),
    warn: (text) => print('warn', text),
    error: (text) => print('error', text),
    result: (level, text) => print(level, text, true),
  };
}
