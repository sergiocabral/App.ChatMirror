import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setProfile } from '../src/core/access.ts';
import {
  dayMs,
  Gone,
  Later,
  PublicError,
  type Chat,
  type Client,
  type Hooks,
  type Message,
  type Provider,
} from '../src/core/model.ts';
import { Sessions } from '../src/core/sessions.ts';
import { Store } from '../src/core/store.ts';
import { Api } from '../src/interfaces/api.ts';
import type { TypeUse, Use } from '../src/modules/browse.ts';
import { realign } from '../src/modules/keeping.ts';
import { until } from './until.ts';

type Files = { files: number; bytes: number };
type Kept = {
  warning?: string;
  confirmation: string | null;
  changed: boolean;
  chats: number;
  queued: Files;
  leftOut: Files;
};
type Released = { chats: number; files: number; bytes: number; confirmation: string | null; deleted: number };

const team: Chat = { id: '-1001', name: 'Project team', kind: 'supergroup' },
  club: Chat = { id: '-1002', name: 'Book club', kind: 'supergroup' },
  news: Chat = { id: '-1003', name: 'City news', kind: 'channel' },
  maya: Chat = { id: '7', name: 'Maya Chen', kind: 'user' };

async function fixture(t: test.TestContext, provider: Provider = 'telegram') {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-keep-'));
  process.env.CHATMIRROR_HOME = path.join(tmp, 'state');
  const store = new Store();
  const asked: string[] = [],
    tried: (number | undefined)[] = [];
  let hooks!: Hooks;
  let download: Client['download'] = async () => {
    throw new Later(60000);
  };
  const sessions = new Sessions(store, async (_a, _dir, h) => {
    hooks = h;
    return {
      start: async () => h.ready('me'),
      history: async () => {},
      close: async () => {},
      resolve: async (id) => ({ id, name: 'New contact' }),
      send: async ({ chat, text }) => ({ id: 'sent', chat, text, from: 'Me', mine: true, at: Date.now() }),
      download: (m, tries) => {
        asked.push(m.id);
        tried.push(tries);
        return download(m, tries);
      },
    };
  });
  const api = new Api(sessions);
  t.after(async () => {
    await sessions.shutdown();
    store.close();
    fs.rmSync(tmp, { recursive: true });
  });
  await sessions.connect(store.add('demo', provider, path.join(tmp, 'mirror'), 0, 0));
  const at = Date.now() - 100000;
  let n = 0;
  const receive = (chat: Chat, id: string, more: Partial<Message> = {}) =>
    hooks.receive({ id, chat, from: 'Ana', mine: false, text: 'Item ' + id, at: at + ++n, ...more });
  // A file with ten bytes, unless its size says otherwise.
  const file = (chat: Chat, id: string, more: Partial<Message> = {}) =>
    receive(chat, id, {
      media: { name: id + '.txt', mime: 'text/plain', size: 10 },
      pointer: 'address of ' + id,
      ...more,
    });
  // As the answer looks to whoever asks from outside.
  const call = async <T>(op: string, args: object = {}, owner = 'owner'): Promise<T> =>
    JSON.parse(JSON.stringify(await api.call(owner, op, { account: 'demo', ...args })));
  const account = () => store.account('demo');
  return {
    ...{ tmp, store, sessions, api, asked, tried, receive, file, call, account },
    m: sessions.m,
    hooks: () => hooks,
    keep: (args: object, owner?: string) => call<Kept>('chats.keep', args, owner),
    usage: (args: object = {}, owner?: string) =>
      call<{ types: TypeUse[]; total: number; rows: Use[] }>('chats.usage', args, owner),
    serve: (next: Client['download']) => (download = next),
    fetch: () => sessions.m.fetchOne(account(), sessions.client(account()), () => true),
    states: () =>
      Object.fromEntries(
        store
          .all<{ id: string; download: string }>('SELECT id,download FROM messages ORDER BY at')
          .map((r) => [r.id, r.download]),
      ),
  };
}
async function* ten() {
  yield Buffer.alloc(5, 'a');
  yield Buffer.alloc(5, 'b');
}

