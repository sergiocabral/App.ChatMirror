import { sessionDir } from '../core/disk.ts';
import type { Previews } from '../core/maintenance.ts';
import { check, dayMs, partly, type Account } from '../core/model.ts';
import { cutoff } from './cleanup.ts';
import type { Mirror } from './mirror.ts';

// An email is <mailbox>.<number>. Each file after the first is a record of its own, <mailbox>.<number>.<n>.
const emailId = (id: string) => id.split('.', 2).join('.');
// A copy outlives an email removed by another program for as long as most servers keep their Trash.
const kept = 30 * dayMs;

// Compare the archive with every ID in the inbox. Return the emails that need no further reading.
export function compare(m: Mirror, a: Account, ids: Set<string>) {
  type Item = { chat: string; id: string; deleted: number | null; retry: number };
  const rows = m.store.all<Item>(
    `SELECT chat,id,json_extract(data,'$.deleted') AS deleted,
  download='failed' OR (download='pending' AND pointer IS NULL) AS retry FROM messages WHERE account=?`,
    a.id,
  );
  const saved = new Set<string>(),
    incomplete = new Set<string>(),
    now = Date.now();
  m.store.tx(() => {
    for (const row of rows) {
      const id = emailId(row.id),
        here = ids.has(id);
      // An email back in the inbox is imported again, with its files.
      if (row.deleted && (here || row.deleted < now - kept)) m.drop(a, m.row(a, row.chat, row.id)!);
      else if (!here) m.deleted(a, row.chat, [row.id], now);
      // The first record is written last, so it vouches for the others.
      else if (row.id === id) saved.add(id);
      if (row.retry) incomplete.add(id);
    }
  });
  for (const id of incomplete) saved.delete(id);
  return saved;
}

type Selection = { chat?: string; message?: string; olderThan?: string };
function select(m: Mirror, a: Account, { chat, message, olderThan }: Selection, now: number) {
  const where = ['account=?'],
    params: (string | number)[] = [a.id];
  if (chat) {
    where.push('chat=?');
    params.push(chat);
  }
  if (message) {
    // The ID of any of its files selects the whole email.
    const id = emailId(message);
    where.push('(id=? OR (id>? AND id<?))');
    params.push(id, id + '.', id + '/');
  }
  if (olderThan) {
    where.push('at<?');
    params.push(cutoff(olderThan, now));
  }
  return m.store.all<{ chat: string; id: string; at: number; bytes: number; deleted: number | null }>(
    `SELECT chat,id,at,bytes,json_extract(data,'$.deleted') AS deleted FROM messages
  WHERE ${where.join(' AND ')} ORDER BY chat,id`,
    ...params,
  );
}

// The first call only counts. Its confirmation covers exactly those emails and lasts five minutes.
export async function deleteEmails(
  m: Mirror,
  previews: Previews,
  owner: string,
  a: Account,
  { confirmation: token, ...selection }: Selection & { confirmation?: string },
) {
  check(
    a.provider === 'email',
    'Only email accounts can delete at the provider. Use cleanup for local files.',
  );
  check(a.active !== -1, 'Reconnect a detached archive first.');
  check(selection.chat || selection.olderThan, 'Select a chat, one of its messages or a date.');
  check(!selection.message || selection.chat, 'Provide the chat of this message.');
  // Part of an ID would match other emails.
  check(!selection.message || /^\d+\.\d+(\.\d+)?$/.test(selection.message), 'Provide the entire message ID.');
  const now = previews.time(token);
  const rows = select(m, a, selection, now);
  const emails = [...new Set(rows.map((r) => emailId(r.id)))];
  const removed = new Set(rows.filter((r) => r.deleted).map((r) => emailId(r.id)));
  const at = rows.map((r) => r.at).sort((x, y) => x - y);
  const report = {
    account: a.id,
    ...selection,
    emails: emails.length,
    // They left the inbox before, or got another number there. Only the copy goes.
    alreadyRemoved: removed.size,
    attachments: rows.filter((r) => r.bytes).length,
    bytes: rows.reduce((total, r) => total + r.bytes, 0),
    oldest: at.length ? new Date(at[0]).toISOString() : null,
    newest: at.length ? new Date(at.at(-1)!).toISOString() : null,
  };
  if (!emails.length) return { ...report, confirmation: null, deleted: 0 };
  const items = rows.map((r) => [r.chat, r.id]);
  const confirmation = previews.verify({ owner, delete: a.id, items }, token);
  if (confirmation) return { ...report, confirmation, deleted: 0 };
  m.verify(a);
  const { discard } = await import('../providers/email.ts');
  const { moved, absent } = await discard(sessionDir(a.id), emails, removed);
  const gone = new Set([...moved, ...absent]);
  return partly(() => {
    if (m.store.account(a.id).active !== -1) {
      m.store.tx(() => {
        for (const r of select(m, a, selection, now))
          if (gone.has(emailId(r.id))) m.drop(a, m.row(a, r.chat, r.id)!);
      });
      m.flush(a, -1, true);
    }
    return { ...report, alreadyRemoved: absent.length, confirmation: null, deleted: moved.length };
  });
}
