import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { sessionDir } from '../src/core/disk.ts';
import { type Factory, type Hooks, type Message } from '../src/core/model.ts';
import { Sessions } from '../src/core/sessions.ts';
import { Store } from '../src/core/store.ts';
import { Api } from '../src/interfaces/api.ts';

const account = 'demo';
const newAlias = 'renamed';
const message: Message = {
  id: 'm',
  chat: { id: 'c', name: 'Example' },
  at: Date.now(),
  from: 'Example',
  mine: false,
  text: 'Test',
};

async function fixture(t: test.TestContext, provider: 'whatsapp' | 'telegram' = 'whatsapp') {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-import-'));
  process.env.CHATMIRROR_HOME = path.join(tmp, 'state');
  const store = new Store();
  store.settings.mirror = path.join(tmp, 'mirror');
  const events: string[] = [];
  const oldHistory = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>();
  const hooks: Hooks[] = [];
  const options = { failClose: false, failConnect: false, slowClose: false };
  const factory: Factory = async (a, dir, h) => {
    const initial = hooks.length === 0;
    hooks.push(h);
    return {
      async start() {
        events.push('connect ' + a.id);
        if (options.failConnect) throw Error('network');
        if (initial) fs.writeFileSync(path.join(dir, 'login'), 'saved');
        h.ready('saved-identity');
      },
      async history(since) {
        events.push('history ' + a.id + ' ' + since);
        if (initial) {
          await h.receive(message, true);
          await oldHistory.promise;
        }
      },
      async close(logout) {
        events.push((logout ? 'logout ' : 'close ') + a.id);
        if (options.failClose) throw Error('failure');
        if (options.slowClose) await stopped.promise;
      },
      async download() {
        throw Error('not requested');
      },
      async send() {
        throw Error('not requested');
      },
      async resolve() {
        throw Error('not requested');
      },
    };
  };
  const sessions = new Sessions(store, factory);
  const api = new Api(sessions);
  t.after(async () => {
    stopped.resolve();
    oldHistory.resolve();
    await sessions.shutdown();
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  await sessions.connect(store.add(account, provider, undefined, 30, 0));
  const a = store.account(account);
  const rename = (confirmation?: string) =>
    api.call('owner', 'accounts.rename', { account, newAlias, confirmation }) as Promise<{
      renamed: boolean;
      interruptHistory: boolean;
      confirmation?: string;
      reconnect?: string;
    }>;
  const { confirmation, interruptHistory, renamed } = await rename();
  assert.ok(confirmation && interruptHistory && !renamed);
  assert.equal(sessions.status(a).syncing, true);
  return { store, sessions, api, events, hooks, options, oldHistory, stopped, a, rename, confirmation };
}

for (const provider of ['whatsapp', 'telegram'] as const) {
  test(
    provider + ' waits for import and provider, preserves login and pages, and restarts history',
    async (t) => {
      const { store, sessions, api, events, hooks, options, oldHistory, stopped, a, rename, confirmation } =
        await fixture(t, provider);
      options.slowClose = true;
      store.run("UPDATE messages SET download='failed'");
      store.run("UPDATE accounts SET gap='partial'");
      store.run("INSERT INTO requests VALUES('demo','test','sig','unknown',null)");
      store.run("INSERT INTO keeping VALUES('demo','c','text')");
      const changing = rename(confirmation);
      await turn();
      assert.equal(events.at(-1), 'close demo');
      await assert.rejects(api.call('owner', 'sync.resume', { account }), /Maintenance/);
      assert.equal(store.account(account).root, a.root);
      stopped.resolve();
      await turn();
      assert.ok(fs.existsSync(a.root));
      assert.ok(sessions.maintenance);
      oldHistory.resolve();
      const result = await changing;
      assert.equal(result.renamed, true);
      assert.equal(result.reconnect, 'pending');
      await turn();
      const next = store.account(newAlias);
      assert.equal(next.since, a.since);
      assert.equal(next.identity, a.identity);
      // The import under the new alias ended well, so its warning is over.
      assert.equal(next.gap, '');
      assert.equal(store.usage(newAlias).failed, 1);
      assert.equal(store.usage(newAlias).messages, 1);
      assert.ok(store.one('SELECT 1 FROM requests WHERE account=?', newAlias));
      assert.ok(store.one("SELECT 1 FROM keeping WHERE account=? AND keep='text'", newAlias));
      // A page that was still waiting follows the account.
      sessions.tick();
      assert.equal(store.one('SELECT 1 FROM pages WHERE dirty=1'), undefined);
      assert.ok(fs.readdirSync(next.root, { recursive: true }).some((p) => String(p).endsWith('.md')));
      assert.equal(fs.readFileSync(path.join(sessionDir(newAlias), 'login'), 'utf8'), 'saved');
      assert.ok(!fs.existsSync(a.root) && !fs.existsSync(sessionDir(account)));
      assert.deepEqual(events, [
        'connect demo',
        'history demo ' + a.since,
        'close demo',
        'connect renamed',
        'history renamed ' + a.since,
      ]);
      assert.equal(sessions.status(next).status, 'connected');
      store.add(account, provider, undefined, 30, 0);
      hooks[0].gap('late');
      hooks[0].stopped(true);
      await assert.rejects(hooks[0].receive({ ...message, id: 'late' }), /paused/);
      assert.equal(store.usage(account).messages, 0);
      assert.equal(store.account(newAlias).gap, '');
      assert.equal(store.account(account).gap, '');
      assert.deepEqual(store.all('PRAGMA foreign_key_check'), []);
    },
  );
}

test('preview alone leaves history running and consent cannot outlive a change in sync state', async (t) => {
  const { events, oldHistory, rename, confirmation, sessions, store, a } = await fixture(t);
  await turn();
  assert.equal(events.length, 2);
  assert.ok(sessions.status(a).syncing);
  oldHistory.resolve();
  await turn();
  await assert.rejects(rename(confirmation), /Preview changed/);
  assert.equal(events.length, 2);
  assert.equal(store.account(account).id, account);
  const idle = await rename();
  assert.equal(idle.interruptHistory, false);
  sessions.sync(a, sessions.clients.get(account)!);
  await assert.rejects(rename(idle.confirmation), /Preview changed/);
});

test('pairing and active transfers stay protected during import', async (t) => {
  const { sessions, events, rename, confirmation } = await fixture(t);
  const entry = sessions.clients.get(account)!;
  entry.busy = true;
  await assert.rejects(rename(confirmation), /transfers/);
  entry.busy = false;
  entry.ready = false;
  await assert.rejects(rename((await rename()).confirmation), /pairing/);
  assert.equal(events.length, 2);
});

test('a failed close keeps the original paths and blocks a second client', async (t) => {
  const { options, events, rename, confirmation, sessions, a } = await fixture(t);
  options.failClose = true;
  await assert.rejects(rename(confirmation), /close the provider safely/);
  assert.equal(sessions.status(a).status, 'restart required');
  assert.ok(fs.existsSync(a.root) && fs.existsSync(sessionDir(account)));
  await assert.rejects(sessions.connect(a), /stopping/);
  assert.equal(events.length, 3);
});

test('a 30 second timeout never commits later or overlaps clients', async (t) => {
  const { options, events, oldHistory, stopped, rename, confirmation, api, sessions, store, a } =
    await fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  options.slowClose = true;
  const changing = rename(confirmation);
  t.mock.timers.tick(30000);
  await assert.rejects(changing, /timed out/);
  assert.equal(sessions.maintenance, undefined);
  assert.equal(sessions.status(a).status, 'disconnecting');
  await assert.rejects(
    api.call('owner', 'accounts.remove', { account, confirm: account, keep: 'offline' }),
    /stopping/,
  );
  assert.equal(events.length, 3);
  oldHistory.resolve();
  stopped.resolve();
  await turn();
  assert.equal(store.account(account).identity, a.identity);
  assert.equal(sessions.status(a).status, 'connected');
  assert.equal(events[3], 'connect demo');
  assert.ok(!fs.existsSync(sessionDir(newAlias)));
});

test('a late destination conflict reconnects the original account', async (t) => {
  const { store, events, rename, confirmation, a, oldHistory, sessions } = await fixture(t);
  const changing = rename(confirmation);
  await turn();
  fs.mkdirSync(sessionDir(newAlias));
  oldHistory.resolve();
  await assert.rejects(changing, /Destination already exists/);
  await turn();
  assert.equal(store.account(account).root, a.root);
  assert.equal(sessions.status(a).status, 'connected');
  assert.equal(events[3], 'connect demo');
});

test('network failure after commit is visible under the new alias', async (t) => {
  const { options, rename, confirmation, oldHistory, store, sessions } = await fixture(t);
  options.failConnect = true;
  const changing = rename(confirmation);
  oldHistory.resolve();
  assert.equal((await changing).renamed, true);
  await turn();
  assert.equal(sessions.status(store.account(newAlias)).status, 'retrying');
  assert.ok(sessions.retry.has(newAlias) && !sessions.retry.has(account));
  assert.equal(store.one('SELECT * FROM maintenance'), undefined);
});

test('pending sends and staged uploads prevent the disconnect', async (t) => {
  const { sessions, a, api, rename, confirmation, events } = await fixture(t);
  const delivery = Promise.withResolvers<Message>();
  sessions.client(a).send = () => delivery.promise;
  const request = api.call('owner', 'messages.send', {
    account,
    chat: 'c',
    key: 'demo-send-operation',
    text: 'test',
  });
  await assert.rejects(rename(confirmation), /pending requests/);
  delivery.resolve({ ...message, id: 'out', mine: true });
  await request;
  await api.call('owner', 'attachments.upload', {
    account,
    name: 'test.txt',
    size: 2,
    data: 'YQ==',
    offset: 0,
  });
  await assert.rejects(rename((await rename()).confirmation), /uploads/);
  assert.equal(events.length, 2);
  api.messenger.files.reap(true);
});

test('shutdown during a rename does not reconnect or move the account', async (t) => {
  const { rename, confirmation, oldHistory, sessions, a, events } = await fixture(t);
  const changing = rename(confirmation);
  const quitting = sessions.shutdown();
  oldHistory.resolve();
  await assert.rejects(changing, /stopping/);
  await quitting;
  assert.ok(fs.existsSync(a.root));
  assert.equal(events.length, 3);
});

test('a paused import stays paused under the new alias', async (t) => {
  const { sessions, store, events, a, rename, oldHistory } = await fixture(t);
  await sessions.pause(a);
  oldHistory.resolve();
  const preview = await rename();
  assert.equal(preview.interruptHistory, false);
  assert.equal((await rename(preview.confirmation)).reconnect, 'not_requested');
  assert.equal(sessions.status(store.account(newAlias)).status, 'paused');
  assert.equal(events.length, 3);
});
