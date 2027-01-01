import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync, spawnSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { setProfile, access } from '../src/core/access.ts';
import { Store } from '../src/core/store.ts';
import { Sessions } from '../src/core/sessions.ts';
import { Api } from '../src/interfaces/api.ts';
import { listen } from '../src/interfaces/ipc.ts';
import { filePath, sessionDir } from '../src/core/disk.ts';
import { consolidate } from '../src/modules/consolidate.ts';
import { observe } from '../src/modules/addresses.ts';
import { choose, plan, type Choice } from '../src/modules/keeping.ts';
import { Reactions, type Arrival } from '../src/modules/arrivals.ts';
import { FolderMissing, inOrder, Mirror, record } from '../src/modules/mirror.ts';
import { parsePage } from '../src/modules/transcript.ts';
import { isoDay, Partly, type Account, type Message } from '../src/core/model.ts';

const phone = '12025550123@s.whatsapp.net',
  lid = '98765@lid',
  account = 'demo',
  at = Date.UTC(2026, 1, 1);
const cmd = path.resolve('bin/chatmirror');
function msg(chat: string, id: string, delta = 0): Message {
  return {
    id,
    chat: { id: chat, name: chat === phone ? 'Example' : chat, kind: 'user' },
    mine: false,
    from: 'Example',
    at: at + delta,
    text: 'Item ' + id,
  };
}
function fixture(t: test.TestContext) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-archive-'));
  process.env.CHATMIRROR_HOME = path.join(tmp, 'state');
  const s = new Store();
  t.after(() => {
    s.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  s.add(account, 'whatsapp', path.join(tmp, 'archive'), 0, 0);
  s.run('DELETE FROM unified');
  s.run("UPDATE accounts SET identity='saved',active=1");
  const a = s.account(account),
    m = new Mirror(s);
  m.verify(a, true);
  // There may be a backup made of links.
  fs.linkSync(path.join(a.root, '.chatmirror.json'), path.join(tmp, 'backup.json'));
  fs.mkdirSync(sessionDir(a.id));
  const db = new DatabaseSync(path.join(sessionDir(a.id), 'auth.sqlite'));
  db.exec('CREATE TABLE signal_keys(type TEXT,id TEXT,value TEXT)');
  for (const [k, v] of [
    ['12025550123', '98765'],
    ['98765_reverse', '12025550123'],
    ['12025550124', '222'],
    ['222_reverse', '12025550124'],
    ['333_reverse', '444'],
    ['444', '555'],
  ])
    db.prepare("INSERT INTO signal_keys VALUES('lid-mapping',?,?)").run(k, JSON.stringify(v));
  db.close();
  return { m, s, a, tmp };
}

test('migration rebuilds verified singles and pairs, media, history, receipts and restrictions', async (t) => {
  const { m, s, a } = fixture(t);
  m.ingest(a, { ...msg(phone, 'later', 3000), from: phone });
  m.edit(a, phone, 'later', 'edited', at + 4000);
  m.react(a, phone, 'later', { type: 'actor', actor: { id: phone }, observedAt: at + 5000, emoji: '👍' });
  m.ingest(a, {
    ...msg(phone, 'media', 2000),
    media: { name: 'demo.jpg', mime: 'image/jpeg', size: 4 },
    pointer: 'test',
  });
  await m.fetchOne(
    a,
    {
      async download() {
        return Readable.from([Buffer.from('test')]);
      },
    },
    () => true,
  );
  m.ingest(a, msg(lid, 'first'));
  m.ingest(a, msg('222@lid', 'only'));
  m.ingest(a, msg('333@lid', 'unverified'));
  m.ingest(a, msg('111@g.us', 'group'));
  // Nobody has to write the pages first.
  s.run(
    "INSERT INTO requests VALUES(?, 'request','signature','accepted',?)",
    account,
    JSON.stringify({ chat: phone, id: 'later' }),
  );
  setProfile('reader', { accounts: [account], permissions: ['read'], chats: { demo: [phone, lid] } });
  const preview = consolidate(s, a);
  assert.deepEqual(
    [preview.split, preview.single, preview.folders, preview.attachments, preview.unverified],
    [1, 1, 3, 1, 1],
  );
  assert.ok(preview.confirmation);
  assert.equal(preview.conflicts.length, 0);
  assert.equal(s.usage(account).messages, 6);
  const old = m.dir(a, phone);
  assert.ok(consolidate(s, a, preview.confirmation).applied);
  assert.ok(!fs.existsSync(old));
  assert.deepEqual(access('reader').chats.demo, [lid]);
  const receipt = s.one<{ result: string; signature: string }>('SELECT * FROM requests')!;
  assert.equal(JSON.parse(receipt.result).chat, lid);
  assert.equal(receipt.signature, 'signature');
  const dir = m.dir(a, lid);
  assert.match(path.basename(dir), /^Example - 12025550123-[a-f0-9]{10}$/);
  assert.match(path.basename(m.dir(a, '222@lid')), /^12025550124-[a-f0-9]{10}$/);
  const chat = JSON.parse(fs.readFileSync(filePath(dir, 'contact.json'), 'utf8'));
  const text = fs.readFileSync(filePath(dir, isoDay(at) + '.md'), 'utf8');
  assert.equal(text.match(/^## .* UTC — Example$/gm)?.length, 3);
  const page = parsePage(text, chat, isoDay(at));
  assert.deepEqual(
    page.map((x) => x.id),
    ['first', 'media', 'later'],
  );
  assert.equal(fs.readFileSync(filePath(dir, page[1].media!.file!), 'utf8'), 'test');
  assert.equal(page[2].versions[0].text, 'Item later');
  assert.equal(page[2].reactions?.[0].actors[0].id, lid);
  assert.equal(consolidate(s, a).confirmation, undefined);
  assert.ok(m.row(a, '333@lid', 'unverified') && m.row(a, '111@g.us', 'group'));
  const api = new Api(new Sessions(s));
  await assert.rejects(api.call('owner', 'messages.list', { account, chat: phone }), /Retired chat ID/);
  await assert.rejects(
    api.call('owner', 'chats.keep', { account, chat: [lid, phone], keep: 'text' }),
    /Retired chat ID/,
  );
  await assert.rejects(api.call('reader', 'chats.map', { account }), /Permission/);
  assert.equal(((await api.call('owner', 'chats.map', { account })) as unknown[]).length, 2);
  m.detach(a);
  m.reindex(a);
  m.ingest(a, msg(phone, 'later', 3000), true);
  m.react(a, phone, 'later', { type: 'actor', actor: { id: phone }, observedAt: at + 6000, emoji: null });
  m.edit(a, phone, 'first', 'update', at + 7000);
  m.deleted(a, phone, ['media']);
  assert.equal(s.usage(account).messages, 6);
  assert.equal(record(m.row(a, lid, 'later')!).reactionHistory?.length, 2);
  assert.deepEqual(record(m.row(a, lid, 'later')!).reactions, []);
  assert.equal(record(m.row(a, lid, 'first')!).text, 'update');
  assert.ok(record(m.row(a, lid, 'media')!).deleted);
  assert.equal(s.one('SELECT 1 FROM chats WHERE chat=?', phone), undefined);
});

test('a failure after the conversations are one does not say that nothing was done', (t) => {
  const { m, s, a } = fixture(t);
  m.ingest(a, msg(phone, 'one'));
  m.ingest(a, msg(lid, 'two', 1000));
  const { confirmation } = consolidate(s, a);
  const { flush } = Mirror.prototype;
  let times = 0;
  t.mock.method(Mirror.prototype, 'flush', function (this: Mirror, ...args: Parameters<typeof flush>) {
    // The second one writes the new folder.
    if (++times === 2) throw new FolderMissing();
    return flush.apply(this, args);
  });
  assert.throws(() => consolidate(s, a, confirmation), Partly);
  assert.ok(s.one('SELECT 1 FROM chat_addresses'));
});
test('two addresses become one conversation in the order in which its messages came', (t) => {
  const { m, s, a } = fixture(t);
  // All in the same second.
  const came = ['zeta', 'beta', 'alpha', 'gamma'];
  for (const [i, id] of came.entries()) m.ingest(a, msg(i % 2 ? lid : phone, id));
  m.flush(a, -1);
  // Earlier versions wrote the messages of a second by ID.
  const page = (chat: string) => path.join(m.dir(a, chat), isoDay(at) + '.md');
  const [title, ...parts] = fs.readFileSync(page(phone), 'utf8').split(/(?=^## )/m);
  fs.writeFileSync(page(phone), [title, ...parts.reverse()].join(''));
  assert.ok(consolidate(s, a, consolidate(s, a).confirmation).applied);
  const chat = { id: lid, name: 'Example' };
  assert.deepEqual(
    parsePage(fs.readFileSync(page(lid), 'utf8'), chat, isoDay(at)).map((x) => x.id),
    came,
  );
  assert.deepEqual(
    s.all<{ id: string }>('SELECT id FROM messages ORDER BY ' + inOrder()).map((r) => r.id),
    came,
  );
});

test('deduplicate matching IDs, preserve reactions, reject different content and stale previews', (t) => {
  const { s, m, a } = fixture(t);
  m.ingest(a, msg(phone, 'same'));
  m.ingest(a, msg(lid, 'same'));
  m.react(a, phone, 'same', { type: 'actor', actor: { id: phone }, observedAt: at, emoji: '👍' });
  m.react(a, lid, 'same', { type: 'actor', actor: { id: lid }, observedAt: at + 1, emoji: '❤️' });
  m.flush(a);
  const preview = consolidate(s, a);
  assert.equal(preview.duplicates, 1);
  m.ingest(a, msg(phone, 'more'));
  m.flush(a);
  assert.throws(() => consolidate(s, a, preview.confirmation), /Preview/);
  consolidate(s, a, consolidate(s, a).confirmation);
  assert.equal(s.usage(account).messages, 2);
  const data = record(m.row(a, lid, 'same')!);
  assert.equal(data.reactionHistory?.length, 2);
  assert.equal(data.reactions?.[0].emoji, '❤️');
});
test('conflicts preserve both folders, local files and access grants', (t) => {
  const { s, m, a } = fixture(t);
  m.ingest(a, msg(phone, '1'));
  m.ingest(a, { ...msg(lid, '1'), text: 'different' });
  m.flush(a);
  assert.match(consolidate(s, a).conflicts[0].reason, /Conflicting/);
  const extra = path.join(m.dir(a, lid), 'mine.txt');
  fs.writeFileSync(extra, 'keep');
  assert.match(consolidate(s, a).conflicts[0].reason, /Untracked/);
  setProfile('reader', { accounts: [account], permissions: ['read'], chats: { demo: [lid] } });
  const report = consolidate(s, a);
  assert.match(report.conflicts[0].reason, /permissions/);
  consolidate(s, a, report.confirmation);
  assert.deepEqual(access('reader').chats.demo, [lid]);
  assert.equal(fs.readFileSync(extra, 'utf8'), 'keep');
  assert.ok(fs.existsSync(m.dir(a, lid)));
  assert.equal(s.usage(account).messages, 2);
});
test('rollback after the filesystem swap restores originals and leaves no staging directory', (t) => {
  const { s, m, a } = fixture(t);
  m.ingest(a, msg(phone, 'one'));
  m.ingest(a, msg(lid, 'two'));
  m.flush(a);
  const before = fs.readdirSync(a.root);
  const plan = consolidate(s, a);
  s.db.exec(
    "CREATE TRIGGER refuse BEFORE INSERT ON chat_addresses BEGIN SELECT RAISE(ABORT,'simulated'); END",
  );
  assert.throws(() => consolidate(s, a, plan.confirmation), /simulated/);
  assert.deepEqual(fs.readdirSync(a.root), before);
  assert.ok(m.row(a, phone, 'one') && m.row(a, lid, 'two'));
  assert.equal(s.one('SELECT 1 FROM maintenance'), undefined);
});
test('fresh accounts bind verified pairs on first use and keep scoped or cleaned chats separate', (t) => {
  const { s, m, a, tmp } = fixture(t);
  const fresh = s.add('fresh', 'whatsapp', path.join(tmp, 'fresh'), 0, 0);
  observe(s, a, phone, lid);
  observe(s, fresh, phone, lid);
  m.ingest(fresh, msg(phone, 'one'));
  m.ingest(fresh, msg(lid, 'one'));
  m.contact(fresh, { id: phone, name: 'Example' });
  assert.equal(s.usage('fresh').messages, 1);
  assert.equal(m.row(fresh, phone, 'one')!.chat, lid);
  assert.equal(m.room(fresh, lid).phone, '12025550123');
  assert.throws(() => m.room(a, lid));
  m.ingest(a, msg(phone, 'prior'));
  m.flush(a);
  s.run("INSERT INTO cuts VALUES(?,?,'media',1)", account, phone);
  assert.match(consolidate(s, a).conflicts[0].reason, /cleanup/);
  const tg = s.add('tg', 'telegram', path.join(tmp, 'tg'), 0, 0);
  assert.throws(() => consolidate(s, tg), /WhatsApp/);
});
test('what to keep of a person follows to the other address, and the files with it', (t) => {
  const { s, m, a, tmp } = fixture(t);
  const pick = (a: Account, chat: string, choice: Choice) =>
    choose(s, a, plan(s, a, { chats: [chat] }, choice));
  const fresh = s.add('fresh', 'whatsapp', path.join(tmp, 'fresh'), 0, 0);
  const keeps = (id: string) => m.keeps(fresh, { id });
  m.contact(fresh, { id: phone, name: 'Example' });
  pick(fresh, phone, 'nothing');
  observe(s, fresh, phone, lid);
  assert.deepEqual([keeps(phone), keeps(lid)], ['nothing', 'nothing']);
  m.ingest(fresh, msg(phone, 'one'));
  assert.equal(s.usage('fresh').messages, 0);
  // This person changes the number. The choice for the current address prevails.
  const other = '12025550199@s.whatsapp.net';
  m.contact(fresh, { id: other, name: 'Example' });
  pick(fresh, other, 'text');
  observe(s, fresh, other, lid);
  assert.deepEqual([keeps(other), keeps(lid)], ['nothing', 'nothing']);
  assert.equal(s.all('SELECT * FROM keeping').length, 1);
  // Two old conversations become one, with the queue that the choice asks for.
  const media = { name: 'photo.jpg', mime: 'image/jpeg', size: 10 };
  m.ingest(a, { ...msg(phone, 'left'), media, pointer: 'fake' });
  m.ingest(a, { ...msg(lid, 'waits'), media, pointer: 'fake' });
  m.ingest(a, { ...msg(phone, 'asked'), media, pointer: 'fake' });
  choose(s, a, plan(s, a, { chats: [phone], allowed: [phone] }, 'text'));
  assert.equal(m.row(a, lid, 'waits')!.download, 'pending');
  // A person asked for one of them, and another one was tried under both addresses.
  new Sessions(s).refetch(a, phone, 'asked');
  for (const chat of [phone, lid]) s.run("INSERT INTO attempts VALUES(?,?,'waits',1,0)", account, chat);
  m.flush(a, -1);
  assert.ok(consolidate(s, a, consolidate(s, a).confirmation).applied);
  assert.deepEqual(
    ['left', 'waits', 'asked'].map((id) => m.row(a, lid, id)!.download),
    ['skipped', 'skipped', 'pending'],
  );
  assert.deepEqual(
    s.all<{ chat: string }>('SELECT chat FROM attempts').map((r) => r.chat),
    [lid],
  );
  assert.equal(m.keeps(a, { id: lid }), 'text');
});
// Messages that come as they do from WhatsApp, and choices as a person makes them.
function live(t: test.TestContext) {
  const { s, m, a } = fixture(t);
  const sessions = new Sessions(s),
    api = new Api(sessions);
  const call = async (op: string, args: object, owner = 'owner') =>
    (await api.call(owner, op, { account, ...args })) as any;
  const keep = async (args: object, owner?: string) => {
    const { confirmation, chats } = await call('chats.keep', args, owner);
    return confirmation ? (await call('chats.keep', { ...args, confirmation }, owner)).chats : chats;
  };
  const arrive = (...items: Arrival[]) => {
    sessions.arrivals.keep(a, a.identity, items);
    sessions.arrivals.apply(a, new Reactions(m), 50);
  };
  const message = (chat: string, id: string, more: Partial<Message> = {}): Arrival => ({
    type: 'message',
    message: { ...msg(chat, id), ...more },
    history: false,
  });
  const file = (chat: string, id: string) =>
    message(chat, id, { media: { name: id + '.jpg', mime: 'image/jpeg', size: 4 }, pointer: 'fake' });
  const saved = () => s.all<{ id: string }>('SELECT id FROM messages ORDER BY id').map((r) => r.id);
  const choices = () =>
    s
      .all<{ scope: string; keep: string }>('SELECT scope,keep FROM keeping ORDER BY scope')
      .map((r) => [r.scope, r.keep]);
  // The provider tells that a number and a linked ID are of the same person.
  const learn = (phone: string, lid: string) => {
    const keys = new DatabaseSync(path.join(sessionDir(account), 'auth.sqlite'));
    keys.exec(
      `INSERT INTO signal_keys VALUES('lid-mapping','${phone}','"${lid}"'),('lid-mapping','${lid}_reverse','"${phone}"')`,
    );
    keys.close();
  };
  return { s, m, a, call, keep, arrive, message, file, saved, choices, learn };
}
test('while a person still has two conversations, one choice is for both', async (t) => {
  const { s, m, a, keep, arrive, message, saved, choices, learn } = live(t);
  // The person wrote from the number, and then from the other address.
  arrive(message(phone, '1'));
  await keep({ chat: phone, keep: 'everything' });
  await keep({ kind: 'direct', keep: 'nothing' });
  arrive(message(lid, '2'), message(phone, '3'), message('222@lid', '4'));
  assert.deepEqual(saved(), ['1', '2', '3']);
  assert.equal(await keep({ chat: lid, keep: 'nothing' }), 2);
  arrive(message(lid, '5'), message(phone, '6'));
  assert.deepEqual(saved(), ['1', '2', '3']);
  // A reaction finds its message under any of them, whatever they keep.
  arrive({
    ...{ type: 'reaction', chat: lid, id: '1' },
    change: { type: 'actor', actor: { id: lid }, emoji: '👍', observedAt: at + 1 },
  });
  assert.equal((m.message(a, phone, '1') as any).reactions[0].emoji, '👍');
  assert.equal(await keep({ chat: phone, keep: 'default' }), 2);
  arrive(message(lid, '7'));
  assert.deepEqual(choices(), [['direct', 'nothing']]);
  // The provider may only tell later that two addresses are of the same person.
  const number = '12025550177@s.whatsapp.net';
  arrive(message(number, 'a'));
  await keep({ chat: number, keep: 'everything' });
  arrive(message('777@lid', 'b'));
  learn('12025550177', '777');
  arrive(message('777@lid', 'c'));
  assert.deepEqual(saved(), ['1', '2', '3', 'c']);
  await keep({ chat: '777@lid', keep: 'default' });
  // Or that somebody has a new number, which already wrote here.
  const current = '12025550189@s.whatsapp.net';
  s.run('INSERT INTO chat_addresses VALUES(?,?,?)', account, '12025550188@s.whatsapp.net', '888@lid');
  arrive(message(current, 'd'), message('888@lid', 'e'));
  choose(s, a, plan(s, a, { chats: [current] }, 'everything'));
  learn('12025550189', '888');
  arrive(message('888@lid', 'f'));
  assert.deepEqual(saved(), ['1', '2', '3', 'c', 'f']);
  assert.equal(await keep({ chat: '888@lid', keep: 'default' }), 2);
  // Once there is one conversation, only its address has a choice.
  s.run('INSERT INTO unified VALUES(?)', account);
  arrive(message('222@lid', 'g'));
  assert.equal(await keep({ chat: '222@lid', keep: 'everything' }), 1);
  arrive(message('222@lid', 'h'));
  assert.deepEqual(choices(), [
    ['222@lid', 'everything'],
    ['direct', 'nothing'],
  ]);
  await keep({ chat: '222@lid', keep: 'default' });
  s.run('DELETE FROM unified');
  // A profile chooses only for what it may see, also when the provider links it to something else.
  setProfile('laptop', {
    permissions: ['read', 'manage'],
    accounts: [account],
    chats: { [account]: [phone] },
  });
  assert.equal(await keep({ chat: phone, keep: 'everything' }, 'laptop'), 1);
  arrive(message(lid, '8'), message(phone, '9'));
  assert.deepEqual(choices(), [
    [phone, 'everything'],
    ['direct', 'nothing'],
  ]);
  assert.deepEqual(saved(), ['1', '2', '3', '9', 'c', 'f', 'h']);
});
test('of a person with two conversations, files only leave the one that somebody names', async (t) => {
  const { m, a, call, arrive, file } = live(t);
  const here = () => ['1', '2', '3'].map((id) => !!record(m.everywhere(a, id)[0]).media!.file);
  arrive(file(phone, '1'), file(lid, '2'), file(lid, '3'));
  const download = async () => Readable.from([Buffer.from('test')]);
  for (let i = 0; i < 3; i++) await m.fetchOne(a, { download }, () => true);
  assert.deepEqual(here(), [true, true, true]);
  const still = (await call('chats.keep', { chat: phone, keep: 'text' })).here;
  assert.deepEqual([still.files, still.bytes], [1, 4]);
  const { files, confirmation } = await call('attachments.release', { chat: phone });
  assert.equal(files, 1);
  assert.equal((await call('attachments.release', { chat: phone, confirmation })).deleted, 1);
  assert.deepEqual(here(), [false, true, true]);
  assert.equal((await call('attachments.release', { chat: lid })).files, 2);
});
test('two conversations that turn out to be of one person only share what keeps more', async (t) => {
  const { m, a, keep, arrive, message, file, choices, learn } = live(t);
  const state = (chat: string, id: string) => m.row(a, chat, id)?.download;
  const [first, second] = ['12025550177@s.whatsapp.net', '12025550178@s.whatsapp.net'];
  // What was left out under the other address enters the queue at once.
  await keep({ kind: 'direct', keep: 'text' });
  arrive(message(first, 'a'), file('777@lid', 'b'));
  await keep({ chat: first, keep: 'everything' });
  assert.equal(state('777@lid', 'b'), 'skipped');
  learn('12025550177', '777');
  arrive(message('777@lid', 'c'));
  assert.equal(state('777@lid', 'b'), 'pending');
  await keep({ chat: first, keep: 'default' });
  await keep({ kind: 'direct', keep: 'default' });
  assert.deepEqual(choices(), []);
  // A number may have a new owner, and what they write would be lost.
  arrive(message(second, 'd'));
  await keep({ chat: second, keep: 'nothing' });
  learn('12025550178', '888');
  arrive(file('888@lid', 'e'));
  assert.equal(state('888@lid', 'e'), 'pending');
  await keep({ chat: second, keep: 'text' });
  assert.equal(state('888@lid', 'e'), 'skipped');
  assert.deepEqual(choices(), [
    [second, 'text'],
    ['888@lid', 'text'],
  ]);
});
test('local maintenance locks out concurrent sync and confirmation survives a process restart', async (t) => {
  const { s, m, a } = fixture(t);
  m.ingest(a, msg(phone, 'one'));
  m.flush(a);
  const args = ['chats', 'consolidate', '--account', account];
  const live = await listen(() => new Api(new Sessions(s)));
  try {
    assert.notEqual(spawnSync(cmd, args, { timeout: 5000 }).status, 0);
  } finally {
    live.close();
  }
  const preview = JSON.parse(execFileSync(cmd, args, { encoding: 'utf8' }));
  assert.ok(preview.confirmation);
  assert.ok(
    JSON.parse(execFileSync(cmd, [...args, '--confirmation', preview.confirmation], { encoding: 'utf8' }))
      .applied,
  );
  assert.equal(m.row(a, lid, 'one')!.chat, lid);
});
