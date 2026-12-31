import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setProfile } from '../src/core/access.ts';
import { sessionDir } from '../src/core/disk.ts';
import { dayMs, wait, type Pair } from '../src/core/model.ts';
import { Sessions } from '../src/core/sessions.ts';
import { Store } from '../src/core/store.ts';
import { Api } from '../src/interfaces/api.ts';
import { emailHeader, emailLogin, emailParts } from '../src/providers/email.ts';
import { decoded, htmlText, joinLines } from '../src/providers/email-text.ts';
import { ImapServer, type Mail, type Part } from './imap-fixture.ts';

type Report = {
  emails: number;
  alreadyRemoved: number;
  attachments: number;
  deleted: number;
  confirmation: string;
};
async function fixture(t: TestContext, server?: ImapServer) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cm-email-')));
  process.env.CHATMIRROR_HOME = path.join(tmp, 'state');
  const mail = server ?? (await new ImapServer().listen(t));
  const store = new Store();
  store.settings.mirror = path.join(tmp, 'mirror');
  const sessions = new Sessions(store);
  const api = new Api(sessions);
  t.after(async () => {
    await sessions.shutdown();
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  store.add('inbox', 'email', undefined, 0, 0);
  const account = () => store.account('inbox');
  const connect = (login: Partial<Pair> = mail.login) =>
    sessions.connect(account(), { ...login, ask: async () => '', show: () => {} });
  const root = path.join(tmp, 'mirror', 'Email', 'inbox');
  // Every file but the private marker, as paths without the hash of the sender's folder.
  const files = () =>
    fs
      .readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((f) => f.isFile() && f.name !== '.chatmirror.json')
      .map((f) => path.relative(root, path.join(f.parentPath, f.name)));
  const read = (name: string) =>
    fs.readFileSync(
      path.join(
        root,
        files().find((f) => f.endsWith(name))!,
      ),
    );
  const until = async (done: () => unknown, what = 'the expected state') => {
    for (const limit = Date.now() + 8000; !done(); await wait(20)) {
      assert.ok(Date.now() < limit, 'Timed out waiting for ' + what);
      sessions.tick();
    }
  };
  const idle = () => {
    const { syncing, pending } = sessions.status(account());
    return !syncing && !pending && !store.one('SELECT 1 FROM pages WHERE dirty=1');
  };
  const call = (op: string, args: Record<string, unknown> = {}, owner = 'owner') =>
    api.call(owner, op, { account: 'inbox', ...args }) as Promise<any>;
  const list = () =>
    store
      .all<{ data: string }>('SELECT data FROM messages ORDER BY at,id')
      .map((r) => JSON.parse(r.data) as { id: string; text: string; deleted?: number });
  return { tmp, mail, store, sessions, api, account, connect, root, files, read, until, idle, call, list };
}
const at = Date.UTC(2026, 0, 15, 12);
const attachment = (name: string, body: string | Buffer, mime = 'application/pdf'): Part => ({
  mime,
  body,
  name,
  encoding: 'base64',
  disposition: 'attachment',
});
const report: Mail = {
  from: 'Reports@Example.org',
  name: 'Example reports',
  subject: 'Relatório de janeiro',
  cc: ['bob@example.net'],
  at,
  content: {
    mime: 'multipart/mixed',
    parts: [
      {
        mime: 'multipart/alternative',
        parts: [
          {
            mime: 'text/plain',
            charset: 'iso-8859-1',
            body: Buffer.from('Olá, segue o relatório.', 'latin1'),
          },
          {
            mime: 'text/html',
            charset: 'iso-8859-1',
            body: Buffer.from('<meta charset="iso-8859-1"><p>Olá</p>', 'latin1'),
          },
        ],
      },
      attachment('January.pdf', Buffer.alloc(150001, 'pdf bytes \0\xff', 'latin1')),
      { mime: 'text/plain', charset: 'iso-8859-1', name: 'notes.txt', body: Buffer.from('é', 'latin1') },
    ],
  },
};

test('an inbox becomes one folder per sender with exact files and stays untouched', async (t) => {
  const { mail, connect, until, idle, files, read, list, call, root, sessions, account } = await fixture(t);
  mail.deliver(report);
  mail.deliver({ subject: 'Hi', at: at + 1000 });
  mail.deliver({
    from: '',
    at: at + 2000,
    content: { mime: 'text/html', body: '<h1>News</h1>Only <b>HTML</b>' },
  });
  await connect();
  await until(() => list().length === 5 && idle());
  const folders = [...new Set(files().map((f) => f.split('/')[0].slice(0, -11)))].sort();
  assert.deepEqual(folders, [
    'Example reports - reports_example.org',
    'ana_example.com - ana_example.com',
    'unknown_invalid - unknown_invalid',
  ]);
  assert.ok(read('January.pdf').equals(Buffer.alloc(150001, 'pdf bytes \0\xff', 'latin1')));
  assert.deepEqual(read('notes.txt'), Buffer.from('é', 'latin1'));
  const page = fs.readFileSync(
    path.join(
      root,
      files().find((f) => /^Example.*2026-01-15\.md$/.test(f))!,
    ),
    'utf8',
  );
  assert.match(page, /## 12:00:00 UTC — Example reports \\<Reports@Example\.org\\>/);
  assert.match(
    page,
    /Subject: Relatório de janeiro\n {4}To: inbox@example\.com\n {4}Cc: bob@example\.net\n {4}File 1 of 3\n {4}\n {4}Olá, segue o relatório\.\n\n\[January\.pdf\]\(\.\/attachments\//,
  );
  assert.match(page, /Subject: Relatório de janeiro\n {4}File 3 of 3\n\n\[message\.html\]/);
  // The page still declares its old encoding, so a byte order mark announces the converted text.
  const html = files().filter((f) => f.endsWith('message.html') && f.startsWith('Example'));
  assert.equal(
    fs.readFileSync(path.join(root, html[0]), 'utf8'),
    '\ufeff<meta charset="iso-8859-1"><p>Olá</p>',
  );
  assert.match(list().at(-1)!.text, /^Subject: \(none\)\n\nNews\n\nOnly HTML$/);

  // A new email arrives by itself. Asking again for everything adds nothing.
  mail.deliver({ subject: 'Live' });
  await until(() => list().length === 6 && idle(), 'the live email');
  await call('sync.resume');
  await until(idle);
  assert.equal(list().length, 6);
  assert.equal(sessions.status(account()).issue, '');
  assert.ok(mail.commands.includes('EXAMINE INBOX'));
  for (const command of mail.commands)
    assert.doesNotMatch(command, /^(SELECT|UID (STORE|MOVE|COPY)|STORE|EXPUNGE|CLOSE)|BODY\[/);

  // Receiving is the only direction, and a refused send leaves no receipt behind.
  await assert.rejects(
    call('messages.send', { target: 'bob@example.net', text: 'No', key: 'k' }),
    /only receive/,
  );
  await assert.rejects(call('messages.status', { key: 'k' }), /not found/);
  const { rows } = await call('chats.browse');
  assert.equal(rows[0].label, 'ana@example.com');
  assert.equal(rows[2].label, 'Example reports <reports@example.org>');
  assert.equal(rows[0].kind, 'Email');
});

test('emails removed elsewhere stay for 30 days, and a renumbered inbox is imported again', async (t) => {
  const { mail, connect, until, idle, files, list, store, sessions, account } = await fixture(t);
  const kept = mail.deliver({ subject: 'Stays', from: 'bob@example.net', at });
  const removed = mail.deliver(report);
  await connect();
  await until(() => list().length === 4 && idle());
  mail.expunge(removed);
  await until(() => list().filter((m) => m.deleted).length === 3 && idle(), 'the marks');
  assert.ok(files().some((f) => f.endsWith('January.pdf')));

  const age = (days: number) =>
    store.run(
      "UPDATE messages SET data=json_set(data,'$.deleted',?) WHERE json_extract(data,'$.deleted')>0",
      Date.now() - days * dayMs,
    );
  age(29);
  mail.deliver({ subject: 'Another', from: 'bob@example.net' });
  await until(() => list().length === 5 && idle());
  age(31);
  mail.deliver({ subject: 'And another', from: 'bob@example.net' });
  await until(() => list().length === 3 && idle(), 'the expiry');
  // The sender had nothing else, so its folder leaves too.
  assert.ok(files().every((f) => f.startsWith('bob')));
  assert.equal(store.all('SELECT chat FROM chats').length, 1);

  // The same emails under new numbers are new copies. The old ones follow the same 30 days.
  mail.validity = 8;
  mail.drop();
  await until(() => sessions.states.get('inbox') === 'retrying');
  await sessions.connect(account());
  await until(() => list().length === 6 && idle(), 'the new copies');
  assert.equal(list().filter((m) => m.deleted && m.id.startsWith('7.')).length, 3);

  // A server restored from a copy brings the first numbers back.
  mail.validity = 7;
  mail.drop();
  await until(() => sessions.states.get('inbox') === 'retrying');
  await sessions.connect(account());
  await until(() => list().filter((m) => !m.deleted).length === 3 && idle(), 'the old numbers');
  assert.ok(list().some((m) => m.id === '7.' + kept && !m.deleted));
});

test('deletion previews, moves to the Trash and removes the local copies', async (t) => {
  const { mail, connect, until, idle, files, list, call, store, sessions, account } = await fixture(t);
  mail.deliver(report);
  mail.deliver({ subject: 'Old', at });
  mail.deliver({ subject: 'Recent' });
  mail.deliver({ subject: 'Other', from: 'bob@example.net' });
  await connect();
  await until(() => list().length === 6 && idle());
  setProfile('reader', { accounts: ['inbox'], chats: {}, permissions: ['read', 'download', 'sync'] });
  setProfile('cleaner', {
    accounts: ['inbox'],
    chats: { inbox: ['ana@example.com'] },
    permissions: ['read', 'cleanup'],
  });
  const remove = (args: Record<string, unknown>, owner?: string): Promise<Report> =>
    call('messages.delete', args, owner);

  await assert.rejects(remove({}), /Select a chat/);
  await assert.rejects(remove({ message: '7.1', olderThan: '1d' }), /chat of this message/);
  await assert.rejects(remove({ chat: 'ana@example.com' }, 'reader'), /Permission denied/);
  await assert.rejects(remove({ olderThan: '30d' }, 'cleaner'), /outside this profile/);
  await assert.rejects(remove({ chat: 'bob@example.net' }, 'cleaner'), /outside this profile/);
  assert.deepEqual(await remove({ chat: 'nobody@example.com' }), {
    account: 'inbox',
    chat: 'nobody@example.com',
    emails: 0,
    attachments: 0,
    bytes: 0,
    alreadyRemoved: 0,
    oldest: null,
    newest: null,
    confirmation: null,
    deleted: 0,
  });

  // Any record of an email selects all of it. Only its own preview confirms it.
  const one = { chat: 'reports@example.org', message: '7.1.02' };
  const preview = await remove(one);
  assert.deepEqual([preview.emails, preview.attachments, preview.deleted], [1, 3, 0]);
  await assert.rejects(remove({ olderThan: '30d', confirmation: preview.confirmation }), /Preview again/);
  await assert.rejects(remove({ ...one, confirmation: preview.confirmation }), /Preview again/);
  assert.equal(mail.mails.length, 4);
  const { confirmation } = await remove(one);
  assert.equal((await remove({ ...one, confirmation })).deleted, 1);
  assert.equal(mail.trash.length, 1);
  assert.ok(files().every((f) => !f.startsWith('Example')));
  assert.ok(mail.commands.includes('UID MOVE 1 "Old mail"') || mail.commands.includes('UID MOVE 1 Old mail'));

  // By age, on an account paused by its quota, including a copy whose email already left.
  mail.expunge(4);
  await until(() => list().some((m) => m.deleted) && idle());
  store.run("UPDATE messages SET at=? WHERE id='7.4'", at);
  sessions.m.low(account());
  await until(() => !sessions.clients.size);
  const old = await remove({ olderThan: '30d' });
  assert.deepEqual([old.emails, old.alreadyRemoved, old.deleted], [2, 1, 0]);
  const done = await remove({ olderThan: '30d', confirmation: old.confirmation });
  assert.deepEqual([done.emails, done.alreadyRemoved, done.deleted], [2, 1, 1]);
  assert.deepEqual(
    mail.mails.map((m) => m.uid),
    [3],
  );
  assert.deepEqual(
    list().map((m) => m.id),
    ['7.3'],
  );

  // Never delete for good.
  const last = { chat: 'ana@example.com' };
  const refused = async (reason: RegExp) =>
    assert.rejects(remove({ ...last, confirmation: (await remove(last)).confirmation }), reason);
  mail.hasTrash = false;
  await refused(/no Trash/);
  mail.hasTrash = true;
  mail.capabilities = 'IMAP4rev1 SPECIAL-USE';
  await refused(/cannot move single emails/);
  assert.equal(mail.mails.length, 1);
  assert.equal(list().length, 1);
  store.add('phone', 'whatsapp', undefined, 30, 0);
  await assert.rejects(call('messages.delete', { account: 'phone', olderThan: '30d' }), /Only email/);
});

test('an email that leaves makes room at once for a file that waits', async (t) => {
  const { mail, store, connect, until, call } = await fixture(t);
  await call('accounts.configure', { quota: 300000 });
  const deliver = (name: string) => {
    const file = attachment('plan.pdf', Buffer.alloc(200000, 'x'));
    const content = { mime: 'multipart/mixed', parts: [{ mime: 'text/plain', body: 'The plan' }, file] };
    mail.deliver({ from: name + '@example.com', subject: 'Plan', content });
  };
  const waits = (name: string) =>
    store.one<{ error: string | null }>(
      "SELECT json_extract(data,'$.media.error') error FROM messages WHERE chat=? AND download IN ('','pending')",
      name + '@example.com',
    )?.error;
  deliver('ana');
  await connect();
  await until(() => waits('ana') === null);
  deliver('bob');
  await until(() => waits('bob') === 'waiting for space');
  const { confirmation } = await call('messages.delete', { chat: 'ana@example.com' });
  await call('messages.delete', { chat: 'ana@example.com', confirmation });
  await until(() => waits('bob') === null);
});
test('a deletion never counts an email that is still in the inbox', async (t) => {
  const { mail, connect, until, idle, list, call, sessions, account } = await fixture(t);
  mail.deliver({ subject: 'First' });
  mail.deliver({ subject: 'Second' });
  await connect();
  await until(() => list().length === 2 && idle());
  const chat = { chat: 'ana@example.com' };
  const remove = async (): Promise<Report> => {
    const { confirmation } = await call('messages.delete', chat);
    return call('messages.delete', { ...chat, confirmation });
  };
  // Half of an ID is not a selection of the entire inbox.
  for (const message of ['7', '7.', '.1', '7.1x', '7/1'])
    await assert.rejects(call('messages.delete', { ...chat, message }), /entire message ID/);

  mail.unlisted.add(1);
  await assert.rejects(remove(), /interrupted/);
  mail.unlisted.clear();
  await call('sync.pause');
  mail.validity = 8;
  await assert.rejects(remove(), /renumbered this inbox.*Nothing was deleted/);
  assert.equal(mail.mails.length, 2);
  assert.ok(!mail.commands.some((c) => c.startsWith('UID MOVE')));
  assert.deepEqual(
    list().map((m) => [m.id, m.deleted]),
    [
      ['7.1', undefined],
      ['7.2', undefined],
    ],
  );

  // Once compared again, a copy under an old number goes alone. Its email is not counted as deleted.
  await call('sync.resume');
  await until(() => sessions.status(account()).status === 'connected' && list().length === 4 && idle());
  const copy = { ...chat, message: '7.1' };
  const { confirmation } = await call('messages.delete', copy);
  const alone = await call('messages.delete', { ...copy, confirmation });
  assert.deepEqual([alone.alreadyRemoved, alone.deleted, mail.mails.length], [1, 0, 2]);
  const rest = await remove();
  assert.deepEqual([rest.alreadyRemoved, rest.deleted, mail.mails.length], [1, 2, 0]);
  assert.equal(mail.trash.length, 2);
  assert.equal(list().length, 0);
});

test('other changes in the inbox neither invent nor lose an email', async (t) => {
  const { mail, connect, until, idle, list, store, sessions, account } = await fixture(t);
  mail.deliver({ subject: 'First' });
  mail.deliver({ subject: 'Second' });
  await connect();
  await until(() => list().length === 2 && idle());
  // Another program reads an old email while a new one is described.
  for (const noise of ['UID 1 FLAGS (\\Seen)', 'FLAGS (\\Seen)', 'UID 3 FLAGS (\\Seen)']) {
    mail.noise = `* 1 FETCH (${noise})`;
    const count = list().length;
    mail.deliver({ subject: 'Live' });
    await until(() => list().length > count && idle());
  }
  mail.noise = undefined;
  assert.deepEqual(
    list().map((m) => m.id),
    ['7.1', '7.2', '7.3', '7.4', '7.5'],
  );
  assert.deepEqual(
    store.all<{ chat: string }>('SELECT chat FROM chats').map((c) => c.chat),
    ['ana@example.com'],
  );

  const first = mail.expunge(1);
  await until(() => list().some((m) => m.deleted) && idle());
  mail.restore(first);
  await until(() => list().length === 5 && list().every((m) => !m.deleted) && idle(), 'the return');
  assert.equal(sessions.status(account()).issue, '');
});

test('text keeps its letters, its end and nothing that a terminal obeys', async (t) => {
  const { mail, connect, until, idle, list, files, root } = await fixture(t);
  const latin = (text: string) => Buffer.from(text, 'latin1');
  const page = '<meta charset="iso-8859-1"><p>Olá, ação</p>';
  const mebibyte = 1024 ** 2;
  const mails: Record<string, Part> = {
    late: { mime: 'text/plain', body: ' '.repeat(mebibyte) + 'The end' },
    blank: { mime: 'text/plain', body: 'Start' + '\r\n'.repeat(mebibyte / 2) + 'The end' },
    plain: { mime: 'text/plain', body: latin('Olá, ação') },
    html: { mime: 'text/html', body: latin(page) },
    quotes: { mime: 'text/html', charset: 'iso-8859-1', body: latin('\x93Olá\x94 \x80 5') },
    escape: { mime: 'text/html', body: 'a\x1b[2Jb&#27;]0;x&#7;c&#x9b;d' },
    flowed: {
      mime: 'text/plain',
      format: 'flowed',
      body: 'One \r\nline\r\n From two\r\n> quoted \r\n> text\r\n-- \r\nAna',
    },
  };
  for (const [name, content] of Object.entries(mails))
    mail.deliver({ from: name + '@example.com', subject: name, content });
  await connect();
  await until(() => list().length === 7 && idle());
  const text = Object.fromEntries(
    list().map((m) => {
      const [subject, ...rest] = m.text.split('\n\n');
      return [subject.slice('Subject: '.length), rest.join('\n\n')];
    }),
  );
  assert.deepEqual(text, {
    late: '[Continues in the attached file]',
    blank: 'Start\n\n[Continues in the attached file]',
    plain: 'Olá, ação',
    html: 'Olá, ação',
    quotes: '“Olá” € 5',
    escape: 'a[2Jb]0;xc›d',
    flowed: 'One line\nFrom two\n> quoted \n> text\n-- \nAna',
  });
  const file = (name: string) =>
    fs.readFileSync(
      path.join(
        root,
        files().find((f) => f.startsWith(name) && f.includes('message.'))!,
      ),
    );
  assert.ok(file('late').equals(Buffer.from(mails.late.body!)));
  assert.ok(file('blank').equals(Buffer.from(mails.blank.body!)));
  // Without a declared encoding the page keeps its own bytes, which its own declaration describes.
  assert.ok(file('html').equals(latin(page)));
  assert.equal(file('quotes').toString(), '\ufeff“Olá” € 5');
  for (const name of files().filter((f) => f.endsWith('.md')))
    assert.doesNotMatch(fs.readFileSync(path.join(root, name), 'utf8'), /[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
});

test('emails covered by a local cleanup are not read again', async (t) => {
  const { mail, connect, until, idle, list, call } = await fixture(t);
  mail.deliver({ ...report, at });
  mail.deliver({ subject: 'Old', at });
  mail.deliver({ subject: 'Recent' });
  await connect();
  await until(() => list().length === 5 && idle());
  const [{ confirmation }] = await call('cleanup.preview', { olderThan: '7d', part: 'all' });
  await call('cleanup.confirm', { confirmation });
  assert.equal(list().length, 1);
  mail.commands.length = 0;
  await call('sync.resume');
  await until(idle);
  assert.equal(list().length, 1);
  assert.ok(mail.commands.some((c) => c.includes('ENVELOPE')));
  assert.ok(!mail.commands.some((c) => c.includes('BODY.PEEK')));
  assert.equal(mail.mails.length, 3);
});

test('a cleanup of texts still keeps files, including the one that a long text takes', async (t) => {
  const { mail, connect, until, idle, list, read, call } = await fixture(t);
  mail.deliver({ subject: 'Old', at });
  await connect();
  await until(() => list().length === 1 && idle());
  const [{ confirmation }] = await call('cleanup.preview', { olderThan: '7d', part: 'text' });
  await call('cleanup.confirm', { confirmation });
  assert.equal(list().length, 0);
  mail.deliver({ subject: 'Short', at });
  mail.deliver({ subject: 'Long', at, content: { mime: 'text/plain', body: 'word '.repeat(14000) } });
  mail.deliver({ subject: 'Recent' });
  await until(() => list().length === 2 && idle());
  assert.deepEqual(
    list().map((m) => [m.id, m.text]),
    [
      ['7.3', ''],
      ['7.4', 'Subject: Recent\n\nHello'],
    ],
  );
  assert.equal(read('message.txt').toString(), 'word '.repeat(14000));
});

test('a login is saved only when it works, and a refused one waits for a person', async (t) => {
  const { mail, connect, sessions, account, until } = await fixture(t);
  const file = path.join(sessionDir('inbox'), 'login.json');
  await assert.rejects(connect({ ...mail.login, server: 'not a server' }), /Enter an IMAP server/);
  await assert.rejects(connect({ ...mail.login, password: 'wrong' }), /refused this user or password/);
  assert.ok(!fs.existsSync(file));
  // The account stays, so only the login has to be typed again.
  assert.equal(sessions.status(account()).status, 'login required');
  mail.refusal = '[UNAVAILABLE] Too many logins';
  await assert.rejects(connect(), /server is busy/);
  mail.refusal = undefined;
  const other = await new ImapServer({ trusted: false }).listen(t);
  await assert.rejects(connect(other.login), /valid certificate/);
  assert.equal(other.logins, 0);

  await connect();
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(account().identity, 'inbox@example.com');
  // The server asks to come back later. The connection returns by itself.
  mail.refusal = '[UNAVAILABLE] Too many logins';
  mail.drop();
  await until(() => sessions.states.get('inbox') === 'retrying');
  await assert.rejects(sessions.connect(account()));
  assert.equal(sessions.states.get('inbox'), 'retrying');
  // Nobody loses a working login by typing another one wrong.
  await assert.rejects(connect({ ...mail.login, password: 'wrong' }), /refused|busy/);
  assert.equal(sessions.states.get('inbox'), 'retrying');
  // Nor by typing the one of another mailbox.
  const saved = fs.readFileSync(file, 'utf8');
  const second = await new ImapServer().listen(t);
  second.user = 'other@example.com';
  await assert.rejects(connect({ ...second.login, user: second.user }), /Identity differs/);
  assert.equal(fs.readFileSync(file, 'utf8'), saved);
  // The password changed. Trying again could block the address of this machine.
  mail.refusal = undefined;
  mail.password = 'another secret';
  await assert.rejects(sessions.connect(account()), /refused this user or password/);
  assert.equal(sessions.status(account()).status, 'login required');
  assert.equal(sessions.retry.size, 0);
  assert.ok(fs.existsSync(file));
  assert.doesNotMatch(mail.commands.join('\n'), /secret/);
});

test('an email with a broken description arrives as its original, and the others are unaffected', async (t) => {
  const { mail, connect, until, idle, list, files, root, sessions, account } = await fixture(t);
  mail.deliver({ subject: 'Before' });
  const broken = mail.deliver({ ...report, at: Date.now() });
  mail.mails.at(-1)!.envelope = '("unterminated';
  const unclear = mail.deliver({ ...report, at: Date.now() });
  mail.mails.at(-1)!.structure = '("text" "plain"';
  let content: Part = { mime: 'text/plain', body: 'Deep' };
  for (let i = 0; i < 150; i++) content = { mime: 'multipart/mixed', parts: [content] };
  mail.deliver({ subject: 'Nested', content });
  await connect();
  await until(() => list().length === 4 && idle());
  const item = (uid: number) => list().find((m) => m.id === '7.' + uid)!;
  assert.equal(item(broken).text, 'Subject: (none)');
  // A structure alone does not hide the sender nor the subject.
  assert.match(item(unclear).text, /^Subject: Relatório de janeiro\n/);
  assert.ok(files().some((f) => f.startsWith('Example reports') && f.endsWith('message.eml')));
  const original = files().find((f) => f.startsWith('unknown') && f.endsWith('message.eml'))!;
  const text = fs.readFileSync(path.join(root, original), 'utf8');
  assert.match(text, /^From: Reports@Example\.org\r\n[^]*filename="January\.pdf"/);
  assert.equal(sessions.status(account()).issue, '');
});

test('a renamed or detached inbox comes back without duplicates', async (t) => {
  const { tmp, mail, connect, until, idle, files, list, store, sessions, call } = await fixture(t);
  const removed = mail.deliver(report);
  mail.deliver({ subject: 'Kept' });
  await connect();
  await until(() => list().length === 4 && idle());
  mail.expunge(removed);
  await until(() => list().filter((m) => m.deleted).length === 3 && idle());
  const before = files().sort(),
    records = list();

  const rename = { newAlias: 'post' };
  const { confirmation } = await call('accounts.rename', rename);
  await call('accounts.rename', { ...rename, confirmation });
  const post = () => store.account('post');
  await until(() => sessions.status(post()).status === 'connected' && !sessions.status(post()).syncing);
  assert.equal(post().root, path.join(tmp, 'mirror', 'Email', 'post'));
  assert.equal(store.usage('post').messages, 4);

  // Only the files stay. The index comes back from the pages, with the marks of removed emails.
  await call('accounts.remove', { account: 'post', keep: 'files', confirm: 'post' });
  assert.ok(!fs.existsSync(sessionDir('post')));
  assert.equal(list().length, 0);
  await assert.rejects(call('messages.delete', { account: 'post', olderThan: '1d' }), /detached archive/);
  await assert.rejects(sessions.connect(post()), /Reconnect in the local menu/);
  await sessions.connect(post(), { ...mail.login, ask: async () => '', show: () => {} });
  await until(() => !sessions.status(post()).syncing && !sessions.status(post()).pending);
  assert.deepEqual(list(), records);
  assert.deepEqual(
    fs
      .readdirSync(post().root, { recursive: true, withFileTypes: true })
      .filter((f) => f.isFile() && f.name !== '.chatmirror.json')
      .map((f) => path.relative(post().root, path.join(f.parentPath, f.name)))
      .sort(),
    before,
  );
});

test('a connection lost during a download never leaves a partial file', async (t) => {
  const { mail, connect, until, idle, list, read, files, sessions, account, call } = await fixture(t);
  mail.cut = '2';
  mail.deliver(report);
  await connect();
  await until(() => sessions.states.get('inbox') === 'retrying', 'the lost connection');
  assert.ok(!files().some((f) => f.endsWith('January.pdf')));
  await sessions.connect(account());
  await until(() => files().some((f) => f.endsWith('January.pdf')) && idle());
  assert.equal(read('January.pdf').length, 150001);
  assert.equal(list().length, 3);
  // A lost connection while reading the text imports the email later, once.
  mail.cut = 'TEXT';
  mail.deliver({ subject: 'Long', content: { mime: 'text/plain', body: 'word '.repeat(50000) } });
  await until(() => sessions.states.get('inbox') === 'retrying');
  assert.equal(list().length, 3);
  await sessions.connect(account());
  await until(() => list().length === 4 && idle());
  const long = list().at(-1)!.text;
  assert.ok(long.length < 66000 && long.endsWith('[Continues in the attached file]'));
  assert.equal(read('message.txt').toString().trim(), 'word '.repeat(50000).trim());
  assert.equal((await call('messages.search', { text: 'Long' })).length, 1);
});

test('the menu adds an inbox without showing the password and deletes after a typed alias', async (t) => {
  const mail = await new ImapServer().listen(t);
  mail.deliver({ subject: 'First' });
  mail.deliver({ subject: 'Second' });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-email-menu-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const app = spawn(path.resolve('bin/chatmirror'), [], {
    env: {
      ...process.env,
      HOME: tmp,
      CHATMIRROR_HOME: path.join(tmp, 'state'),
      NODE_EXTRA_CA_CERTS: mail.file,
    },
  });
  t.after(() => app.kill());
  let output = '',
    transcript = '';
  app.stdout.on('data', (chunk) => {
    output += chunk;
    transcript += chunk;
  });
  const type = async (prompt: string, ...lines: string[]) => {
    for (const limit = Date.now() + 8000; !output.includes(prompt); await wait(20))
      assert.ok(Date.now() < limit, `Missing "${prompt}" in ${output}`);
    output = output.slice(output.indexOf(prompt) + prompt.length);
    if (lines.length) app.stdin.write(lines.join('\n') + '\n');
  };
  await type('Connect an account?', 'y', '3', 'reports');
  await type('This account never');
  await type('Email/reports]: ', '');
  await type('(0 = all available) [0]: ', '');
  await type('Mirror quota', '');
  await type('IMAP server', mail.address);
  await type('User', mail.user);
  await type('Password: ', mail.password);
  await type('Connected.', 'n');
  while (!transcript.includes('2 saved messages')) {
    await type('> ', '');
    await wait(50);
  }
  await type('> ', 'm', 'reports');
  await type('[D] Delete: ', 'd', 'ana@example.com', '', '');
  await type('Type reports to confirm: ', 'no');
  await type('> ', 'm', 'reports', 'd', 'ana@example.com', '7.1');
  await type('Type reports to confirm: ', 'reports');
  await type('"deleted": 1', 'q');
  await once(app, 'exit');
  assert.ok(!transcript.includes(mail.password));
  assert.deepEqual(
    mail.trash.map((m) => m.uid),
    [1],
  );
});

test('server, sender and structure are read strictly', () => {
  const login = { user: 'ana@example.com', password: 'x' };
  assert.deepEqual(emailLogin({ ...login, server: 'IMAP.Example.com' }), {
    ...login,
    host: 'imap.example.com',
    port: 993,
  });
  for (const server of ['', 'imap.example.com:0', 'imap.example.com:99999', 'https://example.com', 'a b'])
    assert.throws(() => emailLogin({ ...login, server }), /Enter an IMAP server/);
  assert.throws(() => emailLogin({ ...login, server: 'example.com', user: 'a\r\nb' }), /Enter the user/);

  const header = emailHeader(
    {
      from: [{ name: 'A\u202e\r\nB', address: 'ANA@example.com' }],
      to: Array.from({ length: 30 }, (_, i) => ({ address: `p${i}@example.com` })),
      subject: 'x'.repeat(5000),
    },
    'inbox@example.com',
  );
  assert.equal(header.chat.id, 'ana@example.com');
  assert.equal(header.from, 'A B <ANA@example.com>');
  assert.equal(header.subject.length, 'Subject: '.length + 1000);
  assert.match(header.recipients[0], /p19@example\.com and 10 more$/);
  for (const address of ['', 'no address', 'a@b\n@c', 'x'.repeat(300) + '@example.com'])
    assert.equal(emailHeader({ from: [{ address }] }, '').chat.id, 'unknown@invalid');

  const text = { type: 'text/plain', size: 5 },
    file = { type: 'application/zip', size: 90, disposition: 'attachment' };
  assert.deepEqual(emailParts(file).files, [
    { pointer: 'TEXT', mime: 'application/zip', name: 'attachment-1.zip' },
  ]);
  const named = { ...file, part: '2', dispositionParameters: { filename: '../../etc/a\u0000b' } };
  assert.equal(
    emailParts({ type: 'multipart/mixed', childNodes: [text, named] }).files[0].name,
    '.._.._etc_a b.zip',
  );
  // Too many parts or no structure at all. The original has everything.
  const original = [{ pointer: 'source', mime: 'message/rfc822', name: 'message.eml' }];
  assert.deepEqual(emailParts().files, original);
  const many = emailParts({ type: 'multipart/mixed', childNodes: [text, ...Array(51).fill(file)] });
  assert.deepEqual(many.files, original);
  assert.equal(many.plain, 'TEXT');
});

test('text is decoded with a missing, wrong, old or broken encoding', () => {
  const sample = 'Olá, ação';
  const utf8 = Buffer.from(sample);
  const latin = Buffer.from(sample, 'latin1');
  const join = (...parts: (Buffer | string)[]) => Buffer.concat(parts.map((p) => Buffer.from(p as string)));
  for (const charset of [
    undefined,
    ...['', 'utf-8', 'UTF_8', 'us-ascii', 'x-unknown', 'base-64', 'cesu-8', 'iso-8859-1'],
  ]) {
    if (charset !== 'iso-8859-1') assert.equal(decoded(utf8, charset), sample);
    assert.equal(decoded(latin, charset), sample);
  }
  // A few broken characters do not change the others, not even with an old tag in the page.
  const tag = (charset: string) => `<meta http-equiv=Content-Type content="text/html; charset=${charset}">`;
  for (const charset of [undefined, 'utf-8'])
    assert.equal(
      decoded(join(tag('iso-8859-1'), utf8, latin.subarray(2, 3), '!'), charset),
      tag('iso-8859-1') + sample + '\ufffd!',
    );
  assert.equal(decoded(utf8.subarray(0, -2)), 'Olá, aç');

  // Old names, loose spellings and encodings that browsers dropped.
  const russian = Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]);
  for (const charset of ['windows-1251', 'windows1251', 'CP-1251']) {
    assert.equal(decoded(russian, charset), 'Привет');
    assert.equal(decoded(join(tag(charset), russian)), tag(charset) + 'Привет');
  }
  assert.equal(decoded(Buffer.from([0x4f, 0x6c, 0xa0]), 'cp850'), 'Olá');
  assert.equal(decoded(Buffer.from('Ol+AOE-'), 'utf-7'), 'Olá');
  assert.equal(decoded(Buffer.from('\x1b$B$3$s$K$A$O\x1b(B'), 'iso-2022-jp'), 'こんにちは');

  // UTF-16 has two orders, with or without a mark. No readable tag can declare it.
  const little = Buffer.from(sample.repeat(3), 'utf16le');
  const big = Buffer.from(little).swap16();
  for (const charset of ['utf-16', 'unicode', 'UCS-2']) {
    assert.equal(decoded(little, charset), sample.repeat(3));
    assert.equal(decoded(big, charset), sample.repeat(3));
    assert.equal(decoded(join(Buffer.from([0xfe, 0xff]), big.subarray(0, 6)), charset), 'Olá');
    assert.equal(decoded(join(tag(charset), latin)), tag(charset) + sample);
  }
  assert.equal(decoded(little, 'utf-16le'), sample.repeat(3));
  assert.equal(decoded(big, 'utf-16be'), sample.repeat(3));
});

test('text becomes readable, and hostile text takes linear time', () => {
  assert.equal(
    htmlText(
      '<title>Hidden</title><style>p{}</style><h1>Total&nbsp;&amp; more</h1><p>One<br>two</p>' +
        '<ul><li>a<li>b</ul><table><tr><td>x</td><td>y</td></tr></table><script>alert("<p>")</script>end',
    ),
    'Total & more\n\nOne\ntwo\n\na\nb\n\nx y\n\nend',
  );
  assert.equal(htmlText('<!-- <p>no</p> --><style/>yes'), 'yes');
  const size = 1024 ** 2;
  for (const item of [
    '<b>',
    '</b>',
    '<p>',
    '<',
    '&',
    '&amp;',
    '<!--',
    '<a href="',
    '<script',
    '<br>',
    ' ',
    '<td>',
  ]) {
    const start = performance.now();
    htmlText(item.repeat(size / item.length));
    assert.ok(performance.now() - start < 1500, 'Slow for ' + item);
  }
  assert.equal(
    joinLines('One \nline\n\n Two \n> quote \n> end \n-- \nAna', ' '),
    'One line\n\nTwo \n> quote \n> end \n-- \nAna',
  );
  assert.equal(joinLines('Un \nbroken', ''), 'Unbroken');
  for (const item of ['a', '>', ' ', ' \n', '> \n', '-- \n', '<meta ']) {
    const start = performance.now(),
      text = item.repeat(size / item.length);
    joinLines(text, ' ');
    joinLines('>' + text + ' \n', ' ');
    decoded(Buffer.from(text + '\xff', 'latin1'));
    assert.ok(performance.now() - start < 1500, 'Slow for ' + item);
  }
});
