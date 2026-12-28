import { homedir } from 'node:os';
import { isAbsolute, relative, sep } from 'node:path';
import pc from 'picocolors';
import stringWidth from 'fast-string-width';
import * as readline from 'node:readline';

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
let pipedInput: { reader: readline.Interface; lines: AsyncIterator<string> } | undefined;

export class PromptInputClosedError extends Error {
  constructor() { super('Input closed before confirmation. Use --yes for non-interactive commands that support it.'); }
}

export class PromptCancelledError extends Error {
  constructor() { super('Cancelled.'); this.name = 'PromptCancelledError'; }
}

export function terminalText(value: string): string {
  return value.replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/g, ' ');
}

export function terminalWidth(): number {
  return process.stdout.isTTY && process.stdout.columns ? Math.max(1, process.stdout.columns) : 100;
}

export function fit(value: string, width: number): string {
  if (stringWidth(value) <= width) return value;
  let result = '';
  for (const { segment } of graphemes.segment(value)) {
    if (stringWidth(result + segment) > width - 1) break;
    result += segment;
  }
  return width > 0 ? result + '…' : '';
}

/** Wrap prose by terminal cells, keeping words and extended graphemes intact where possible. */
export function wrapText(value: string, width: number): string[] {
  const lines: string[] = [];
  let line = '';
  let cells = 0;
  width = Math.max(1, width);
  for (const word of terminalText(value).trim().split(/\s+/)) {
    const length = stringWidth(word);
    if (line && cells + 1 + length > width) {
      lines.push(line);
      line = '';
      cells = 0;
    }
    if (line) { line += ' '; cells++; }
    if (length <= width) {
      line += word;
      cells += length;
    } else {
      for (const { segment } of graphemes.segment(word)) {
        const size = stringWidth(segment);
        if (line && cells + size > width) {
          lines.push(line);
          line = '';
          cells = 0;
        }
        line += segment;
        cells += size;
      }
    }
  }
  if (line) lines.push(line);
  return lines;
}

/** Keep identifiers on one logical line so copying a long slug still works in a narrow terminal. */
export function skillSummary(skill: {
  index: number;
  identifier: string;
  name: string;
  metadata: string[];
  description?: string;
  highlight?: string;
}, width = terminalWidth()): void {
  const number = String(skill.index).padStart(2);
  const indent = ' '.repeat(number.length + 2);
  const available = Math.max(1, Math.min(104, width) - indent.length);
  const identifier = terminalText(skill.identifier);
  const name = terminalText(skill.name);
  const title = name && name !== identifier && name !== identifier.split('/').at(-1) ? name : '';
  const inline = title && stringWidth(identifier + '  ' + title) <= available;
  console.log(`${pc.dim(number + '.')} ${pc.bold(pc.cyan(identifier))}${inline ? '  ' + title : ''}`);
  if (title && !inline) console.log(indent + fit(title, available));
  const metadata = [skill.highlight, ...skill.metadata].filter(Boolean).join('  ·  ');
  for (const line of wrapText(metadata, available)) {
    console.log(indent + (skill.highlight && line.startsWith(skill.highlight)
      ? pc.yellow(terminalText(skill.highlight)) + pc.dim(line.slice(skill.highlight.length))
      : pc.dim(line)));
  }
  const lines = wrapText(skill.description ?? '', available);
  for (const [index, line] of lines.slice(0, 2).entries()) {
    console.log(indent + (index === 1 && lines.length > 2 ? fit(line, available - 1).replace(/…$/, '') + '…' : line));
  }
}

export function displayPath(path: string, global: boolean): string {
  const suffix = relative(global ? homedir() : process.cwd(), path);
  if (suffix === '..' || suffix.startsWith('..' + sep) || isAbsolute(suffix)) return path;
  return (global ? '~' : '.') + sep + suffix;
}

export function countLabel(count: number, noun: string, plural = noun + 's'): string {
  return `${count} ${count === 1 ? noun : plural}`;
}

export function heading(title: string): void {
  console.log();
  console.log(pc.bold(terminalText(title)));
}

export function hint(message: string, command?: string): void {
  console.log(pc.dim(terminalText(message)));
  if (command) {
    const text = terminalText(command);
    const indent = stringWidth(text) + 2 <= terminalWidth() ? '  ' : '';
    console.log(indent + pc.cyan(text));
  }
}

