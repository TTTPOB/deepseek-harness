/** Lexer-aware raw text literals and source diagnostics shared by all Node execution modes. */
import { stripTypeScriptTypes } from 'node:module'
import { Parser, getLineInfo, tokTypes, type TokenType } from 'acorn'
import { tsPlugin } from '@sveltejs/acorn-typescript'
import { quietRuntimeCall } from './environment.ts'

const FUNCTION_PREFIX = 'async function __dsh_program__() {\n'
const FUNCTION_SUFFIX = '\n}'

interface RawRange { start: number; bodyStart: number; bodyEnd: number; end: number }

// Acorn's public declarations omit the tokenizer methods used by plugins.
declare class TokenParser extends Parser {
  pos: number
  curLine: number
  lineStart: number
  getTokenFromCode(code: number): void
  finishToken(type: TokenType, value: string): void
}

class RawSyntaxError extends SyntaxError {
  constructor(readonly start: number, message: string) {
    super(message)
  }
}

function readRawRange(source: string, start: number): RawRange | undefined {
  if (source.startsWith('@<<', start)) {
    const header = /@<<([A-Za-z_][A-Za-z0-9_]*)\r?\n/y
    header.lastIndex = start
    const name = header.exec(source)?.[1]
    if (!name) throw new RawSyntaxError(start, 'Expected @<<NAME followed immediately by LF or CRLF; NAME must match [A-Za-z_][A-Za-z0-9_]*.')
    const bodyStart = header.lastIndex
    for (let line = bodyStart; line < source.length;) {
      let tag = line
      while (source[tag] === ' ' || source[tag] === '\t') tag += 1
      const end = tag + name.length
      if (source.startsWith(name, tag) && !/\w/.test(source.charAt(end))) {
        const bodyEnd = line === bodyStart ? line : line - (source[line - 2] === '\r' ? 2 : 1)
        return { start, bodyStart, bodyEnd, end }
      }
      const lf = source.indexOf('\n', line)
      if (lf < 0) break
      line = lf + 1
    }
    throw new RawSyntaxError(start, `Unterminated raw string literal; start a line with ${name} (indentation and trailing code are allowed).`)
  }
  if (!source.startsWith('@``', start)) return undefined
  let index = start + 1
  while (source[index] === '`') index += 1
  const width = index - start - 1
  const bodyStart = index
  while (index < source.length) {
    if (source[index] !== '`') { index += 1; continue }
    const run = index
    while (source[index] === '`') index += 1
    if (index - run === width) return { start, bodyStart, bodyEnd: run, end: index }
  }
  throw new RawSyntaxError(start, 'Unterminated raw string literal.')
}

function scanRawStrings(source: string, allowReturnOutsideFunction: boolean) {
  // TS speculative parsing can revisit a token; offsets identify each literal once.
  const ranges = new Map<number, RawRange>()
  const RawParser = Parser.extend(tsPlugin(), (Base) => {
    // The raw plugin must be outermost: the TS plugin treats other at-signs as decorators.
    return class extends (Base as typeof TokenParser) {
      override getTokenFromCode(code: number): void {
        const range = code === 64 ? readRawRange(this.input, this.pos) : undefined
        if (!range) {
          super.getTokenFromCode(code)
          return
        }
        ranges.set(range.start, range)
        const location = getLineInfo(this.input, range.end)
        this.pos = range.end
        this.curLine = location.line
        this.lineStart = range.end - location.column
        this.finishToken(tokTypes.string, this.input.slice(range.bodyStart, range.bodyEnd))
      }
    }
  })
  const options = {
    ecmaVersion: 'latest', sourceType: 'script', locations: true,
    // All execution modes allow await. Sloppy script mode preserves legacy octal handling
    // by stripTypeScriptTypes; imports are left to the selected execution mode's stripper.
    allowReturnOutsideFunction, allowAwaitOutsideFunction: true, allowImportExportEverywhere: true,
  } as const
  let errorOffset: number | undefined
  try {
    RawParser.parse(source, options)
  } catch (error: unknown) {
    if (error instanceof RawSyntaxError) throw error
    if (error instanceof SyntaxError && 'pos' in error && typeof error.pos === 'number') errorOffset = error.pos
    // Node can accept syntax Acorn rejects. Scan tokens without enforcing grammar.
    ranges.clear()
    try {
      const tokenizer = RawParser.tokenizer(source, options)
      while (tokenizer.getToken().type !== tokTypes.eof) { /* ranges are recorded by the plugin */ }
    } catch (lexicalError: unknown) {
      // Leave the unread suffix to Node rather than rewriting text inside broken tokens.
      if (lexicalError instanceof RawSyntaxError || !(lexicalError instanceof SyntaxError)) throw lexicalError
    }
  }
  return { ranges: [...ranges.values()].sort((a, b) => a.start - b.start), errorOffset }
}

