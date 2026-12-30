import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { once } from 'node:events';
import http from 'node:http';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import pkg from '../package.json' with { type: 'json' };
import { setProfile } from '../src/core/access.ts';
import { initStorage } from '../src/core/disk.ts';
import { WebServer } from '../src/web/server.ts';
import { wait } from '../src/core/model.ts';
import { observe } from '../src/modules/addresses.ts';
import { ImapServer } from './imap-fixture.ts';
import { fixture, reserve, unused } from './web-fixture.ts';

async function panel(base: string) {
  const home = await fetch(base);
  assert.match(home.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
  assert.equal(home.headers.get('cache-control'), 'no-store');
  const token = (await home.text()).match(/name="chatmirror" content="([^"]+)"/)?.[1];
  assert.ok(token);
  const headers = { 'X-ChatMirror': token, 'content-type': 'application/json', origin: base };
  const post = (op: string, args: unknown = {}, override: Record<string, string> = {}) =>
    fetch(base + '/api', {
      method: 'POST',
      headers: { ...headers, ...override },
      body: JSON.stringify({ op, args }),
    });
  const call = async (op: string, args: unknown = {}) => {
    const res = await post(op, args);
    const body = (await res.json()) as any;
    assert.equal(res.status, 200, op + ' ' + body.error);
    return body;
  };
  return { token, post, call };
}
test('owner web settings default off, persist through menu and service restarts, and never bypass the gateway', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-web-service-'));
  process.env.CHATMIRROR_HOME = tmp;
  const cmd = path.resolve('bin/chatmirror');
  const cli = (...args: string[]) => JSON.parse(execFileSync(cmd, ['web', ...args], { encoding: 'utf8' }));
  const boot = async () => {
    const child = spawn(cmd, ['--headless'], { stdio: ['ignore', 'pipe', 'inherit'] });
    const stop = async () => {
      if (child.exitCode === null) {
        child.kill();
        await once(child, 'exit');
      }
    };
    t.after(stop);
    await once(child.stdout, 'data');
    return stop;
  };
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const port = await unused();
  const stop = await boot();
  assert.deepEqual(cli('status'), { enabled: false, running: false, port: 8787, host: '127.0.0.1' });
  setProfile('restricted', { accounts: ['*'], chats: {}, permissions: ['manage', 'read'] });
  for (const [command, input] of [
    ['chatmirror web start', ''],
    ['chatmirror rpc', JSON.stringify({ op: 'web.start', args: {} })],
  ]) {
    const result = spawnSync(cmd, ['gateway', 'restricted'], {
      input,
      env: { ...process.env, SSH_ORIGINAL_COMMAND: command },
    });
    assert.notEqual(result.status, 0);
  }
  assert.equal(cli('status').enabled, false);
  assert.equal(cli('start', '--port', String(port)).running, true);
  const base = 'http://127.0.0.1:' + port;
  const old = await panel(base);
  await stop();
  const again = await boot();
  assert.equal(cli('status').running, true);
  const live = await panel(base);
  assert.notEqual(old.token, live.token);
  assert.equal((await old.post('web.stop')).status, 403);
  assert.equal((await live.call('web.stop')).enabled, false);
  assert.equal(cli('status').running, false);
  await again();
  const stopped = await boot();
  assert.equal(cli('status').running, false);
  assert.equal(cli('status').port, port);
  await stopped();
  const menu = execFileSync(cmd, [], { input: 'w\ne\ny\n\nq\n', encoding: 'utf8' });
  assert.match(menu, /Enabled.*Running/);
  assert.equal(initStorage().web.enabled, true);
  await boot();
  assert.equal(cli('stop').enabled, false);
});
test('port collision keeps the previous listener and preferences. Invalid settings fail closed', async (t) => {
  const { web, api, tmp, start } = await fixture(t);
  const { port, server } = await reserve();
  t.after(() => {
    server.close();
  });
  await web.control('web.port', { port });
  assert.equal(web.status().running, false);
  const base = await start();
  const old = web.status().port;
  await assert.rejects(web.control('web.start', { port }), /conflict/);
  await assert.rejects(web.control('web.start', { port: 65536 }), /1024/);
  assert.equal(web.status().port, old);
  assert.equal(initStorage().web.port, old);
  await panel(base);
  await web.shutdown();
  const file = path.join(tmp, 'state', 'settings.json');
  for (const web of [{ port: 0, enabled: true }, { port, enabled: 'true' }, null]) {
    fs.writeFileSync(file, JSON.stringify({ ...api.sessions.s.settings, web }));
    assert.equal(initStorage().web.enabled, false);
  }
  api.sessions.s.settings.web = { port, enabled: true };
  const blocked = (api.web = new WebServer(api));
  await blocked.boot();
  assert.match(blocked.status().error!, /conflict/);
  assert.equal(blocked.status().running, false);
  assert.equal(((await api.call('owner', 'accounts.list', {})) as unknown[]).length, 4);
  await blocked.shutdown();
});
test('web API rejects foreign hosts, origins, stale headers, unlisted methods and file paths', async (t) => {
  const { start, tmp, png } = await fixture(t);
  const base = await start();
  const { call, post } = await panel(base);
  const code = await new Promise<number | undefined>((resolve, reject) => {
    http
      .get(base, { headers: { host: 'example.invalid' } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      })
      .on('error', reject);
  });
  assert.equal(code, 403);
  for (const extra of [
    { origin: 'https://example.invalid' },
    { 'X-ChatMirror': 'no' },
    { 'content-type': 'text/plain' },
    { origin: 'null' },
    { 'sec-fetch-site': 'cross-site' },
  ] as Record<string, string>[]) {
    assert.equal((await post('overview', {}, extra)).status, 403);
  }
  assert.equal((await fetch(base + '/api')).status, 404);
  assert.equal((await fetch(base + '/settings.json')).status, 404);
  // No cache on the way mixes the files of two versions.
  const shell = await (await fetch(base)).text();
  const addresses = [...shell.matchAll(/(?:src|href)="(\/[^"]*)"/g)].map((m) => m[1]);
  assert.deepEqual(
    addresses,
    ['/style.css', '/app.js'].map((name) => `/${pkg.version}${name}`),
  );
  for (const address of [...addresses, '/app.js', `/${pkg.version}/ui.js`]) {
    const res = await fetch(base + address);
    assert.deepEqual([res.status, res.headers.get('cache-control')], [200, 'no-store']);
    await res.body?.cancel();
  }
  assert.equal((await fetch(base + '/0.0.0/app.js')).status, 404);
  assert.equal((await post('web.start')).status, 400);
  assert.equal((await post('attachments.download')).status, 400);
  assert.equal((await post('overview', { pad: 'a'.repeat(512 * 1024 + 1) })).status, 413);
  assert.equal(JSON.stringify(await call('overview')).includes(tmp), false);
  const args = { account: 'studio', chat: 'room-3', message: 'm53', download: false };
  assert.equal((await post('media.ticket', { ...args, path: 'settings.json' })).status, 400);
  const link = base + (await call('media.ticket', args)).path;
  const partial = await fetch(link, { headers: { range: 'bytes=2-5' } });
  assert.equal(partial.status, 206);
  assert.deepEqual(Buffer.from(await partial.arrayBuffer()), png.subarray(2, 6));
  assert.equal((await fetch(link, { headers: { range: 'bytes=1234-' } })).status, 416);
  const download = await fetch(base + (await call('media.ticket', { ...args, download: true })).path);
  assert.match(download.headers.get('content-disposition')!, /^attachment/);
  await download.body?.cancel();
  const profile = { name: 'visitor', accounts: ['studio'], permissions: ['read'], chats: {}, revision: '' };
  await call('profiles.save', profile);
  assert.equal((await post('profiles.save', profile)).status, 400);
  const [saved] = await call('profiles.list');
  await call('profiles.drop', saved);
  assert.deepEqual(await call('profiles.list'), []);
});
test('the page names a folder only when somebody has to bring it back', async (t) => {
  const { start, tmp, sessions, store } = await fixture(t);
  const { call } = await panel(await start());
  const { root } = store.account('studio');
  fs.renameSync(root, root + '-away');
  sessions.tick();
  const studio = async () => (await call('overview')).accounts.find((a: { id: string }) => a.id === 'studio');
  let shown = await studio();
  while (shown.status !== 'folder missing') {
    await wait(10);
    shown = await studio();
  }
  assert.equal(shown.folder, root);
  assert.match(shown.issue, /Mirror folder missing/);
  fs.renameSync(root + '-away', root);
  sessions.tick();
  await sessions.connect(store.account('studio'));
  assert.equal(JSON.stringify(await call('overview')).includes(tmp), false);
});
test('a choice for people whose address just changed reaches them', async (t) => {
  const { start, hooks, store } = await fixture(t);
  const { call } = await panel(await start());
  const phone = '12025550177@s.whatsapp.net',
    lid = '900000000177@lid';
  hooks.studio!.contacts([{ id: phone, name: 'Dora Lane', phone: '12025550177', kind: 'user' }]);
  observe(store, store.account('studio'), phone, lid);
  await call('chats.keep', { account: 'studio', chat: ['room-1', phone], keep: 'text' });
  const [dora] = (await call('chats.usage', { account: 'studio', chat: phone })).rows;
  assert.deepEqual([dora.id, dora.keep], [lid, 'text']);
});
test('the page asks for a stretch of a conversation, and for the rest only when something changed', async (t) => {
  const { start, hooks } = await fixture(t);
  const { call, post } = await panel(await start());
  const room = { account: 'studio', chat: 'room-3' };
  const page = async (at: object = {}) => {
    const { rows, ...more } = await call('messages.page', { ...room, ...at });
    return { ids: rows.map((r: { id: string }) => r.id), rows, ...more };
  };
  const names = (from: number, to: number) =>
    Array.from({ length: from - to + 1 }, (_, i) => 'm' + (from - i));
  const latest = await page();
  assert.deepEqual([latest.ids, latest.older, latest.newer], [names(54, 5), true, false]);
  const oldest = await page({ older: 'm5' });
  assert.deepEqual([oldest.ids, oldest.older, oldest.newer], [names(4, 0), false, true]);
  assert.deepEqual((await page({ newer: 'm52' })).ids, ['m54', 'm53']);
  const middle = await page({ around: 'm27' });
  assert.deepEqual([middle.ids, middle.older, middle.newer], [names(52, 2), true, true]);
  const { change } = await call('overview');
  assert.equal((await call('overview')).change, change);
  await hooks.studio!.receive({
    chat: { id: 'room-3', name: 'Maya Chen' },
    id: 'answer',
    at: Date.now(),
    text: 'Later',
    from: 'Maya',
    mine: false,
    replyTo: 'm53',
  });
  assert.notEqual((await call('overview')).change, change);
  // What is on the screen, and what arrived after it.
  const { at } = middle.rows.at(-1);
  const fresh = await page({ since: at });
  assert.deepEqual(fresh.ids, ['answer', ...names(54, 2)]);
  assert.equal(fresh.rows[0].quote.file.name, 'preview.png');
  assert.deepEqual((await page({ since: at, until: middle.rows[0].at })).ids, middle.ids);
  assert.equal((await post('messages.page', { ...room, around: 'nothing' })).status, 400);
  // What the page already shows does not come again.
  const { mark } = await page();
  assert.deepEqual(await call('messages.page', { ...room, known: mark }), { mark });
  hooks.studio!.edit('room-3', 'answer', 'Much later', Date.now());
  const edited = await page({ known: mark });
  assert.equal(edited.rows[0].text, 'Much later');
  assert.notEqual(edited.mark, mark);
  hooks.studio!.edit('room-3', 'answer', 'Later', Date.now());
  // The name of a chat that is chosen somewhere, also when it is gone.
  assert.deepEqual(await call('chats.names', { account: 'studio', chats: ['room-3', 'left'] }), [
    { id: 'room-3', label: 'Maya Chen', gone: false },
    { id: 'left', label: 'left', gone: true },
  ]);
  const nobody = await call('messages.page', { account: 'studio', chat: 'new-contact' });
  assert.deepEqual([nobody.rows, nobody.older, nobody.newer], [[], false, false]);
  // The list: last message, how many are new, and names in a search.
  const { rows } = await call('chats.browse', { account: 'studio' });
  assert.deepEqual(rows[0].preview, { text: 'Later', mine: false, from: 'Maya', deleted: false });
  const since = { 'room-3': latest.rows[3].at, 'room-1': Date.now() };
  assert.deepEqual(await call('chats.news', { account: 'studio', since }), { 'room-3': 3, 'room-1': 0 });
  const found = async (text: string) =>
    (await call('messages.search', { account: 'studio', text })).map((m: any) => [m.in.label, m.id]);
  assert.deepEqual(await found('PRÉVIEW.png'), [['Maya Chen', 'm53']]);
  hooks.studio!.edit('room-2', 'm0', 'Ação às três', Date.now());
  assert.deepEqual(await found('acao AS tres'), [['Sam Rivera', 'm0']]);
  assert.deepEqual(await found('needle sam'), []);
});
test('a new pairing replaces the earlier one and stale or reused challenges are rejected', async (t) => {
  const { start } = await fixture(t);
  const { call, post } = await panel(await start());
  await call('accounts.add', { account: 'phone', provider: 'whatsapp' });
  const wa = await call('pair.begin', { account: 'phone' });
  assert.equal((await call('pair.poll', wa)).state, 'qr');
  // The page may have been reloaded in the middle.
  const again = await call('pair.begin', { account: 'phone' });
  assert.equal((await post('pair.poll', wa)).status, 400);
  await call('pair.cancel', again);
  const code = await call('pair.begin', { account: 'phone', phone: '+12025550100' });
  assert.equal((await call('pair.poll', code)).state, 'code');
  await call('pair.cancel', code);
  await call('accounts.add', { account: 'new-tg', provider: 'telegram' });
  const job = await call('pair.begin', {
    account: 'new-tg',
    phone: '+12025550100',
    apiId: 123,
    apiHash: 'a'.repeat(32),
  });
  const step = await call('pair.poll', job);
  assert.equal(step.state, 'question');
  const answer = { ...job, nonce: step.nonce, value: 'first' };
  await call('pair.answer', answer);
  assert.equal((await post('pair.answer', answer)).status, 400);
  const second = await call('pair.poll', job);
  assert.notEqual(second.nonce, step.nonce);
  assert.match(second.note, /did not accept this code/);
  await call('pair.answer', { ...job, nonce: second.nonce, value: 'second' });
  assert.equal((await call('pair.poll', job)).state, 'connected');
});
test('an inbox connects with its own login and only offers what email supports', async (t) => {
  const { start, sessions } = await fixture(t);
  const { call, post } = await panel(await start());
  const mail = await new ImapServer().listen(t);
  mail.deliver({ subject: 'Invoice' });
  const connect = async (login: object) => {
    const job = await call('pair.begin', { account: 'mail', ...login });
    for (;;) {
      const step = await call('pair.poll', job);
      if (step.state !== 'waiting') return step;
      await wait(20);
    }
  };
  await call('accounts.add', { account: 'mail', provider: 'email', days: 0 });
  const failed = await connect({ ...mail.login, password: 'wrong' });
  assert.deepEqual(failed, { state: 'error', text: 'The server refused this user or password.' });
  assert.deepEqual(await connect(mail.login), { state: 'connected' });
  while (sessions.status(sessions.s.account('mail')).messages !== 1) await wait(20);
  assert.equal(
    (await post('messages.send', { account: 'mail', target: 'x', text: 'x', key: 'x' })).status,
    400,
  );
  const args = { account: 'mail', chat: 'ana@example.com' };
  const { confirmation, emails } = await call('messages.delete', args);
  assert.equal(emails, 1);
  assert.equal((await call('messages.delete', { ...args, confirmation })).deleted, 1);
  assert.equal(mail.trash.length, 1);
  assert.equal((await post('messages.delete', { ...args, account: 'studio' })).status, 400);
});
