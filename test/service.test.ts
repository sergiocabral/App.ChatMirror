import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { Store } from '../src/core/store.ts';
import { Sessions } from '../src/core/sessions.ts';
import { Api } from '../src/interfaces/api.ts';
import { setProfile } from '../src/core/access.ts';
import { dayMs, type Factory, type Message, type Hooks } from '../src/core/model.ts';
import { listen, rpc } from '../src/interfaces/ipc.ts';
import { uploadFile } from '../src/interfaces/cli.ts';

async function fixture(t: test.TestContext) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-api-'));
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
  assert.equal(store.usage(account).failed, 1);
  await op('sync.pause', { account });
  assert.throws(() => sessions.client(store.account(account)));
  assert.ok(sessions.client(store.account('second')));
  await op('sync.resume', { account });
  assert.equal(store.usage(account).pending, 1);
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
