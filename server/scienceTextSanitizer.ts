import {
  parseScienceSegments,
  renderLatexToHtml,
  sanitizeLatexExpression,
} from '../src/components/shared/scienceMathParser';

/**
 * Deterministic Science & Mathematics Text Sanitizer & Real KaTeX Auditor for AI JSON Outputs.
 *
 * Repairs:
 * 1. JSON-eaten LaTeX control characters (`\f`+`rac` -> `\frac`, `\t`+`imes` -> `\times`,
 *    `\b`+`eta` -> `\beta`, `\r`+`ho` -> `\rho`, `\n`+`eq` -> `\neq`).
 * 2. Accidental over-escaping (`\\frac` -> `\frac` while preserving LaTeX linebreaks `\\`).
 * 3. Fill-in-the-blank underscores inside `\text{_____}` or bare math mode (`_____`) -> `\underline{\hspace{1.4cm}}`,
 *    plus escaping raw `_`, `%`, `&`, `#` inside `\text{...}` so KaTeX never renders red ParseError.
 * 4. Real KaTeX compile validation (`katex.renderToString(..., { throwOnError: true })`) across every math segment!
 */

const LATEX_DOUBLE_SLASH_COMMANDS =
  'frac|dfrac|tfrac|cfrac|sqrt|cdot|times|div|pm|mp|le|leq|ge|geq|ne|neq|approx|equiv|sim|simeq|cong|propto|infty|sum|prod|int|iint|oint|lim|sin|cos|tan|cot|sec|csc|arcsin|arccos|arctan|log|ln|exp|vec|hat|bar|overline|underline|tilde|dot|ddot|text|textbf|textit|textrm|mathrm|mathbf|mathit|mathbb|mathcal|ce|pu|rightarrow|leftarrow|leftrightarrow|Rightarrow|Leftarrow|Leftrightarrow|longleftrightarrow|longrightarrow|to|mapsto|alpha|beta|gamma|Gamma|delta|Delta|epsilon|varepsilon|zeta|eta|theta|Theta|iota|kappa|lambda|Lambda|mu|nu|xi|Xi|pi|Pi|rho|sigma|Sigma|tau|upsilon|phi|Phi|varphi|chi|psi|Psi|omega|Omega|degree|circ|angle|triangle|perp|parallel|subset|subseteq|supset|supseteq|cup|cap|in|notin|forall|exists|nexists|partial|nabla|left|right|big|Big|bigg|Bigg|begin|end|binom|choose|therefore|because|quad|qquad|hline|hspace|phantom|dots|cdots|ldots';

const OVER_ESCAPED_LATEX_RE = new RegExp(`\\\\\\\\(?=(?:${LATEX_DOUBLE_SLASH_COMMANDS})\\b)`, 'g');

/**
 * Repairs JSON-eaten LaTeX commands, invalid `\text{_____}` blanks, and formatting glitches in a single string.
 * Safe for Indonesian prose + Math, Physics, Chemistry (`\ce{...}`), and Biology notation.
 */