test('a chat that keeps only text saves the name of a file, and the file when a person asks', async (t) => {
  const { m, asked, receive, file, call, keep, serve, fetch, states, account, store } = await fixture(t);
  await file(team, 'before');
  await file(maya, 'photo');
  const page = () => {
    const folder = m.dir(account(), team.id);
    return fs.readFileSync(
      path.join(
        folder,
        fs.readdirSync(folder).find((f) => f.endsWith('.md'))!,
      ),
      'utf8',
    );
  };
  m.flush(account(), -1);
  const { queued, leftOut, changed } = await keep({ kind: 'supergroup', keep: 'text' });
  assert.deepEqual(
    { queued, leftOut, changed },
    {
      queued: { files: 0, bytes: 0 },
      leftOut: { files: 1, bytes: 10 },
      changed: true,
    },
  );
  // Its page tells at once.
  m.flush(account(), -1);
  assert.match(page(), /Attachment · before\.txt · not downloaded/);
  await file(team, 'after');
  await receive(club, 'words');
  assert.deepEqual(states(), { before: 'skipped', photo: 'pending', after: 'skipped', words: '' });
  serve(async () => ten());
  await fetch();
  await fetch();
  assert.deepEqual(asked, ['photo']);
  m.flush(account(), -1);
  assert.match(page(), /Item before[\s\S]*Attachment · before\.txt · not downloaded/);
  // Asking for the whole chat leaves them out. Asking for one brings it.
  assert.equal((await call<{ requested: number }>('attachments.retry', { chat: team.id })).requested, 0);
  assert.equal(
    (await call<{ requested: number }>('attachments.retry', { chat: team.id, message: 'before' })).requested,
    1,
  );
  assert.equal(m.message(account(), team.id, 'before').media!.error, undefined);
  await fetch();
  assert.deepEqual(asked, ['photo', 'before']);
  m.flush(account(), -1);
  assert.match(page(), /\[before\.txt\]\(\.\/attachments\//);
  assert.equal(store.usage('demo').skipped, 1);
});

test('a new choice stops a download that nobody asked for, and keeps the one that a person did', async (t) => {
  const { file, call, keep, serve, fetch, states, tmp } = await fixture(t);
  await file(team, 'video');
  let release = () => {},
    whole = 0;
  serve(async () =>
    (async function* () {
      yield Buffer.alloc(5);
      await new Promise<void>((resolve) => (release = resolve));
      yield Buffer.alloc(5);
      whole++;
    })(),
  );
  const parts = () => fs.readdirSync(path.join(tmp, 'mirror')).filter((f) => f.startsWith('.part-')).length;
  let busy = fetch();
  await until(() => parts() === 1);
  await keep({ chat: team.id, keep: 'text' });
  release();
  await busy;
  assert.deepEqual([states().video, parts(), whole], ['skipped', 0, 0]);
  await call('attachments.retry', { chat: team.id, message: 'video' });
  busy = fetch();
  await until(() => parts() === 1);
  await keep({ kind: 'supergroup', keep: 'text' });
  await keep({ chat: [team.id], keep: 'default' });
  assert.equal(states().video, 'pending');
  release();
  await busy;
  assert.equal(states().video, '');
});

test('another choice brings the files that were left out, and a chat follows its type again', async (t) => {
  const { m, store, sessions, hooks, asked, file, keep, serve, fetch, states, usage, account } =
    await fixture(t);
  await file(team, 'one');
  await file(club, 'two', { media: { name: 'two.txt', mime: 'text/plain', size: 30 } });
  hooks().contacts([maya, { id: '8', name: 'Sam Rivera', kind: 'user' }]);
  serve(async () => {
    throw Error('offline');
  });
  await fetch();
  assert.equal(store.all('SELECT * FROM attempts').length, 1);
  await keep({ kind: 'supergroup', keep: 'text' });
  assert.equal(store.all('SELECT * FROM attempts').length, 0);
  assert.deepEqual(states(), { one: 'skipped', two: 'skipped' });
  const { queued } = await keep({ chat: club.id, keep: 'everything' });
  assert.deepEqual(queued, { files: 1, bytes: 30 });
  assert.deepEqual(states(), { one: 'skipped', two: 'pending' });
  assert.equal(m.message(account(), club.id, 'two').media!.error, undefined);
  // The type may change without the chats that have their own choice.
  const type = await keep({ kind: 'supergroup', keep: 'text' });
  assert.deepEqual([type.chats, type.leftOut.files], [1, 0]);
  const rows = () => usage().then((u) => u.rows.map((r) => [r.label, r.keep, r.own]));
  assert.deepEqual(await rows(), [
    ['Book club', 'everything', true],
    ['Project team', 'text', false],
  ]);
  // Each type tells its space, also with chats that chose something else.
  const groups = { kind: 'supergroup', keep: 'text', chats: 2, messages: 2, mine: 0 };
  assert.deepEqual(
    (await usage()).types.find((r) => r.kind === 'supergroup'),
    { ...groups, files: 0, bytes: 0, missing: 2, missingBytes: 40, following: 0 },
  );
  const one = await usage({ chat: team.id });
  assert.deepEqual([one.total, one.rows[0].label, one.rows[0].missing], [1, 'Project team', 1]);
  await keep({ chat: club.id, keep: 'default' });
  assert.deepEqual(states(), { one: 'skipped', two: 'skipped' });
  assert.deepEqual(
    (await rows()).map((r) => r[1]),
    ['text', 'text'],
  );
  // Someone without messages is in this list only when there is a choice to see.
  await keep({ chat: maya.id, keep: 'text' });
  assert.deepEqual((await rows())[2], ['Maya Chen', 'text', true]);
  await keep({ chat: maya.id, keep: 'default' });
  assert.equal((await rows()).length, 2);
  // The queue starts at once, also when it was empty before.
  const running = sessions.clients.get('demo')!;
  sessions.tick();
  await until(() => !running.busy);
  assert.deepEqual([running.media, asked.length], [Infinity, 1]);
  await keep({ kind: 'supergroup', keep: 'default' });
  assert.deepEqual(states(), { one: 'pending', two: 'pending' });
  assert.equal(store.all('SELECT * FROM keeping').length, 0);
  sessions.tick();
  await until(() => asked.length === 2);
});

test('a chat that keeps nothing saves no new message, and what it has still changes', async (t) => {
  const { m, store, sessions, hooks, receive, file, call, keep, states, account, usage } = await fixture(t);
  await file(news, 'old');
  await receive(news, 'locked', { text: '[Waiting for this message]', at: 1000 });
  hooks().contacts([maya]);
  const first = await keep({ chat: news.id, keep: 'nothing' });
  assert.match(first.warning!, /will not be saved.*Telegram/);
  assert.equal(first.changed, false);
  await receive(news, 'saved');
  assert.deepEqual(Object.keys(states()), ['locked', 'old', 'saved']);
  await assert.rejects(keep({ chat: news.id, keep: 'nothing', confirmation: 'other' }), /Preview again/);
  // A confirmation is good for what it was asked for.
  await assert.rejects(
    keep({ chat: maya.id, keep: 'nothing', confirmation: first.confirmation }),
    /Preview again/,
  );
  const { confirmation } = await keep({ chat: news.id, keep: 'nothing' });
  assert.equal((await keep({ chat: news.id, keep: 'nothing', confirmation })).changed, true);
  await file(news, 'new');
  await receive({ ...news, id: '-1009', name: 'Other news' }, 'other');
  assert.deepEqual(Object.keys(states()), ['locked', 'old', 'saved', 'other']);
  // One that was already here may still show what it says.
  await receive(news, 'locked', { text: 'Open now', at: 1000 });
  assert.equal(m.message(account(), news.id, 'locked').text, 'Open now');
  // Its past is neither asked for nor taken as known.
  assert.deepEqual(
    hooks()
      .anchors(1)
      .map((m) => m.id),
    ['other'],
  );
  for (const id of [news.id, '-1009']) hooks().covered(id, 1);
  assert.deepEqual([!!hooks().past(news.id), !!hooks().past('-1009')], [false, true]);
  const change = { type: 'actor' as const, actor: { id: '7' }, emoji: '👍', observedAt: Date.now() };
  hooks().react(news.id, 'new', change);
  hooks().react(news.id, 'old', change);
  assert.equal((sessions as any).early.get('demo').count, 0);
  hooks().edit(news.id, 'old', 'Changed', Date.now());
  const old = m.message(account(), news.id, 'old') as any;
  assert.deepEqual([old.text, old.reactions[0].emoji], ['Changed', '👍']);
  // Whoever writes from here learns that no copy stays.
  const sent = await call<object>('messages.send', { chat: news.id, text: 'Hello', key: 'one' });
  assert.deepEqual(
    { ...sent, at: 0 },
    { status: 'accepted', chat: news.id, id: 'sent', at: 0, archived: false },
  );
  // A chat of which nothing was ever saved stays in the list, under its name.
  await keep({ kind: 'channel', keep: 'nothing' }).then(({ confirmation }) =>
    keep({ kind: 'channel', keep: 'nothing', confirmation }),
  );
  // Going back to such a type also asks first.
  assert.equal((await keep({ kind: 'group', keep: 'nothing' })).changed, false);
  await keep({ chat: news.id, keep: 'text' });
  const back = await keep({ chat: news.id, keep: 'default' });
  assert.deepEqual([back.changed, !!back.confirmation], [false, true]);
  await assert.rejects(
    keep({ chat: news.id, keep: 'nothing', confirmation: back.confirmation }),
    /Preview again/,
  );
  await receive({ ...news, id: '-1010', name: 'Sports news' }, 'never');
  assert.equal(store.usage('demo').messages, 4);
  const listed = async (query: string) =>
    (await usage({ query })).rows.map((r) => [r.label, r.keep, r.messages]);
  assert.deepEqual(await listed('sports'), [['Sports news', 'nothing', 0]]);
  // Nor does the first message to somebody new.
  const { confirmation: sure } = await keep({ kind: 'direct', keep: 'nothing' });
  await keep({ kind: 'direct', keep: 'nothing', confirmation: sure });
  await call('messages.send', { target: '+12025550123', text: 'Hello', key: 'two' });
  assert.deepEqual(await listed('contact'), [['New contact', 'nothing', 0]]);
  assert.equal(store.usage('demo').messages, 4);
});

test('the files that are here leave with a confirmation, and only from chats that keep none', async (t) => {
  const { m, store, hooks, file, call, keep, serve, fetch, states, account, tmp, usage } = await fixture(t);
  serve(async () => ten());
  for (const [chat, id] of [
    [team, 'one'],
    [team, 'two'],
    [club, 'three'],
    [news, 'four'],
  ] as const) {
    await file(chat, id);
    await fetch();
  }
  const files = () =>
    fs.readdirSync(path.join(tmp, 'mirror'), { recursive: true }).filter((f) => String(f).endsWith('.txt'));
  assert.equal(files().length, 4);
  const release = (args: object = {}) => call<Released>('attachments.release', args);
  assert.equal((await release()).files, 0);
  await assert.rejects(release({ chat: team.id }), /keep their files/);
  await keep({ kind: 'supergroup', keep: 'text' });
  await keep({ chat: club.id, keep: 'everything' });
  assert.equal(files().length, 4);
  // A cleanup of the type only reaches the chats that follow it.
  const type = (await usage()).types.find((r) => r.kind === 'supergroup')!;
  assert.deepEqual([type.files, type.following], [3, 2]);
  const plan = await release({ kind: 'supergroup' });
  assert.deepEqual([plan.chats, plan.files, plan.bytes, plan.deleted], [1, 2, 20, 0]);
  assert.equal(files().length, 4);
  await assert.rejects(release({ confirmation: 'other' }), /Preview again/);
  await assert.rejects(release({ chat: team.id, kind: 'supergroup' }), /some chats or one type/);
  // Another file came after the preview.
  const early = await release({ kind: 'supergroup' });
  await file(team, 'five');
  await call('attachments.retry', { chat: team.id, message: 'five' });
  await fetch();
  await assert.rejects(release({ kind: 'supergroup', confirmation: early.confirmation }), /Preview again/);
  // Telegram has no file of a message that was deleted there.
  hooks().deleted(team.id, ['two']);
  const again = await release({ kind: 'supergroup' });
  assert.equal((await release({ kind: 'supergroup', confirmation: again.confirmation })).deleted, 3);
  assert.equal(files().length, 2);
  assert.deepEqual(states(), { one: 'skipped', two: '', three: '', four: '', five: 'skipped' });
  assert.equal(m.message(account(), team.id, 'two').media!.removed, true);
  assert.equal(store.usage('demo').messages, 5);
  assert.deepEqual(m.message(account(), team.id, 'one').media, {
    ...{ name: 'one.txt', mime: 'text/plain', size: 10, error: 'not downloaded' },
  });
  // Telegram still has it.
  await call('attachments.retry', { chat: team.id, message: 'one' });
  await fetch();
  assert.equal(files().length, 3);
});

test('files that wait for space come as soon as others leave, by release or by cleanup', async (t) => {
  const { m, store, sessions, receive, file, call, keep, serve, fetch, asked, states, tmp } =
    await fixture(t);
  const large = { media: { name: 'video.mp4', mime: 'video/mp4', size: 40000 } },
    old = { ...large, at: Date.now() - 3 * dayMs };
  const bring = async () =>
    (async function* () {
      yield Buffer.alloc(40000);
    })();
  // Whether each one still has to wait before the next try.
  const waits = () =>
    Object.fromEntries(
      store
        .all<{ id: string; after: number }>('SELECT id,after FROM attempts ORDER BY id')
        .map(({ id, after }) => [id, after > Date.now()]),
    );
  // The account has nothing else to look for in the next minutes.
  const rests = () =>
    until(() => {
      sessions.tick();
      return sessions.clients.get('demo')!.media > Date.now() + 1000000;
    });
  serve(bring);
  await file(team, 'one', old);
  await fetch();
  await call('accounts.configure', { quota: 70000 });
  await file(club, 'two', old);
  await fetch();
  // Another account shares the disk, and this one waits for something else.
  store.add('other', 'telegram', path.join(tmp, 'other'), 0, 1000);
  store.run("UPDATE accounts SET identity=id WHERE id='other'");
  m.verify(store.account('other'), true);
  m.ingest(store.account('other'), {
    ...{ id: 'far', chat: news, from: news.name, mine: false, text: '', at: Date.now(), ...large },
  });
  await m.fetchOne(store.account('other'), { download: bring }, () => true);
  serve(async () => {
    throw new Later(3600000);
  });
  await file(club, 'late');
  await rests();
  serve(bring);
  asked.length = 0;
  assert.deepEqual(waits(), { far: true, late: true, two: true });
  // Nothing leaves with a preview, so nothing comes.
  await keep({ chat: team.id, keep: 'text' });
  const { confirmation } = await call<Released>('attachments.release', { chat: team.id });
  await rests();
  assert.deepEqual(waits(), { far: true, late: true, two: true });
  await call('attachments.release', { chat: team.id, confirmation });
  assert.deepEqual(waits(), { far: false, late: true, two: false });
  sessions.tick();
  await until(() => states().two === '');
  assert.deepEqual(asked, ['two']);

  await file(club, 'three', large);
  await rests();
  assert.equal(waits().three, true);
  const [plan] = await call<{ confirmation: string }[]>('cleanup.preview', {
    olderThan: '2d',
    part: 'media',
  });
  await call('cleanup.confirm', { confirmation: plan!.confirmation });
  sessions.tick();
  await until(() => states().three === '');
  assert.deepEqual(asked, ['two', 'three']);

  // Old words make room too.
  await receive(club, 'words', { at: old.at });
  await file(club, 'four', large);
  await rests();
  assert.equal(waits().four, true);
  const [words] = await call<{ confirmation: string }[]>('cleanup.preview', {
    olderThan: '2d',
    part: 'text',
  });
  await call('cleanup.confirm', { confirmation: words!.confirmation });
  assert.equal(waits().four, false);
});

test('a file that is asked for again stays, also while the earlier one still has to leave', async (t) => {
  const { m, store, file, call, keep, serve, fetch, states, account, tmp } = await fixture(t);
  serve(async () => ten());
  for (const [chat, id] of [
    [team, 'one'],
    [team, 'two'],
    [club, 'three'],
  ] as const) {
    await file(chat, id);
    await fetch();
  }
  await keep({ kind: 'supergroup', keep: 'text' });
  // The program stops before the files leave.
  const interrupted = async () => {
    const stop = t.mock.method(m, 'flushAll', async () => {});
    const { confirmation } = await call<Released>('attachments.release');
    await call('attachments.release', { confirmation });
    stop.mock.restore();
  };
  await interrupted();
  const files = () =>
    fs.readdirSync(path.join(tmp, 'mirror'), { recursive: true }).filter((f) => String(f).endsWith('.txt'));
  assert.deepEqual([files().length, store.all('SELECT * FROM garbage').length], [3, 3]);
  await call('attachments.retry', { chat: team.id, message: 'one' });
  await fetch();
  // Somebody removed a whole folder in the meantime.
  fs.rmSync(m.dir(account(), club.id), { recursive: true });
  await m.flushAll(account());
  assert.equal(files().length, 1);
  assert.deepEqual(store.all('SELECT * FROM garbage'), []);
  assert.deepEqual(states(), { one: '', two: 'skipped', three: 'skipped' });
  assert.ok(await call('attachments.download', { chat: team.id, message: 'one' }));
  // The folder may also go away before the files leave, and come back when nobody remembers that they had to.
  await interrupted();
  const [here, away] = ['mirror', 'away'].map((name) => path.join(tmp, name));
  fs.renameSync(here, away);
  m.detach(account());
  fs.renameSync(away, here);
  m.reindex(account());
  await m.flushAll(account());
  assert.deepEqual(
    [files().length, m.message(account(), team.id, 'one').media!.file !== undefined],
    [1, true],
  );
});

test('many files leave in steps, and each one is seen again before it goes', async (t) => {
  const { m, store, hooks, receive, call, keep, account } = await fixture(t);
  const ids = Array.from({ length: 1000 }, (_, i) => String(i).padStart(4, '0'));
  for (const id of ids) await receive(id < '0900' ? team : club, id);
  store.run(
    `UPDATE messages SET bytes=10,data=json_set(data,'$.media',json_object('name','a','mime','','file','attachments/'||id,'size',10))`,
  );
  await keep({ kind: 'supergroup', keep: 'text' });
  const { confirmation, files } = await call<Released>('attachments.release');
  assert.equal(files, 1000);
  const running = call<Released>('attachments.release', { confirmation });
  const left = () => store.one<{ n: number }>('SELECT count(*) n FROM messages WHERE bytes>0')!.n;
  await until(() => left() < 1000);
  assert.ok(left() > 500);
  // The rest of the program goes on in the meantime.
  hooks().react(team.id, '0899', { type: 'actor', actor: { id: '7' }, emoji: '👍', observedAt: Date.now() });
  await keep({ chat: club.id, keep: 'everything' });
  assert.equal((await running).deleted, 900);
  assert.equal(left(), 100);
  const last = m.message(account(), team.id, '0899') as any;
  assert.deepEqual([last.media!.file, last.reactions[0].emoji], [undefined, '👍']);
});

test('a cleanup reviewed before a choice has to be reviewed again', async (t) => {
  const { file, call, keep } = await fixture(t);
  await file(team, 'old', { at: Date.now() - 40 * dayMs });
  const review = () =>
    call<{ confirmation: string }[]>('cleanup.preview', { olderThan: '30d', part: 'media' });
  const [{ confirmation }] = await review();
  await keep({ kind: 'supergroup', keep: 'text' });
  await assert.rejects(call('cleanup.confirm', { confirmation }), /changed/);
  await call('cleanup.confirm', { confirmation: (await review())[0].confirmation });
});

test('the queue follows the choices again after a version that ignored them', async (t) => {
  const { store, sessions, file, call, keep, states } = await fixture(t);
  await keep({ kind: 'supergroup', keep: 'text' });
  for (const id of ['one', 'two', 'asked']) await file(team, id);
  await file(maya, 'photo');
  await call('attachments.retry', { chat: team.id, message: 'asked' });
  store.run(
    "UPDATE messages SET download=CASE id WHEN 'one' THEN 'pending' ELSE 'failed' END WHERE id IN ('one','two')",
  );
  sessions.boot();
  assert.deepEqual(states(), { one: 'skipped', two: 'skipped', asked: 'pending', photo: 'pending' });
});

test('without its folder, only the files that are kept are asked for again', async (t) => {
  const { m, tmp, file, call, keep, serve, fetch, states, account } = await fixture(t);
  serve(async () => ten());
  for (const [chat, id] of [
    [team, 'one'],
    [maya, 'photo'],
  ] as const) {
    await file(chat, id);
    await fetch();
  }
  await keep({ kind: 'supergroup', keep: 'text' });
  const { confirmation } = await call<Released>('attachments.release');
  fs.rmSync(path.join(tmp, 'mirror'), { recursive: true });
  // Nothing changes without the folder.
  await assert.rejects(call('attachments.release', { confirmation }), /folder missing/);
  assert.deepEqual(states(), { one: '', photo: '' });
  m.verify(account(), true);
  assert.deepEqual(states(), { one: 'skipped', photo: 'failed' });
  assert.equal((await call<{ requested: number }>('attachments.retry')).requested, 1);
  assert.deepEqual(states(), { one: 'skipped', photo: 'pending' });
  // The same when the index comes from the pages.
  await m.flushAll(account());
  m.detach(account());
  await assert.rejects(call('attachments.release'), /detached archive/);
  m.reindex(account());
  assert.deepEqual(states(), { one: 'skipped', photo: 'failed' });
});

test('a file that a person asked for keeps its place after a failure, also across a restart', async (t) => {
  const { m, store, sessions, asked, tried, file, call, keep, serve, fetch, states, account } =
    await fixture(t);
  await keep({ kind: 'supergroup', keep: 'text' });
  await file(team, 'one');
  await file(maya, 'photo');
  await call('attachments.retry', { chat: team.id, message: 'one' });
  serve(async () => {
    throw Error('offline');
  });
  await fetch();
  assert.deepEqual(asked, ['one']);
  realign(store, account());
  await keep({ kind: 'supergroup', keep: 'text' });
  assert.deepEqual(states(), { one: 'pending', photo: 'pending' });
  // Its next try comes before the files that nobody asked for.
  store.run('UPDATE attempts SET after=0');
  await fetch();
  assert.deepEqual(asked, ['one', 'one']);
  // The provider hears that a person wants it only once.
  assert.deepEqual(tried, [-1, 1]);
  // When it is given up, the reason stays with it until somebody asks or chooses again.
  serve(async () => {
    throw new PublicError('Refused.');
  });
  store.run('UPDATE attempts SET after=0');
  await fetch();
  assert.deepEqual([states().one, m.message(account(), team.id, 'one').media!.error], ['failed', 'Refused.']);
  sessions.boot();
  assert.equal(states().one, 'failed');
  // Asking for everything again includes it, and it is still the one that a person wants, without any wait.
  serve(async () => {
    throw Error('offline');
  });
  for (let i = 0; i < 2; i++) {
    await call('sync.resume');
    realign(store, account());
    assert.deepEqual(states(), { one: 'pending', photo: 'pending' });
    await fetch();
    assert.deepEqual([asked.at(-1), tried.at(-1)], ['one', -1]);
  }
});

test('a file from WhatsApp that leaves does not come back, and its name stays', async (t) => {
  const { m, file, call, keep, serve, fetch, states, account } = await fixture(t, 'whatsapp');
  const group = { id: '12025550123-1@g.us', name: 'Project team', kind: 'group' };
  serve(async () => ten());
  await file(group, 'one');
  await fetch();
  await assert.rejects(keep({ kind: 'supergroup', keep: 'text' }), /WhatsApp has no such chats/);
  assert.match(
    (await keep({ kind: 'group', keep: 'nothing' })).warning!,
    /WhatsApp does not send them again/,
  );
  await keep({ kind: 'group', keep: 'text' });
  const { confirmation } = await call<Released>('attachments.release');
  await call('attachments.release', { confirmation });
  assert.deepEqual(states(), { one: '' });
  assert.deepEqual(m.message(account(), group.id, 'one').media, {
    ...{ name: 'one.txt', mime: 'text/plain', size: 10, removed: true },
  });
  // Not even when WhatsApp sends the message again, or the person changes the choice.
  await keep({ kind: 'group', keep: 'everything' });
  await file(group, 'one');
  assert.deepEqual(states(), { one: '' });
});

test('a file left out gets a new address without entering the queue', async (t) => {
  const { m, store, file, call, keep, serve, fetch, states, account } = await fixture(t, 'whatsapp');
  const group = { id: '12025550123-1@g.us', name: 'Project team', kind: 'group' };
  const at = Date.now() - 5000;
  await keep({ kind: 'group', keep: 'text' });
  await file(group, 'one', { at });
  await file(group, 'one', { at, pointer: 'newer' });
  assert.deepEqual(states(), { one: 'skipped' });
  assert.equal(m.message(account(), group.id, 'one').pointer, 'newer');
  assert.equal(m.message(account(), group.id, 'one').media!.error, 'not downloaded');
  // One that a person asked for stays in the queue, also after it was given up.
  await call('attachments.retry', { chat: group.id, message: 'one' });
  await file(group, 'one', { at, pointer: 'newest' });
  realign(store, account());
  assert.deepEqual(states(), { one: 'pending' });
  serve(async () => {
    throw new PublicError('Refused.');
  });
  await fetch();
  assert.deepEqual(states(), { one: 'failed' });
  await file(group, 'one', { at, pointer: 'the last one' });
  realign(store, account());
  assert.deepEqual(states(), { one: 'pending' });
  await file(group, 'two', { at: at + 1, pointer: undefined });
  await call('attachments.retry', { chat: group.id, message: 'two' });
  await file(group, 'two', { at: at + 1 });
  assert.deepEqual(states(), { one: 'pending', two: 'pending' });
  assert.equal(m.message(account(), group.id, 'two').pointer, 'address of two');
});

test('what was given up and asked for again in a whole chat stays in the queue', async (t) => {
  const { file, call, keep, serve, fetch, states } = await fixture(t, 'whatsapp');
  const at = Date.now() - 5000;
  await file(maya, 'one', { at, pointer: undefined });
  serve(async () => {
    throw new Gone('nobody has it');
  });
  await fetch();
  await keep({ chat: maya.id, keep: 'text' });
  assert.deepEqual(states(), { one: 'gone' });
  await call('attachments.retry', { chat: maya.id });
  await file(maya, 'one', { at });
  assert.deepEqual(states(), { one: 'pending' });
});
test('an inbox has no choice, and a restricted profile only chooses for its chats', async (t) => {
  const { file, keep, call, usage } = await fixture(t);
  await file(team, 'one');
  await file(news, 'two');
  const permissions = ['read', 'manage', 'cleanup'] as const;
  setProfile('helper', { accounts: ['demo'], permissions: [...permissions], chats: { demo: [team.id] } });
  setProfile('reader', { accounts: ['demo'], permissions: ['read'], chats: {} });
  assert.deepEqual(
    (await usage({}, 'helper')).rows.map((r) => r.id),
    [team.id],
  );
  assert.deepEqual(
    (await usage({}, 'helper')).types.map((r) => [r.kind, r.messages]),
    [
      ['direct', 0],
      ['group', 0],
      ['supergroup', 1],
      ['channel', 0],
    ],
  );
  await assert.rejects(usage({ chat: news.id }, 'helper'), /outside this profile/);
  await assert.rejects(keep({ chat: team.id, keep: 'text' }, 'reader'), /Permission denied/);
  for (const scope of [{ kind: 'channel' }, { chat: news.id }, { chat: [team.id, news.id] }])
    await assert.rejects(keep({ ...scope, keep: 'text' }, 'helper'), /outside this profile/);
  await assert.rejects(call('attachments.release', {}, 'helper'), /outside this profile/);
  assert.equal((await keep({ chat: team.id, keep: 'text' }, 'helper')).changed, true);
  for (const scope of [{}, { chat: team.id, kind: 'group' }])
    await assert.rejects(keep({ ...scope, keep: 'text' }), /some chats or one type/);
  await assert.rejects(keep({ chat: [team.id, 'missing'], keep: 'text' }), /not found/);
});

test('an inbox is always copied whole', async (t) => {
  const { keep, usage } = await fixture(t, 'email');
  await assert.rejects(keep({ kind: 'direct', keep: 'text' }), /always copied whole/);
  assert.deepEqual((await usage()).types, []);
});