function replaceRawRanges(source: string, ranges: RawRange[]): string {
  const parts: string[] = []
  let copied = 0
  for (const { start, bodyStart, bodyEnd, end } of ranges) {
    let body = source.slice(bodyStart, bodyEnd)
    let continuation = ''
    let closing = ''
    if (source.startsWith('@<<', start)) {
      continuation = '\\\n'
      if (source[bodyEnd] === '\r' || source[bodyEnd] === '\n') closing = '\\\n'
    } else if (body.startsWith('\r\n') || body.startsWith('\n')) {
      const size = body[0] === '\r' ? 2 : 1
      continuation = '\\' + body.slice(0, size)
      body = body.slice(size)
    }
    // Template cooking normalizes CR, so encode it explicitly to preserve CRLF text.
    const escaped = body.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${').replace(/\r/g, '\\r')
    parts.push(source.slice(copied, start), '`', continuation, escaped, closing, '`')
    copied = end
  }
  parts.push(source.slice(copied))
  return parts.join('')
}

function diagnostic(source: string, offset: number, message: string): string {
  const { line, column } = getLineInfo(source, offset)
  const label = String(line)
  const [text] = source.slice(offset - column).split(/\r\n|[\n\r\u2028\u2029]/, 1)
  const padding = ' '.repeat(label.length)
  return `SyntaxError at ${line}:${column + 1}: ${message}\n  ${label} | ${text}\n  ${padding} | ${' '.repeat(column)}^`
}

function prepareRawStrings(source: string, allowReturnOutsideFunction = true): { program: string; errorOffset?: number | undefined } {
  try {
    const { ranges, errorOffset } = scanRawStrings(source, allowReturnOutsideFunction)
    return { program: replaceRawRanges(source, ranges), errorOffset }
  } catch (error: unknown) {
    if (error instanceof RawSyntaxError) throw new SyntaxError(diagnostic(source, error.start, error.message), { cause: error })
    throw error
  }
}

/**
 * Convert raw literals in code tokens to templates, leaving other source bytes unchanged.
 * Acorn/TypeScript recognition preserves strings, comments, regex and template text; a parse
 * failure falls back to tokenization up to the first lexical error.
 * Structural newline omission preserves LF counts and ASI.
 * @param source - Model-written TypeScript before type stripping.
 * @returns Source with recognized raw literals replaced by uninterpolated templates.
 * @throws SyntaxError with the opening position when a raw literal is malformed.
 */
export function preprocessRawStrings(source: string): string {
  return prepareRawStrings(source).program
}

/**
 * Convert raw text and strip erasable TypeScript for the selected evaluation mode.
 * Strip failures use Acorn's original-source position when available, without its message;
 * TypeScript-only rejections retain only the strip message. No model-written code is executed.
 * @param source - Original model-written program.
 * @param format - Async function body, retained REPL statements, or VM Script statements.
 * @returns JavaScript ready for the existing bootstrap.
 * @throws Error with a task-facing parse message; unterminated raw literals include their opener position.
 */
export function prepareProgram(source: string, format: 'function-body' | 'repl' | 'scoped-repl' | 'script'): string {
  const { program, errorOffset } = prepareRawStrings(source, format === 'function-body')
  try {
    if (format !== 'function-body') return quietRuntimeCall(() => stripTypeScriptTypes(program))
    const stripped = quietRuntimeCall(() => stripTypeScriptTypes(FUNCTION_PREFIX + program + FUNCTION_SUFFIX))
    return stripped.slice(FUNCTION_PREFIX.length, stripped.length - FUNCTION_SUFFIX.length)
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(errorOffset === undefined ? message : diagnostic(source, errorOffset, message), { cause: error })
  }
}
