import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { Store } from '../src/core/store.ts';
import { Sessions } from '../src/core/sessions.ts';
import { Api } from '../src/interfaces/api.ts';
import { setProfile } from '../src/core/access.ts';
import { sessionDir } from '../src/core/disk.ts';
import {
  dayMs,
  isoDay,
  LoginRequired,
  PublicError,
  type Factory,
  type Message,
  type Hooks,
  type Pair,
} from '../src/core/model.ts';
import { listen, rpc } from '../src/interfaces/ipc.ts';
import { uploadFile } from '../src/interfaces/cli.ts';
import { until } from './until.ts';

async function fixture(t: test.TestContext) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cm-api-')));
  process.env.CHATMIRROR_HOME = path.join(tmp, 'state');
  const store = new Store();
  let sends = 0,
    fail = false,
    identity: string | undefined;
  const hooks: Record<string, Hooks> = {};
  const windows = new Map<string, number>();
  const old: Message = {
    id: 'old',
    chat: { id: 'a', name: 'Alice' },
    at: Date.now() - dayMs * 60,
    from: 'Alice',
    mine: false,
    text: 'Older item',
  };
  const recent = { ...old, id: '1', at: Date.now() - dayMs * 2, text: 'Older text' };
  const factory: Factory = async (a, _dir, h) => {
    hooks[a.id] = h;
    return {
      async start() {
        h.ready(identity || a.id);
      },
      async history(since) {
        windows.set(a.id, since);
        await h.receive(old, true);
        await h.receive(recent, true);
      },
      async close() {},
      async send(data) {
        sends++;
        if (fail) throw Error('failure after send');
        if (data.attachment) assert.equal(fs.statSync(data.attachment.path).size, 350000);
        const message = {
          chat: data.chat,
          id: 'sent-' + sends,
          mine: true,
          at: Date.now(),
          text: data.text,
          from: 'owner',
          replyTo: data.reply?.id,
        };
        await h.receive(message);
        return message;
      },
      async download() {
        throw Error('offline');
      },
      async resolve(target) {
        return { id: target, name: 'New recipient' };
      },
    };
  };
  const sessions = new Sessions(store, factory);
  const api = new Api(sessions);
  const server = await listen(() => api);
  t.after(async () => {
    server.close();
    await sessions.shutdown();
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  for (const id of ['first', 'second', 'third']) {
    const a = store.add(id, id === 'first' ? 'telegram' : 'whatsapp', path.join(tmp, id), 30, 0);
    await sessions.connect(a);
  }
  await new Promise<void>((resolve) => setImmediate(resolve));
  const account = 'first';
  setProfile('guest', { accounts: [account], permissions: ['read'], chats: { first: ['a'] } });
  setProfile('operator', {
    accounts: [account],
    permissions: ['read', 'download', 'send', 'sync', 'manage', 'cleanup'],
    chats: {},
  });
  return {
    api,
    windows,
    store,
    tmp,
    hooks,
    guest: rpc('guest'),
    op: rpc('operator'),
    account,
    sessions,
    sends: () => sends,
    setFail: () => (fail = true),
    setIdentity: (id: string) => (identity = id),
  };
}
test('three accounts, restricted profiles, one IPC service, expiry and history extension', async (t) => {
  const { api, guest, op, account, store, hooks } = await fixture(t);
  await assert.rejects(
    listen(() => api),
    /already running/,
  );
  assert.equal(store.usage(account).messages, 1);
  assert.equal(store.usage('second').messages, 1);
  assert.equal(((await guest('accounts.list', {})) as any[]).length, 1);
  await hooks.first.receive({
    id: '1',
    chat: { name: 'Other', id: 'b' },
    at: Date.now(),
    from: 'Other',
    mine: false,
    text: 'Older chat',
  });
  assert.equal(((await guest('messages.search', { account, text: 'Older' })) as any[]).length, 1);
  await assert.rejects(guest('messages.list', { account, chat: 'b' }));
  await assert.rejects(guest('chats.list', { account: 'second' }));
  await assert.rejects(guest('accounts.remove', { account, keep: 'files', confirm: account }));
  await assert.rejects(guest('messages.send', { account, chat: 'a', key: 'x', text: 'no' }));
  await op('sync.history', { account, days: 90 });
  assert.equal(store.usage(account).messages, 3);
  const [p] = (await op('cleanup.preview', { account: '*', part: 'all', olderThan: '30d' })) as any[];
  await op('cleanup.confirm', { account, confirmation: p.confirmation });
  assert.equal(store.usage(account).messages, 2);
  await op('sync.resume', { account });
  assert.equal(store.usage(account).messages, 2);
});
test('replies, stream uploads, echo deduplication, new recipients and uncertain delivery', async (t) => {
  const { op, account, sends, setFail, tmp, store } = await fixture(t);
  const file = path.join(tmp, 'image.jpg');
  fs.writeFileSync(file, Buffer.alloc(350000));
  const upload = await uploadFile(op, account, file);
  await op('messages.reply', { account, chat: 'a', message: '1', text: 'reply', upload, key: 'reply' });
  assert.equal(store.usage(account).messages, 2);
  const send = { account, text: 'outbound', target: '+12025550102', key: '1' };
  await op('messages.send', send);
  await op('messages.send', send);
  await assert.rejects(op('messages.send', { ...send, text: 'oops' }));
  assert.equal(sends(), 2);
  setFail();
  await assert.rejects(op('messages.send', { ...send, key: 'uncertain' }), /uncertain/);
  const r = await op('messages.send', { ...send, key: 'uncertain' });
  assert.deepEqual(r, { status: 'unknown', chat: send.target });
  assert.equal(sends(), 3);
});
test('account removal keeps files, prevents identity mixing and supports subsequent reindex', async (t) => {
  const { sessions, store, op, account, setIdentity } = await fixture(t);
  await op('accounts.remove', { account, confirm: account, keep: 'files' });
  assert.equal(store.account(account).active, -1);
  setIdentity('wrong');
  const pair = { ask: async () => '', show: () => {} };
  await assert.rejects(sessions.connect(store.account(account), pair), /Identity differs/);
  setIdentity(account);
  await sessions.connect(store.account(account), pair);
  assert.equal(store.usage(account).messages, 1);
  await op('accounts.remove', { account, confirm: account, keep: 'offline' });
  assert.equal(store.account(account).active, 0);
  assert.equal(store.usage(account).messages, 1);
});
test('pause an account, retain another and resume media after a temporary error', async (t) => {
  const { account, op, sessions, store, hooks } = await fixture(t);
  await hooks.first.receive({
    id: 'media',
    chat: { name: 'Other', id: 'b' },
    at: Date.now(),
    from: 'Other',
    mine: false,
    text: 'photo',
    media: { name: 'file.png', mime: 'image/png' },
  });
  const a = store.account(account);
  await sessions.m.fetchOne(a, sessions.client(a), () => true);
  // It tries again by itself, but not right now.
  assert.equal(store.usage(account).pending, 1);
  assert.ok((await sessions.m.fetchOne(a, sessions.client(a), () => true)) > Date.now());
  store.run("UPDATE messages SET download='failed' WHERE id='media'");
  await op('sync.pause', { account });
  assert.throws(() => sessions.client(store.account(account)));
  assert.ok(sessions.client(store.account('second')));
  await op('sync.resume', { account });
  assert.equal(store.usage(account).pending, 1);
  assert.equal(store.one('SELECT * FROM attempts'), undefined);
});

test('failed files can be asked for again a few at a time', async (t) => {
  const { store, sessions, hooks, api, guest, op } = await fixture(t);
  const at = Date.now();
  for (let i = 0; i < 5; i++)
    await hooks.first.receive({
      id: 'file' + i,
      chat: { id: i % 2 ? 'a' : 'b', name: 'Alice' },
      from: 'Alice',
      mine: false,
      text: '',
      at: at + i,
      media: { name: 'a.txt', mime: 'text/plain' },
    });
  store.run("UPDATE messages SET download='failed' WHERE download='pending'");
  const waiting = () =>
    store
      .all<{ id: string }>("SELECT id FROM messages WHERE download='pending' ORDER BY id")
      .map((r) => r.id);
  assert.deepEqual(await api.call('owner', 'attachments.retry', { account: 'first', limit: 2 }), {
    account: 'first',
    requested: 2,
  });
  assert.deepEqual(waiting(), ['file3', 'file4']);
  const one = { account: 'first', chat: 'b', message: 'file0' };
  await assert.rejects(guest('attachments.retry', one), /Permission denied/);
  assert.deepEqual(await op('attachments.retry', one), { account: 'first', requested: 1 });
  await assert.rejects(op('attachments.retry', { account: 'first', message: 'file1' }), /needs its chat/);
  assert.deepEqual(waiting(), ['file0', 'file3', 'file4']);
  await sessions.resume(store.account('first'));
  assert.equal(waiting().length, 5);
});

test('without its folder an account stops, starts no second archive and goes on when the folder returns', async (t) => {
  const { store, sessions, hooks, tmp, api } = await fixture(t);
  const { setTimeout: real } = globalThis;
  t.mock.method(globalThis, 'setTimeout', (run: () => void, ms = 0, ...rest: []) =>
    real(run, ms / 100, ...rest),
  );
  const status = () => sessions.status(store.account('first'));
  const message = { chat: { id: 'a', name: 'Alice' }, from: 'Alice', mine: false, at: Date.now() };
  sessions.tick();
  const [root, away] = ['first', 'away'].map((name) => path.join(tmp, name));
  fs.renameSync(root, away);
  await hooks.first.receive({ ...message, id: 'before', text: 'Only in the index' });
  sessions.tick();
  await until(() => status().status === 'folder missing');
  assert.equal(status().issue, 'Mirror folder missing. Reconnect its disk or restore the folder.');
  assert.equal(sessions.status(store.account('second')).status, 'connected');
  await assert.rejects(sessions.connect(store.account('first')), /Mirror folder missing/);
  await assert.rejects(
    api.call('owner', 'accounts.remove', { account: 'first', keep: 'files', confirm: 'first' }),
    /Mirror folder missing/,
  );
  // An empty folder in its place is a disk that is not mounted.
  fs.mkdirSync(root);
  sessions.tick();
  assert.deepEqual(fs.readdirSync(root), []);
  fs.rmdirSync(root);
  fs.renameSync(away, root);
  await until(() => status().status === 'connected');
  sessions.tick();
  assert.equal(status().issue, '');
  assert.match(
    fs.readFileSync(
      path.join(sessions.m.dir(store.account('first'), 'a'), isoDay(message.at) + '.md'),
      'utf8',
    ),
    /Only in the index/,
  );
});

test('a removal ends also without the folder, and what waits is kept or erased as the person asks', async (t) => {
  const { store, sessions, hooks, tmp } = await fixture(t);
  const a = () => store.account('second');
  const waiting = () => store.one<{ n: number }>('SELECT count(*) n FROM arrivals')!.n;
  const arrive = (id: string) =>
    hooks.second.arrive('second', [
      {
        type: 'message',
        history: false,
        message: {
          id,
          chat: { id: 'a', name: 'Alice' },
          from: 'Alice',
          mine: false,
          at: Date.now(),
          text: id,
        },
      },
    ]);
  const [root, away] = ['second', 'away'].map((name) => path.join(tmp, name));
  fs.renameSync(root, away);
  arrive('one');
  await sessions.remove(a(), false);
  assert.equal(sessions.status(a()).status, 'offline');
  assert.ok(!fs.existsSync(sessionDir('second')));
  assert.equal(waiting(), 1);
  // The disk is back. Even without a login, the message joins the others.
  fs.renameSync(away, root);
  sessions.tick();
  await until(() => !waiting());
  assert.equal(store.usage('second').messages, 2);
  // No space either.
  await sessions.connect(a(), { ask: async () => '', show: () => {} });
  store.run("UPDATE accounts SET quota=1 WHERE id='second'");
  arrive('two');
  await until(() => a().paused === 2);
  await sessions.remove(a(), false);
  assert.equal(waiting(), 1);
  await assert.rejects(sessions.remove(a(), true), /still wait to be archived/);
  store.run("UPDATE accounts SET quota=0 WHERE id='second'");
  await sessions.resume(a());
  sessions.tick();
  await until(() => !waiting());
  assert.equal(store.usage('second').messages, 3);
  // The folder is gone for good, and so is the login. Nothing private stays here.
  fs.rmSync(root, { recursive: true });
  await sessions.remove(a(), true);
  assert.equal(store.usage('second').messages, 0);
  assert.equal(sessions.status(a()).status, 'files only');
});

test('one bad message or another person does not hold the queue', async (t) => {
  const { store, sessions, hooks } = await fixture(t);
  const chat = { id: 'a', name: 'Alice' };
  const message = (id: string) => ({ id, chat, from: 'Alice', mine: false, at: Date.now(), text: id });
  const item = (message: object) => ({
    type: 'message' as const,
    history: false,
    message: message as Message,
  });
  const broken = { ...message('broken'), chat: null };
  hooks.second.arrive('second', [item(message('before')), item(broken)]);
  // Another phone was linked by mistake before this one. Its messages do not belong here.
  sessions.arrivals.keep(store.account('second'), 'stranger', [item(message('foreign'))]);
  hooks.second.arrive('stranger', [item(message('foreign, later'))]);
  hooks.second.arrive('second', [item(message('after'))]);
  const left = () => store.all<{ failed: number }>('SELECT failed FROM arrivals').map((r) => r.failed);
  await until(() => left().length === 1);
  const ids = store.all<{ id: string }>("SELECT id FROM messages WHERE account='second' ORDER BY id");
  assert.deepEqual(
    ids.map((r) => r.id),
    ['1', 'after', 'before'],
  );
  assert.deepEqual(left(), [1]);
  assert.match(sessions.status(store.account('second')).issue, /could not be archived/);
  // The next start tries again, and a person who removes the account does not keep it.
  new Sessions(store);
  assert.deepEqual(left(), [0]);
  sessions.tick();
  await until(() => left()[0] === 1);
  await sessions.remove(store.account('second'), true);
  assert.deepEqual(left(), []);
});

for (const before of ['removed', 'refused'])
  test(`a prompt about a ${before} login cannot replace one that works by now`, async (t) => {
    const { store, sessions } = await fixture(t);
    const a = () => store.account('second');
    const login = path.join(sessionDir('second'), 'login');
    if (before === 'removed') await sessions.remove(a(), false);
    else {
      fs.writeFileSync(login, 'old');
      await sessions.stop(a(), false);
      const { factory } = sessions;
      sessions.factory = async (...args) => {
        const client = await factory(...args),
          { start } = client;
        client.start = async (pair) => {
          if (!pair) throw new LoginRequired();
          return start(pair);
        };
        return client;
      };
    }
    const asked = Promise.withResolvers<void>(),
      prompt = Promise.withResolvers<Pair>();
    const late = sessions.connect(a(), () => {
      asked.resolve();
      return prompt.promise;
    });
    await asked.promise;
    const pair = { ask: async () => '', show: () => {} };
    await sessions.connect(a(), pair);
    fs.writeFileSync(login, 'new');
    // The new login works, even if nothing uses it at this moment.
    if (before === 'refused') await sessions.pause(a());
    prompt.resolve(pair);
    await assert.rejects(late, /connected meanwhile/);
    assert.equal(fs.readFileSync(login, 'utf8'), 'new');
    assert.equal(sessions.status(a()).status, before === 'refused' ? 'paused' : 'connected');
  });

test('a receipt tells what may still leave, and nobody sends twice because of a full disk', async (t) => {
  const { store, sessions, op, account } = await fixture(t);
  const client = sessions.client(store.account(account));
  const { resolve } = client;
  const status = async (key: string) =>
    ((await op('messages.status', { account, key })) as { status: string }).status;
  const asked = Promise.withResolvers<void>(),
    looking = Promise.withResolvers<void>();
  client.resolve = async (target) => {
    asked.resolve();
    await looking.promise;
    return resolve(target);
  };
  const sending = op('messages.send', { account, target: '@new', text: 'Hi', key: 'new' });
  await asked.promise;
  assert.equal(await status('new'), 'pending or unknown');
  looking.resolve();
  await sending;
  assert.equal(await status('new'), 'accepted');
  client.resolve = async () => {
    throw new PublicError('No account found.');
  };
  const nobody = { account, target: '@nobody', text: 'Hi', key: 'nobody' };
  await assert.rejects(op('messages.send', nobody), /No account found/);
  await assert.rejects(status('nobody'), /Operation not found/);

  let sent = 0;
  client.send = async ({ chat, text }) => {
    store.db.exec('PRAGMA query_only=1');
    return { chat, text, id: 'full-' + ++sent, from: 'Me', mine: true, at: Date.now() };
  };
  const message = { account, chat: 'a', text: 'Once', key: 'full' };
  await assert.rejects(op('messages.send', message), /Delivery uncertain/);
  assert.equal(await status('full'), 'pending or unknown');
  store.db.exec('PRAGMA query_only=0');
  assert.equal(await status('full'), 'accepted');
  await op('messages.send', message);
  assert.equal(sent, 1);
  assert.equal(sessions.m.message(store.account(account), 'a', 'full-1').text, 'Once');
});

test('a file sent from here is saved right away', async (t) => {
  const { store, sessions, op, account } = await fixture(t);
  const a = store.account(account);
  sessions.tick();
  await until(() => sessions.clients.get(account)!.media === Infinity);
  const client = sessions.client(a);
  client.send = async ({ chat, text }) => ({
    ...{ chat, text, id: 'sent', from: 'Me', mine: true, at: Date.now() },
    media: { name: 'notes.txt', mime: 'text/plain' },
  });
  client.download = async () =>
    (async function* () {
      yield Buffer.from('Notes');
    })();
  await op('messages.send', { account, chat: 'a', text: 'Look', key: 'file' });
  sessions.tick();
  await until(() => store.usage(account).pending === 0);
  assert.equal(store.usage(account).failed, 0);
  assert.ok(sessions.m.message(a, 'a', 'sent').media!.file);
});

test('an incomplete import tries again by itself, less often each time', async (t) => {
  const { store, sessions, account } = await fixture(t);
  await until(() => !sessions.clients.get(account)!.history);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const client = sessions.client(store.account(account));
  let passes = 0,
    broken = true;
  client.history = async () => {
    passes++;
    if (broken) throw Error('Connection lost');
  };
  sessions.sync(store.account(account), sessions.clients.get(account)!);
  const status = () => sessions.status(store.account(account));
  const after = async (minutes: number) => {
    t.mock.timers.setTime(Date.now() + minutes * 60000);
    sessions.tick();
    await until(() => !status().syncing);
    return passes;
  };
  await until(() => !status().syncing);
  assert.match(status().issue, /History incomplete/);
  assert.deepEqual([await after(0.5), await after(0.6), await after(4), await after(1.1)], [1, 2, 2, 3]);
  broken = false;
  assert.equal(await after(15), 4);
  assert.equal(status().issue, '');
  assert.equal(await after(600), 4);
});

test('more space brings back the files that did not fit, and a new start settles what was being sent', async (t) => {
  const { store, sessions, hooks, op, account } = await fixture(t);
  const a = () => store.account(account);
  sessions.tick();
  await hooks.first.receive({
    id: 'large',
    chat: { id: 'a', name: 'Alice' },
    at: Date.now(),
    from: 'Alice',
    mine: false,
    text: '',
    media: { name: 'a.txt', mime: 'text/plain', size: 90000 },
  });
  await op('accounts.configure', { account, quota: 50000 });
  sessions.client(a()).download = async () =>
    (async function* () {
      yield Buffer.alloc(90000);
    })();
  const file = () => sessions.m.message(a(), 'a', 'large').media!;
  sessions.tick();
  await until(() => file().error === 'waiting for space');
  assert.equal(a().paused, 0);
  await op('accounts.configure', { account, quota: 0 });
  sessions.tick();
  await until(() => file().file);
  store.run("INSERT INTO requests VALUES('first','demo','sig','pending',null)");
  sessions.boot();
  const request = store.one<{ status: string }>("SELECT status FROM requests WHERE key='demo'");
  assert.equal(request!.status, 'unknown');
});

test('quitting after a large import does not write for long', async (t) => {
  const { store, sessions } = await fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  let writes = 0;
  // Each step takes a second, and there are more than anyone waits for.
  sessions.m.flush = () => {
    t.mock.timers.setTime(Date.now() + 1000);
    return ++writes < 100;
  };
  await sessions.shutdown();
  assert.ok(writes < 10, String(writes));
  assert.ok(store.one('SELECT 1 FROM pages WHERE dirty=1'));
});

test('a folder that is gone for good starts again after a new login', async (t) => {
  const { store, sessions, tmp } = await fixture(t);
  sessions.tick();
  const first = store.account('first');
  fs.rmSync(path.join(tmp, 'first'), { recursive: true });
  await sessions.remove(first, false);
  await sessions.connect(store.account('first'), { ask: async () => '', show: () => {} });
  sessions.tick();
  const [page] = fs
    .readdirSync(sessions.m.dir(store.account('first'), 'a'))
    .filter((name) => name.endsWith('.md'));
  assert.ok(page);
  assert.equal(sessions.status(store.account('first')).status, 'connected');
});

test('changing a profile cannot redirect a whole-account cleanup to a permitted chat', async (t) => {
  const { op, account, store } = await fixture(t);
  const [p] = (await op('cleanup.preview', { account, olderThan: '1d', part: 'all' })) as {
    confirmation: string;
  }[];
  setProfile('operator', { accounts: [account], permissions: ['cleanup'], chats: { [account]: ['a'] } });
  await assert.rejects(op('cleanup.confirm', { account, confirmation: p.confirmation }));
  await assert.rejects(op('cleanup.confirm', { account, chat: 'a', confirmation: p.confirmation }));
  assert.equal(store.usage(account).messages, 1);
  const [specific] = (await op('cleanup.preview', { account, chat: 'a', olderThan: '1d', part: 'all' })) as {
    confirmation: string;
  }[];
  await op('cleanup.confirm', { account, chat: 'a', confirmation: specific.confirmation });
  assert.equal(store.usage(account).messages, 0);
});

test('history extension while paused uses the requested date instead of the last sync', async (t) => {
  const { account, op, store, windows } = await fixture(t);
  assert.ok(store.account(account).last);
  await op('sync.pause', { account });
  await op('sync.history', { account, days: 90 });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(windows.get(account), store.account(account).since);
  assert.ok(windows.get(account)! <= Date.now() - dayMs * 90);
});
test('scoped senders can check receipts only while the chat remains allowed', async (t) => {
  const { account, guest } = await fixture(t);
  const permissions = (id: string) =>
    setProfile('guest', { accounts: [account], permissions: ['send'], chats: { [account]: [id] } });
  permissions('a');
  await guest('messages.send', { account, key: 'scoped', chat: 'a', text: 'test' });
  assert.equal(
    ((await guest('messages.status', { account, key: 'scoped' })) as { status: string }).status,
    'accepted',
  );
  permissions('b');
  await assert.rejects(guest('messages.status', { account, key: 'scoped' }));
});

test('reacting takes the permission to send, in a chat of the profile and to a message that is here', async (t) => {
  const { hooks, guest, op, account, store, sessions } = await fixture(t);
  const done: unknown[] = [],
    slow = Promise.withResolvers<void>();
  Object.assign(sessions.client(store.account(account)), {
    reactions: async () => ['🔥', '👍'],
    react: async (m: Message, emoji: string | null) => {
      done.push([m.chat.id, m.id, emoji]);
      if (emoji === '😱') throw Error('Something with private details');
      if (emoji === '🔥') await slow.promise;
    },
  });
  type Client = typeof guest;
  const react = (who: Client, chat = 'a', emoji = '👍', message = '1') =>
    who('messages.react', { account, chat, message, emoji });
  const list = (who: Client, chat = 'a') => who('chats.reactions', { account, chat });
  await assert.rejects(react(guest), /Permission denied/);
  await assert.rejects(list(guest), /Permission denied/);
  setProfile('guest', { accounts: [account], permissions: ['send'], chats: { [account]: ['a'] } });
  assert.deepEqual(await react(guest), { chat: 'a', message: '1', emoji: '👍' });
  assert.deepEqual(await react(guest, 'a', 'none'), { chat: 'a', message: '1', emoji: null });
  assert.deepEqual(await list(guest), { emojis: ['👍', '🔥'], any: false });
  await hooks.first.receive({
    ...{ chat: { id: 'b', name: 'Other' }, id: '1', at: Date.now() },
    ...{ text: 'Other', mine: false, from: 'Example' },
  });
  await assert.rejects(react(guest, 'b'), /outside/);
  await assert.rejects(list(guest, 'b'), /outside/);
  assert.deepEqual(done, [
    ['a', '1', '👍'],
    ['a', '1', null],
  ]);
  // The next one on the same message waits for the one before, whatever becomes of it. No other message does.
  const [failed, first, last] = ['😱', '🔥', '👍'].map((emoji) => react(op, 'a', emoji));
  await assert.rejects(failed, (e: Error) => /^Nobody confirmed this reaction/.test(e.message));
  await react(op, 'b');
  assert.deepEqual(done.slice(2), [
    ['a', '1', '😱'],
    ['a', '1', '🔥'],
    ['b', '1', '👍'],
  ]);
  slow.resolve();
  await Promise.all([first, last]);
  assert.deepEqual(done.slice(5), [['a', '1', '👍']]);
  await assert.rejects(react(op, 'a', 'ok'), /Use one emoji, or the word none/);
  await assert.rejects(react(op, 'a', '👍', 'missing'), /Message not found/);
  await assert.rejects(react(op, 'missing'), /not found/);
  // The other accounts of this test have clients that cannot react, like an inbox, which never sends.
  store.add('inbox', 'email', undefined, 0, 0);
  setProfile('operator', { accounts: ['*'], permissions: ['send', 'cleanup'], chats: {} });
  for (const [name, more] of [
    ['messages.react', { message: '1', emoji: '👍' }],
    ['chats.reactions', {}],
  ] as const)
    await assert.rejects(op(name, { account: 'inbox', chat: 'a', ...more }), /only receive/);
  await hooks.first.receive({
    ...{ chat: { id: 'a', name: 'Alice' }, id: 'photo', at: Date.now() - dayMs * 2 },
    ...{ text: 'The sketches', mine: false, from: 'Alice', media: { name: 'a.png', mime: 'image/png' } },
  });
  const selection = { account, chat: 'a', olderThan: '1d', part: 'text' };
  const [plan] = (await op('cleanup.preview', selection)) as { confirmation: string }[];
  await op('cleanup.confirm', { account, chat: 'a', confirmation: plan.confirmation });
  await assert.rejects(react(op, 'a', '👍', 'photo'), /A cleanup removed the text/);
  hooks.first.deleted('b', ['1']);
  await assert.rejects(react(op, 'b'), /Cannot react to a deleted message/);
  assert.equal(done.length, 6);
});

test('read profiles get reactions only with the original permitted message', async (t) => {
  const { hooks, guest, account, store } = await fixture(t);
  const add = (room: string, emoji: string) =>
    hooks.first.react(room, '1', {
      type: 'snapshot',
      reactions: [{ emoji, count: 3, actors: [] }],
      observedAt: Date.now(),
    });
  add('b', '🤫');
  add('a', '👍');
  await hooks.first.receive({
    chat: { id: 'b', name: 'Other' },
    id: '1',
    at: Date.now(),
    text: 'Older',
    mine: false,
    from: 'Example',
  });
  assert.equal(store.usage(account).messages, 2);
  const allowed = (await guest('messages.list', { account, chat: 'a' })) as {
    reactions: { emoji: string }[];
  }[];
  assert.equal(allowed[0].reactions[0].emoji, '👍');
  assert.deepEqual(await guest('messages.search', { account, text: 'Older' }), allowed);
  assert.deepEqual(await guest('messages.search', { account, text: '👍' }), []);
  await assert.rejects(guest('messages.list', { account, chat: 'b' }));
  await assert.rejects(guest('messages.list', { account: 'second', chat: 'a' }));
});

test('extension to all available history persists independently of provider warnings', async (t) => {
  const { op, account, hooks, store, windows } = await fixture(t);
  await op('sync.history', { account, days: 0 });
  await new Promise<void>((done) => setImmediate(done));
  hooks[account].gap('Older history unavailable.');
  assert.equal(windows.get(account), 0);
  const copy = new Store();
  try {
    const latest = copy.account(account);
    assert.equal(latest.days, 0);
    assert.equal(latest.since, 0);
    assert.equal(latest.gap, 'Older history unavailable.');
    assert.equal(store.usage(account).messages, 2);
  } finally {
    copy.close();
  }
});
test('authorized rename updates explicit grants and restrictions, preserves queued work and reconnects', async (t) => {
  const { api, guest, op, store, sessions, account, setIdentity, tmp } = await fixture(t);
  const args = { account, newAlias: 'demo-tg' };
  const rename = (params: Record<string, unknown>) =>
    op('accounts.rename', params) as Promise<{ confirmation: string; moveDefault: boolean }>;
  await assert.rejects(guest('accounts.rename', args), /Permission/);
  await assert.rejects(rename({ ...args, newAlias: 'SECOND' }), /WhatsApp/);
  await assert.rejects(rename({ ...args, newAlias: '../outside' }), /letters/);
  setProfile('restricted', { accounts: ['*'], chats: { first: ['a'] }, permissions: ['manage'] });
  await assert.rejects(api.call('restricted', 'accounts.rename', args), /outside/);
  setProfile('collision', { accounts: ['demo-tg'], chats: {}, permissions: ['read'] });
  await assert.rejects(rename(args), /profile/);
  setProfile('collision', { accounts: ['second'], chats: {}, permissions: ['read'] });
  const preview = await rename(args);
  assert.equal(preview.moveDefault, false);
  assert.ok(!('root' in preview));
  await assert.rejects(
    rename({ ...args, newAlias: 'different', confirmation: preview.confirmation }),
    /Preview/,
  );
  const { confirmation } = await rename(args);
  setIdentity(account);
  store.run("INSERT INTO cuts VALUES('first','a','text',1)");
  store.run("INSERT INTO requests VALUES('first','demo','sig','unknown',null)");
  store.run("INSERT INTO garbage VALUES('first','pending')");
  store.run("UPDATE messages SET download='pending' WHERE account='first'");
  const auth = path.join(tmp, 'state', 'sessions', 'first', 'session');
  fs.writeFileSync(auth, 'credential fixture');
  await rename({ ...args, confirmation });
  await new Promise<void>((done) => setImmediate(done));
  assert.equal(sessions.clients.get('demo-tg')?.ready, true);
  assert.equal(fs.readFileSync(auth.replace('/first/', '/demo-tg/'), 'utf8'), 'credential fixture');
  assert.equal(store.account('demo-tg').root, path.join(tmp, 'first'));
  assert.equal(store.usage('demo-tg').pending, 1);
  for (const table of ['chats', 'messages', 'pages', 'requests', 'garbage', 'cuts'])
    assert.ok(store.one('SELECT * FROM ' + table + ' WHERE account=?', 'demo-tg'));
  assert.deepEqual(store.all('PRAGMA foreign_key_check'), []);
  assert.equal(
    ((await guest('messages.search', { account: 'demo-tg', text: 'older' })) as unknown[]).length,
    1,
  );
  await assert.rejects(guest('messages.list', { account: 'demo-tg', chat: 'b' }), /outside/);
  store.add('first', 'whatsapp', path.join(tmp, 'reused'), 0, 0);
  await assert.rejects(guest('chats.list', { account: 'first' }), /outside/);
  await assert.rejects(op('chats.list', { account: 'first' }), /outside/);
});
