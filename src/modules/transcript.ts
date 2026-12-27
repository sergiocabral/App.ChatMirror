import path from 'node:path';
import { check, clean, isoDay, reactionData, type RecordData, type Chat } from '../core/model.ts';
import { reactionSummary, reactionDetails } from './reactions.ts';
import { label, hash } from '../core/disk.ts';

export function mediaName(m: Pick<RecordData, 'chat' | 'id' | 'media'>) {
  const ext = path.extname(m.media!.name).toLowerCase();
  return (
    'attachments/' +
    hash(JSON.stringify([m.chat.id, m.id])).slice(0, 24) +
    '-' +
    label(path.basename(m.media!.name, ext)).replaceAll(' ', '_') +
    (/^\.[a-z0-9]{1,10}$/.test(ext) ? ext : '.bin')
  );
}
function quote(text: string) {
  return text
    .replace(/\r\n?|[\u2028\u2029]/g, '\n')
    .split('\n')
    .map((line) => '    ' + line)
    .join('\n');
}
const escapeTitle = (s: string) => clean(s).replace(/[\\\[\]<>!*_`]/g, '\\$&');
// The record as it is, and how to show the people in it.
export function render(m: RecordData, shown = m) {
  const { chat, text, versions, ...meta } = m;
  const lines: string[] = [];
  const counts: number[] = [];
  // The encoded metadata never includes message bodies or download keys.
  const body = (value: string) => {
    const indented = quote(value);
    lines.push(indented, '');
    counts.push(indented.split('\n').length);
  };
  for (const v of versions) {
    lines.push('Previously observed at ' + new Date(v.at).toISOString(), '');
    body(v.text);
  }
  body(text);
  const tag = Buffer.from(JSON.stringify([meta, versions.map((v) => v.at), counts])).toString('base64');
  const header = `## ${new Date(m.at).toISOString().slice(11, 19)} UTC — ${escapeTitle(m.mine ? 'Me' : shown.from)}`;
  const out = [header, `<!--cm ${tag}-->`, ''];
  if (m.replyTo) out.push('Reply to ' + escapeTitle(m.replyTo), '');
  if (m.edited) out.push('Edited ' + new Date(m.edited).toISOString(), '');
  if (m.deleted) out.push('Deleted at source · observed ' + new Date(m.deleted).toISOString(), '');
  if (m.trimmed) out.push('Text removed locally.', '');
  if (m.media) {
    const media = m.media;
    lines.push(
      media.file
        ? `[${escapeTitle(media.name)}](./${media.file})`
        : `Attachment · ${escapeTitle(media.name)} · ${media.removed ? 'removed locally' : media.error || 'pending'}`,
      '',
    );
  }
  if (shown.reactionHistory?.length) {
    const last = shown.reactionHistory.at(-1)!;
    const partial = last.type === 'snapshot' && last.partial ? ' (partial)' : '';
    lines.push(
      '**Reactions**' + partial + ' · ' + escapeTitle(reactionSummary(shown.reactions ?? [], !!partial)),
      '',
      '<details>',
      '<summary>Reaction history</summary>',
      '',
      ...reactionDetails(shown.reactionHistory).map((line) => '- ' + escapeTitle(line)),
      '',
      '</details>',
      '',
    );
  }
  return [...out, ...lines].join('\n') + '\n';
}

// A page without the names of people, which may have changed since it was written.
export const nameless = (page: string) => page.replace(/^(## \S+ UTC — |\*\*Reactions\*\*|- ).*$/gm, '$1');

export function parsePage(body: string, chat: Chat, day: string): RecordData[] {
  const records: RecordData[] = [];
  const sections = body.split(/^<!--cm /m);
  for (const chunk of sections.slice(1)) {
    const [meta, times, counts] = JSON.parse(
      Buffer.from(chunk.split('-->', 1)[0], 'base64').toString('utf8'),
    );
    const texts: string[] = [];
    const lines = chunk.split('\n');
    let i = 0;
    for (const n of counts) {
      while (i < lines.length && !lines[i].startsWith('    ')) i++;
      check(
        Number.isInteger(n) &&
          n > 0 &&
          i + n <= lines.length &&
          lines.slice(i, i + n).every((l) => l.startsWith('    ')),
        'Mirror page was modified. Restore it before reindexing.',
      );
      texts.push(
        lines
          .slice(i, i + n)
          .map((l) => l.slice(4))
          .join('\n'),
      );
      i += n;
    }
    const m: RecordData = {
      ...meta,
      chat,
      text: texts.pop()!,
      versions: texts.map((text, j) => ({ at: times[j], text })),
    };
    check(
      typeof m.id === 'string' &&
        isoDay(m.at) === day &&
        typeof m.text === 'string' &&
        ((!('reactions' in m) && !('reactionHistory' in m)) || reactionData.safeParse(m).success) &&
        (!m.media?.file || m.media.file === mediaName(m)),
      'Invalid mirror record.',
    );
    records.push(m);
  }
  check(records.length > 0, 'No message records on mirror page.');
  return records;
}