export function quoteShellArgument(value: string, alwaysQuote = false): string {
  if (!alwaysQuote && /^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) return value;
  const escaped = value.replaceAll("'", process.platform === 'win32' ? "''" : `'"'"'`);
  return `'${escaped}'`;
}

export function cancelled(message = 'Cancelled.'): void {
  info(message);
}

export function dataTable(title: string, headers: string[], rows: string[][]): void {
  heading(title);
  table(headers, rows, { preserveColumns: headers.flatMap((header, i) =>
    ['Skill', 'Slug', 'Repository', 'Path', 'Source', 'Destination'].includes(header) ? [i] : []) });
}

export function details(title: string, fields: Array<[string, string]>): void {
  console.log();
  box(fields.map(([label, value]) => `${terminalText(label)}: ${terminalText(value)}`).join('\n'), title);
}

export function success(message: string): void {
  console.log(pc.green('✔') + ' ' + terminalText(message));
}

export function error(message: string): void {
  console.error(pc.red('✖') + ' ' + terminalText(message));
}

export function warn(message: string): void {
  console.warn(pc.yellow('⚠') + ' ' + terminalText(message));
}

export function info(message: string): void {
  console.log(pc.blue('ℹ') + ' ' + terminalText(message));
}

export function spinner(message: string, options: { transient?: boolean } = {}): { stop: (success?: boolean | 'cancelled') => void } {
  message = terminalText(message);
  const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
  let i = 0;

  const animated = process.stdout.isTTY === true && process.env.TERM !== 'dumb';
  const frameLabel = fit(message, Math.max(1, terminalWidth() - 2));
  let stopped = false;
  if (animated) process.stdout.write(pc.cyan(frames[0]) + ' ' + frameLabel);
  else if (!options.transient) info(message);
  const interval = animated ? setInterval(() => {
    i = (i + 1) % frames.length;
    process.stdout.write('\r' + pc.cyan(frames[i]) + ' ' + frameLabel);
  }, 80) : undefined;

  return {
    stop: (succeeded: boolean | 'cancelled' = true) => {
      if (stopped) return;
      stopped = true;
      if (interval) clearInterval(interval);
      if (animated) process.stdout.write('\r\x1b[2K');
      if (!animated || options.transient || succeeded === 'cancelled') return;
      if (succeeded) success(message);
      else error(message);
    },
  };
}

export function closePromptInput(): void {
  pipedInput?.reader.close();
  pipedInput = undefined;
}

export async function prompt(question: string): Promise<string> {
  const text = terminalText(question);
  // Keep the confirmation choices intact and leave room for typed input.
  const width = Math.max(8, terminalWidth() - 4);
  const lines = process.stdout.isTTY && stringWidth(text) > width ? wrapText(text, width) : [text];
  const label = `${pc.cyan('?')} ${lines.join('\n  ').trimEnd()} `;
  if (!process.stdin.isTTY) {
    // Keep the same reader so several answers delivered in one pipe write survive successive prompts.
    if (!pipedInput) {
      const reader = readline.createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
      pipedInput = { reader, lines: reader[Symbol.asyncIterator]() };
    }
    const { lines } = pipedInput;
    process.stdout.write(label);
    process.stdin.resume();
    try {
      const answer = await lines.next();
      if (answer.done) throw new PromptInputClosedError();
      return answer.value;
    } finally {
      process.stdin.pause();
    }
  }
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  return new Promise((resolve, reject) => {
    rl.once('SIGINT', () => { reject(new PromptCancelledError()); rl.close(); });
    rl.once('close', () => reject(new PromptInputClosedError()));
    rl.question(label, (answer) => {
      resolve(answer);
      rl.close();
    });
  });
}

