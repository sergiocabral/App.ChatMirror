import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { once } from 'node:events';
import http from 'node:http';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { setProfile } from '../src/core/access.ts';
import { initStorage } from '../src/core/disk.ts';
import { WebServer } from '../src/web/server.ts';
import { wait } from '../src/core/model.ts';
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
    assert.equal((await post('accounts.list', {}, extra)).status, 403);
  }
  assert.equal((await fetch(base + '/api')).status, 404);
  assert.equal((await fetch(base + '/settings.json')).status, 404);
  assert.equal((await post('web.start')).status, 400);
  assert.equal((await post('attachments.download')).status, 400);
  assert.equal((await post('accounts.list', { pad: 'a'.repeat(512 * 1024 + 1) })).status, 413);
  assert.equal(JSON.stringify(await call('accounts.list')).includes(tmp), false);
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
  const studio = async () => (await call('accounts.list')).find((a: { id: string }) => a.id === 'studio');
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
  assert.equal(JSON.stringify(await call('accounts.list')).includes(tmp), false);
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