export function sanitizeScienceText(input: string): string {
  if (typeof input !== 'string' || !input) return '';

  let text = input;

  // 1. Repair form-feed (\f = \x0c) eaten from \frac, \forall, \flat, \fbox
  text = text.replace(/\x0c(?=[a-zA-Z])/g, '\\f');
  text = text.replace(/\x0c/g, ' ');

  // 2. Repair backspace (\b = \x08) eaten from \beta, \begin, \bar, \binom, \big, \mathbf, \mathbb, \because
  text = text.replace(/\x08(?=[a-zA-Z])/g, '\\b');
  text = text.replace(/\x08/g, '');

  // 3. Repair carriage-return (\r = \x0d) not followed by \n (e.g. \rho, \right, \rightarrow, \rm, \rangle)
  text = text.replace(/\r(?!\n)(?=[a-zA-Z])/g, '\\r');
  text = text.replace(/\r\n/g, '\n');
  text = text.replace(/\r/g, '\n');

  // 4. Repair tab (\t = \x09) eaten from LaTeX \t-commands (\times, \theta, \tau, \tan, \text, \to, \tfrac, \tilde, \triangle, \therefore, \top)
  text = text.replace(
    /\t(?=(?:imes|heta|au|an|extbf|extit|extrm|ext|frac|ilde|riangle|herefore|op|o)(?![a-zA-Z]))/g,
    '\\t'
  );

  // 5. Repair newline (\n) eaten ONLY inside inline `$...$` math blocks when immediately before \n-commands (linear-time O(n))
  text = text.replace(/\$([^$]+)\$/g, (full, inner: string) => {
    if (!inner.includes('\n')) return full;
    const fixedInner = inner.replace(
      /\n(?=(?:eq|e(?:\s|[^a-zA-Z]|$)|abla|u(?:\s|[^a-zA-Z]|$)|ot(?:in)?|i(?:\s|[^a-zA-Z]|$)|eg|exists|leq|geq))/g,
      '\\n'
    );
    return `$${fixedInner}$`;
  });

  // 6. Collapse accidental double-backslash before known LaTeX commands (`\\frac` -> `\frac`, `\\ce{` -> `\ce{`)
  text = text.replace(OVER_ESCAPED_LATEX_RE, '\\');

  // 7. Normalize accidental spaces right inside inline math delimiters (`$ x + y $` -> `$x + y$`) in strict O(n) time
  text = text.replace(/(?<!\\)\$(?!\$)([^$\n]+)(?<!\\)\$(?!\$)/g, (match, inner: string) => {
    if (!/^\s|\s$/.test(inner)) return match;
    const trimmed = inner.trim();
    if (!trimmed) return match;
    const looksLikeMath = /[\\=^_+\-*/<>]|[a-zA-Z]/.test(trimmed) || /^\d[\d.,{}]*$/.test(trimmed);
    return looksLikeMath ? `$${trimmed}$` : match;
  });

  // 8. Repair malformed `\ce H2O` (missing braces) -> `\ce{H2O}`
  text = text.replace(/\\ce\s+([A-Z][A-Za-z0-9()+\-^_]*)/g, '\\ce{$1}');

  // 9. Sanitize every math segment (`\text{_____}` -> `\underline{\hspace{1.4cm}}`, bare `\dfrac`/`\theta`, stray `\text{...}`, etc.)
  //    and ensure clean spacing when an inline math token touches adjacent letters/digits (`adalah$3$dan` -> `adalah $3$ dan`).
  const segments = parseScienceSegments(text);
  if (segments.some((s) => s.type === 'math') || text.includes('\\text{') || text.includes('{,}')) {
    const parts: string[] = [];
    for (let idx = 0; idx < segments.length; idx++) {
      const seg = segments[idx];
      const prev = idx > 0 ? segments[idx - 1] : null;
      if (seg.type === 'text') {
        const needsLeadingSpace =
          prev && prev.type === 'math' && !prev.displayMode && /^[A-Za-z]/.test(seg.value);
        parts.push((needsLeadingSpace ? ' ' : '') + seg.value);
      } else {
        const cleanExpr = sanitizeLatexExpression(seg.value);
        const needsLeadingSpace =
          prev && prev.type === 'text' && !seg.displayMode && /[A-Za-z0-9]$/.test(prev.value);
        let serialized: string;
        if (seg.displayMode) {
          serialized = `$$${cleanExpr}$$`;
        } else if (/^\\ce\{[\s\S]*\}$/.test(cleanExpr)) {
          serialized = cleanExpr;
        } else {
          serialized = `$${cleanExpr}$`;
        }
        parts.push((needsLeadingSpace ? ' ' : '') + serialized);
      }
    }
    text = parts.join('');
  }

  return text;
}

/**
 * Recursively sanitizes every string field in a JSON-compatible object/array.
 */
export function deepSanitizeScienceObject<T>(value: T): T {
  if (typeof value === 'string') {
    if (/^(?:data:image\/|https?:\/\/)/i.test(value)) {
      return value;
    }
    return sanitizeScienceText(value) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => deepSanitizeScienceObject(item)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(value as Record<string, any>)) {
      out[k] = deepSanitizeScienceObject(v);
    }
    return out as T;
  }
  return value;
}

/**
 * Audits a text string for broken LaTeX / formula artifacts AND verifies every math segment
 * against real KaTeX (`throwOnError: true`) so zero red KaTeX parse errors slip through.
 */
export function detectBrokenFormulaIssues(input: string): string[] {
  const issues: string[] = [];
  const text = String(input || '');
  if (!text) return issues;

  if (/[\x08\x0c]/.test(text)) {
    issues.push('Ditemukan karakter kontrol JSON terpotong (\\b atau \\f) pada teks rumus.');
  }

  // Check unbalanced single `$` (ignoring escaped `\$` and display `$$`)
  const withoutEscapedAndDisplay = text
    .replace(/\\\$/g, '')
    .replace(/\$\$[\s\S]*?\$\$/g, '');
  if (withoutEscapedAndDisplay.includes('$$')) {
    issues.push('Delimiter display math $$ tidak berpasangan.');
  } else {
    const dollarCount = (withoutEscapedAndDisplay.match(/\$/g) || []).length;
    const isLikelySingleCurrency =
      dollarCount === 1 && /\$\d[\d.,]*/.test(withoutEscapedAndDisplay);
    if (dollarCount % 2 !== 0 && !isLikelySingleCurrency) {
      issues.push('Delimiter inline math $ tidak berpasangan.');
    }
  }

  // Check broken \ce without `{`
  if (/\\ce(?![{a-zA-Z])/.test(text)) {
    issues.push('Notasi reaksi kimia \\ce tidak diikuti kurung kurawal { ... }.');
  }

  // Real KaTeX compile audit on every parsed math segment
  const segments = parseScienceSegments(text);
  for (const seg of segments) {
    if (seg.type !== 'math') continue;
    const { error } = renderLatexToHtml(seg.value, seg.displayMode);
    if (error) {
      issues.push(`Galat sintaks KaTeX pada rumus "${seg.value.slice(0, 60)}": ${error}`);
    }
  }

  return issues;
}

/**
 * Recursively collects all broken formula issues across an entire structured document.
 */
export function auditDocumentFormulas(obj: any): string[] {
  const issues: string[] = [];
  const visit = (val: any) => {
    if (typeof val === 'string') {
      issues.push(...detectBrokenFormulaIssues(val));
    } else if (Array.isArray(val)) {
      val.forEach(visit);
    } else if (val && typeof val === 'object') {
      Object.values(val).forEach(visit);
    }
  };
  visit(obj);
  return Array.from(new Set(issues));
}