export function table(headers: string[], rows: string[][], options: { width?: number; preserveColumns?: number[] } = {}): void {
  headers = headers.map(terminalText);
  rows = rows.map((row) => row.map(terminalText));
  const maxWidth = options.width ?? terminalWidth();
  const widths = headers.map((h, i) =>
    rows.reduce((width, row) => Math.max(width, stringWidth(row[i] || '')), stringWidth(h))
  );
  const minimums = headers.map((header, i) => options.preserveColumns?.includes(i) ? widths[i] : Math.max(1, Math.min(12, stringWidth(header))));
  const available = maxWidth - (3 * headers.length + 1);
  if (available < minimums.reduce((total, width) => total + width, 0)) {
    for (const row of rows) {
      console.log();
      headers.forEach((header, i) => {
        const label = header + ':';
        const value = row[i] || '';
        if (options.preserveColumns?.includes(i) || stringWidth(label + ' ' + value) <= maxWidth) {
          console.log(`${pc.dim(label)} ${value}`);
        } else {
          console.log(pc.dim(label));
          for (const line of wrapText(value, maxWidth - 2)) console.log('  ' + line);
        }
      });
    }
    return;
  }
  widths.forEach((width, i) => { widths[i] = Math.max(minimums[i], Math.min(width, maxWidth)); });
  while (widths.reduce((total, width) => total + width, 0) > available) {
    const index = widths.reduce((best, width, i) => width > minimums[i] && (best < 0 || width > widths[best]) ? i : best, -1);
    if (index < 0) break;
    widths[index]--;
  }
  const pad = (value: string, width: number) => value + ' '.repeat(Math.max(0, width - stringWidth(value)));

  const separator = widths.map(w => '─'.repeat(w + 2)).join('┼');

  console.log(pc.dim('┌' + separator.replace(/┼/g, '┬') + '┐'));

  // Header
  const headerRow = headers.map((h, i) => ` ${pc.bold(pad(fit(h, widths[i]), widths[i]))} `).join(pc.dim('│'));
  console.log(pc.dim('│') + headerRow + pc.dim('│'));

  console.log(pc.dim('├' + separator + '┤'));

  // Rows
  for (const row of rows) {
    const rowStr = headers.map((_, i) => ` ${pad(fit(row[i] || '', widths[i]), widths[i])} `).join(pc.dim('│'));
    console.log(pc.dim('│') + rowStr + pc.dim('│'));
  }

  console.log(pc.dim('└' + separator.replace(/┼/g, '┴') + '┘'));
}

export function box(content: string, title?: string, options: { width?: number } = {}): void {
  const inputLines = content.split('\n').map(terminalText);
  title = title ? terminalText(title) : undefined;
  const width = Math.max(8, Math.min(options.width ?? terminalWidth(), Math.max(...inputLines.map((line) => stringWidth(line)), stringWidth(title || '')) + 4));
  const innerWidth = width - 4;
  const lines: string[] = [];
  for (const line of inputLines) {
    if (stringWidth(line) <= innerWidth) {
      lines.push(line);
      continue;
    }
    let current = '';
    let previous = '';
    for (const { segment } of graphemes.segment(line)) {
      if (current && stringWidth(current + segment) > innerWidth) {
        // Keep prose legible without changing spaces inside paths, and keep
        // closing punctuation with its preceding grapheme in CJK text.
        const space = current.lastIndexOf(' ');
        if (/^[。，、；：！？）》」』】]/u.test(segment) && current.length > previous.length && stringWidth(previous + segment) <= innerWidth) {
          lines.push(current.slice(0, -previous.length));
          current = previous;
        } else if (segment === ' ') {
          lines.push(current);
          current = '';
          continue;
        } else if (space > 0 && current[space - 1] !== ' ' && /[a-z0-9]/i.test(segment)) {
          lines.push(current.slice(0, space));
          current = current.slice(space + 1);
        } else {
          lines.push(current);
          current = '';
        }
      }
      current += segment;
      previous = segment;
    }
    if (current) lines.push(current);
  }
  const pad = (value: string) => value + ' '.repeat(Math.max(0, width - 3 - stringWidth(value)));

  const top = '╭' + '─'.repeat(width - 2) + '╮';
  const bottom = '╰' + '─'.repeat(width - 2) + '╯';

  console.log(pc.dim(top));
  if (title) {
    console.log(pc.dim('│') + ' ' + pc.bold(pad(fit(title, innerWidth))) + pc.dim('│'));
    console.log(pc.dim('│') + '─'.repeat(width - 2) + pc.dim('│'));
  }
  for (const line of lines) {
    console.log(pc.dim('│') + ' ' + pad(line) + pc.dim('│'));
  }
  console.log(pc.dim(bottom));
}
