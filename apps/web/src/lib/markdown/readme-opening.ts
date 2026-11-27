import { marked } from 'marked';

// Keep the opening small enough to travel with the skill's existing D1 row.
export const LONG_README_LENGTH = 32 * 1024;
export const README_OPENING_LIMIT = 2048;
export const README_SAMPLE_LIMIT = 8192;

/**
 * Keep complete Markdown blocks that fit the opening budget. Lex one bounded
 * sample and leave its final token out because the next bytes can extend it.
 */
export function getReadmeOpeningSource(source: string, totalLength = source.length): string | undefined {
  if (totalLength < LONG_README_LENGTH) return;
  let sample = source.slice(0, README_SAMPLE_LIMIT).replace(/\r\n/g, '\n');
  if (/^---[ \t]*\n/.test(sample)) {
    const end = /\n---[ \t]*\n/.exec(sample);
    if (!end) return;
    sample = sample.slice(end.index + end[0].length);
  }
  // Look past the budget to distinguish a complete last block from a cut list,
  // table row, or fence. Leave raw HTML to the full document's sanitizer.
  let tokens;
  try {
    tokens = marked.lexer(sample.slice(0, README_OPENING_LIMIT * 2), { gfm: true, breaks: true });
  } catch {
    // An optional opening must not prevent the source file from being indexed.
    return;
  }
  let opening = '';
  for (const token of tokens.slice(0, -1)) {
    if (opening.length + token.raw.length > README_OPENING_LIMIT
      || token.type === 'html' || (token.type !== 'code' && token.raw.includes('<'))) break;
    opening += token.raw;
  }
  return opening.trim() ? opening.trimEnd() : undefined;
}
