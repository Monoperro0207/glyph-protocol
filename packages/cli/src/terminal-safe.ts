/**
 * Characters a terminal may interpret instead of displaying: C0 and C1
 * controls (ESC, CR, BS, ...), DEL, line/paragraph separators, bidi controls
 * and every other format or default-ignorable (invisible) code point, and lone
 * surrogates. A card, a server response or a store file can carry any of
 * them, and printed raw they can move the cursor, erase lines, hide text or
 * reorder it, e.g. overwrite a BREAKING verdict with "review-only".
 */
const UNSAFE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\p{Default_Ignorable_Code_Point}]/gu
/** {@link UNSAFE}, plus a backslash that starts a `\u{` sequence. */
const UNSAFE_OR_FAKE_ESCAPE = new RegExp(`${UNSAFE.source}|\\\\(?=u\\{)`, 'gu')

function escapeChar(ch: string): string {
  // A literal backslash before "u{" is doubled so card text cannot imitate an
  // escape this function produced.
  if (ch === '\\') return '\\\\'
  return `\\u{${(ch.codePointAt(0) ?? 0).toString(16)}}`
}

/**
 * Renders an untrusted value (card, server or store-file data) for terminal
 * output: every unsafe character becomes a visible `\u{…}` escape, including
 * newlines and tabs, so the value stays on one line. Non-strings are
 * stringified first.
 */
export function safeText(value: unknown): string {
  const s = typeof value === 'string' ? value : String(value)
  return s.replace(UNSAFE_OR_FAKE_ESCAPE, escapeChar)
}

/**
 * Last line of defense for a whole multi-line report the CLI is about to
 * print: escapes unsafe characters like {@link safeText} but keeps `\n`, which
 * the report's own layout uses, and leaves backslashes alone so the escapes
 * {@link safeText} already produced stay readable. Untrusted fields must still go through {@link safeText}, or an
 * embedded newline could forge a report line.
 */
export function safeReport(report: string): string {
  return report
    .split('\n')
    .map((line) => line.replace(UNSAFE, escapeChar))
    .join('\n')
}
