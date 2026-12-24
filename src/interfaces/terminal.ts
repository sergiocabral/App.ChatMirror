import { clean } from '../core/model.ts';
import type { Sessions } from '../core/sessions.ts';

export function wrap(text: string, columns = process.stdout.columns || 80, indent = '') {
  const width = Math.max(12, columns - indent.length);
  const lines: string[] = [];
  let line = '';
  for (let word of clean(text).split(/\s+/)) {
    if (line && line.length + 1 + word.length > width) {
      lines.push(line);
      line = '';
    }
    while (word.length > width) {
      lines.push(word.slice(0, width));
      word = word.slice(width);
    }
    line = line ? line + ' ' + word : word;
  }
  if (line) lines.push(line);
  return lines.map((l) => indent + l).join('\n');
}

type Status = ReturnType<Sessions['status']>;
export function accountBlock(r: Status, columns = process.stdout.columns || 80) {
  const detail = (s: string) => wrap(s, columns, '  ');
  // Leave the alias intact for copying, even if the terminal soft-wraps it.
  return [
    clean(r.id),
    detail(r.provider + ' · ' + r.status),
    detail('History · ' + (r.syncing ? 'importing' : 'idle')),
    detail(r.messages + ' saved messages'),
    detail('Attachments · ' + r.pending + ' pending, ' + r.failed + ' failed'),
    ...(r.issue ? [detail('Warning · ' + r.issue)] : []),
  ].join('\n');
}
export const historyWindow = (since: number) =>
  since ? 'since ' + new Date(since).toISOString() : 'all available';
