import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setProfile } from '../src/core/access.ts';
import { home, real, sessionDir } from '../src/core/disk.ts';
import type { Account, Factory, Message, Provider } from '../src/core/model.ts';
import { Store } from '../src/core/store.ts';
import { destroy, remove } from '../src/interfaces/destroy.ts';
import { running } from '../src/interfaces/ipc.ts';
import { Mirror } from '../src/modules/mirror.ts';
import { telegram } from './telegram-server.ts';
import { until } from './until.ts';
import { people, whatsapp } from './whatsapp-server.ts';

const cmd = path.resolve('bin/chatmirror');
const root = process.getuid!() === 0;

// A person's home with their own files, and ChatMirror in its usual places.
function place(t: test.TestContext) {
  const tmp = real(fs.mkdtempSync(path.join(os.tmpdir(), 'cm-destroy-')));
  const person = path.join(tmp, 'ana'),
    program = path.join(tmp, 'ana/App.ChatMirror');
  fs.mkdirSync(program, { recursive: true });
  fs.writeFileSync(path.join(program, 'package.json'), '{}');
  fs.writeFileSync(path.join(person, 'thesis.txt'), 'mine');
  const { HOME, CHATMIRROR_HOME } = process.env;
  process.env.HOME = person;
  delete process.env.CHATMIRROR_HOME;
  t.after(() => {
    process.env.HOME = HOME;
    if (CHATMIRROR_HOME === undefined) delete process.env.CHATMIRROR_HOME;
    else process.env.CHATMIRROR_HOME = CHATMIRROR_HOME;
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  return { tmp, person, program };
}
// Accounts with a login, a message and a file, as a synchronization leaves them.
function fill(accounts: [id: string, provider: Provider, root?: string][]) {
  const store = new Store();
  const mirror = new Mirror(store);
  for (const [id, provider, own] of accounts) {
    store.add(id, provider, own, 0, 0);
    store.run('UPDATE accounts SET active=1,identity=? WHERE id=?', 'person-' + id, id);
    const a = store.account(id);
    mirror.verify(a, true);
    const message: Message = {
      ...{ id: 'm1', chat: { id: '100', name: 'Garden' }, at: Date.now(), from: 'Ana', mine: false },
      text: 'Private words',
    };
    mirror.ingest(a, message, false);
    while (mirror.flush(a));
    fs.mkdirSync(sessionDir(id), { recursive: true });
    fs.writeFileSync(path.join(sessionDir(id), 'login'), 'secret');
  }
  const roots = Object.fromEntries(store.accounts().map((a) => [a.id, a.root]));
  store.close();
  return roots;
}
// Providers that only write down what was asked of them.
function provider(
  start: (a: Account, hooks: Parameters<Factory>[2]) => void | Promise<void> = (_, h) => h.ready('x'),
) {
  const events: string[] = [];
  const create: Factory = async (a, dir, hooks) => {
    assert.equal(fs.readFileSync(path.join(dir, 'login'), 'utf8'), 'secret');
    const refuse = async () => {
      throw Error('not requested');
    };
    return {
      async start() {
        events.push('start ' + a.id);
        // What arrives meanwhile must not reach the folders.
        hooks.arrive('x', []);
        assert.equal(hooks.get('100', 'm1'), undefined);
        await start(a, hooks);
      },
      async close(logout) {
        events.push((logout ? 'logout ' : 'close ') + a.id);
      },
      ...{ history: refuse, download: refuse, send: refuse, resolve: refuse },
    };
  };
  return { events, create };
}
async function press(answer: string, options: Partial<Parameters<typeof destroy>[0]> & { program: string }) {
  const lines: string[] = [];
  const done = await destroy({
    ask: async (prompt) => (lines.push(prompt), answer),
    print: (text) => void lines.push(text),
    grace: 0,
    ...options,
  });
  return { done, text: lines.join('\n') };
}
// Every file with its content, to prove that nothing changed.
function contents(dir: string) {
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .map((e) => {
      const file = path.join(e.parentPath, e.name);
      return file + ' ' + (e.isFile() ? fs.readFileSync(file, 'base64') : e.isSymbolicLink() ? 'link' : '');
    })
    .sort();
}
const traces = (dir: string) =>
  execFileSync('grep', ['-rlE', 'Private words|secret', dir], { encoding: 'utf8' });

test('one confirmation signs out and leaves nothing of ChatMirror', async (t) => {
  const { person, program } = place(t);
  fill([
    ['personal-wa', 'whatsapp'],
    ['personal-tg', 'telegram'],
    ['personal-mail', 'email'],
  ]);
  setProfile('reader', { accounts: ['*'], chats: {}, permissions: ['read'] });
  assert.match(traces(person), /ChatMirror/);
  const { events, create } = provider();
  const { done, text } = await press('destroy', { program, create });
  assert.equal(done, true);
  // An inbox has no session to end.
  assert.deepEqual(events.sort(), [
    'logout personal-tg',
    'logout personal-wa',
    'start personal-tg',
    'start personal-wa',
  ]);
  assert.deepEqual(contents(person), [path.join(person, 'thesis.txt') + ' ' + btoa('mine')]);
  assert.match(text, /personal-wa +WhatsApp +1 message\n/);
  assert.match(text, new RegExp(`${path.join(person, 'ChatMirror')} +messages and files\n`));
  assert.match(text, new RegExp(`${path.join(person, '.chatmirror')} +logins and database\n`));
  assert.match(text, /Everything is erased\./);
  assert.match(text, /revoke it/);
  assert.match(text, /authorized_keys/);
  assert.doesNotMatch(text, /On your phone, open|cannot be read|except what follows/);
});

test('anything other than the word cancels, even with ChatMirror never used', async (t) => {
  const { person, program } = place(t);
  for (const used of [false, true]) {
    if (used) fill([['personal-wa', 'whatsapp']]);
    const before = contents(person);
    const { events, create } = provider();
    for (const answer of ['', 'y', 'yes', 'DESTROY!', 'personal-wa']) {
      const { done, text } = await press(answer, { program, create });
      assert.equal(done, true);
      assert.match(text, /Nothing was erased\.$/);
    }
    assert.deepEqual(events, []);
    // SQLite may leave its own empty files after a read.
    const after = contents(person).filter((line) => !/database\.sqlite-(shm|wal) /.test(line));
    assert.deepEqual(
      after,
      before.filter((line) => !/database\.sqlite-(shm|wal) /.test(line)),
    );
  }
});

test('no internet, a login ended on the phone and Ctrl+C do not hold it', async (t) => {
  for (const kind of ['silent', 'refused', 'ended', 'interrupted'] as const) {
    const { person, program } = place(t);
    fill([
      ['personal-wa', 'whatsapp'],
      ['personal-tg', 'telegram'],
    ]);
    const { events, create } = provider(async (_, hooks) => {
      if (kind === 'refused') throw Error('getaddrinfo ENOTFOUND');
      if (kind === 'ended') hooks.stopped(true);
      if (kind === 'interrupted') process.emit('SIGINT', 'SIGINT');
    });
    const began = Date.now();
    const { done, text } = await press('DESTROY', {
      ...{ program, create },
      limit: kind === 'silent' ? 200 : 60000,
    });
    assert.ok(Date.now() - began < 5000, kind);
    assert.equal(done, true);
    assert.ok(!events.some((e) => e.startsWith('logout')), kind);
    assert.deepEqual(fs.readdirSync(person), ['thesis.txt']);
    if (kind === 'ended') assert.doesNotMatch(text, /On your phone, open/);
    else {
      assert.match(text, /WhatsApp > Linked devices and remove this computer \(personal-wa\)/);
      assert.match(text, /Telegram > Settings > Devices and end this session \(personal-tg\)/);
    }
    assert.equal(process.listenerCount('SIGHUP'), 0);
  }
});

test('the real providers leave a simulated server, and give up on one that is gone', async (t) => {
  for (const gone of [false, true]) {
    const { program } = place(t);
    const wa = await whatsapp(t);
    // It arrives as soon as the login opens.
    wa.server.hold(await wa.stanza(people[0], 'late', { conversation: 'Private words' }));
    if (gone) wa.server.close();
    const first = await press('DESTROY', { program, create: wa.sessions.factory, limit: 4000 });
    assert.equal(wa.server.left, !gone);
    assert.equal(/Linked devices/.test(first.text), gone);
    const tg = await telegram(t);
    if (gone) tg.server.close();
    const second = await press('DESTROY', { program, create: tg.sessions.factory, limit: gone ? 500 : 4000 });
    assert.equal(tg.server.calls.includes('auth.logOut'), !gone);
    assert.equal(/Settings > Devices/.test(second.text), gone);
    for (const { tmp } of [wa, tg]) assert.ok(!fs.existsSync(path.join(tmp, 'state')));
  }
});

test('a database that cannot be read does not protect the messages', async (t) => {
  const { person, program } = place(t);
  fill([['personal-wa', 'whatsapp']]);
  fs.writeFileSync(path.join(home(), 'database.sqlite'), 'broken');
  for (const extra of ['-wal', '-shm'])
    fs.rmSync(path.join(home(), 'database.sqlite' + extra), { force: true });
  const { events, create } = provider();
  const { text } = await press('DESTROY', { program, create });
  assert.match(text, /database cannot be read/);
  assert.match(text, /Linked devices and remove this computer \(your accounts\)/);
  assert.match(text, /If you chose another folder for an account, erase it yourself/);
  assert.deepEqual(events, []);
  assert.deepEqual(fs.readdirSync(person), ['thesis.txt']);
});

test('what ChatMirror did not make stays, wherever it is', async (t) => {
  const { tmp, person, program } = place(t);
  const disk = path.join(tmp, 'disk');
  fs.mkdirSync(path.join(disk, 'photos'), { recursive: true });
  fs.writeFileSync(path.join(disk, 'photos/a.jpg'), 'photo');
  const roots = fill([
    ['personal-wa', 'whatsapp'],
    ['work-tg', 'telegram', path.join(disk, 'work-tg')],
  ]);
  // A link leaves without what it points to, and so does a folder without the mark.
  fs.symlinkSync(path.join(disk, 'photos'), path.join(roots['personal-wa'], 'photos'));
  fs.symlinkSync(path.join(disk, 'photos/a.jpg'), path.join(home(), 'uploads', 'a.jpg'));
  fs.mkdirSync(path.join(person, 'ChatMirror/WhatsApp/holiday'));
  fs.writeFileSync(path.join(person, 'ChatMirror/WhatsApp/holiday/plan.txt'), 'mine');
  // The mark on a link is not enough.
  fs.symlinkSync(path.join(disk, 'elsewhere'), path.join(person, 'ChatMirror/Telegram'));
  fs.mkdirSync(path.join(disk, 'elsewhere/other'), { recursive: true });
  fs.writeFileSync(path.join(disk, 'elsewhere/other/.chatmirror.json'), '{}');
  const { text } = await press('DESTROY', { program, create: provider().create });
  assert.deepEqual(
    contents(disk).filter((line) => !line.endsWith(' ')),
    [
      path.join(disk, 'elsewhere/other/.chatmirror.json') + ' ' + btoa('{}'),
      path.join(disk, 'photos/a.jpg') + ' ' + btoa('photo'),
    ],
  );
  assert.deepEqual(fs.readdirSync(person).sort(), ['ChatMirror', 'thesis.txt']);
  assert.equal(fs.readFileSync(path.join(person, 'ChatMirror/WhatsApp/holiday/plan.txt'), 'utf8'), 'mine');
  assert.ok(!fs.existsSync(roots['personal-wa']));
  assert.match(text, new RegExp(`${roots['work-tg']} +messages and files`));
  assert.match(text, new RegExp(`does not recognize:\n  ${path.join(person, 'ChatMirror')}\n`));
  assert.doesNotMatch(text, /Everything is erased/);
});

test('another private folder spares a second installation and unknown files', async (t) => {
  const { person, program } = place(t);
  const { 'personal-wa': kept } = fill([['personal-wa', 'whatsapp']]);
  const first = contents(path.join(person, '.chatmirror'));
  process.env.CHATMIRROR_HOME = path.join(person, 'demo');
  const { 'demo-tg': demo } = fill([['demo-tg', 'telegram', path.join(person, 'demo-files')]]);
  fs.writeFileSync(path.join(person, 'demo/notes.txt'), 'mine');
  const { text } = await press('DESTROY', { program, create: provider().create });
  assert.doesNotMatch(text, /personal-wa|ana\/ChatMirror/);
  assert.deepEqual(contents(path.join(person, '.chatmirror')), first);
  assert.ok(fs.existsSync(path.join(kept, '.chatmirror.json')));
  assert.ok(!fs.existsSync(demo));
  assert.deepEqual(fs.readdirSync(path.join(person, 'demo')), ['notes.txt']);
  assert.match(text, new RegExp(`does not recognize:\n  ${path.join(person, 'demo')}\n`));
});

test('folders that the database forgot are listed and leave too, and so do links to them', async (t) => {
  const { tmp, person, program } = place(t);
  // The person moved both folders to a larger disk.
  for (const name of ['ChatMirror', '.chatmirror']) {
    fs.mkdirSync(path.join(tmp, 'disk', name), { recursive: true });
    fs.symlinkSync(path.join(tmp, 'disk', name), path.join(person, name));
  }
  fill([['old-wa', 'whatsapp']]);
  fs.rmSync(path.join(home(), 'database.sqlite'));
  const { text } = await press('DESTROY', { program, create: provider().create });
  assert.match(text, /old-wa +WhatsApp +not in this database/);
  assert.deepEqual(fs.readdirSync(person), ['thesis.txt']);
  assert.deepEqual(fs.readdirSync(path.join(tmp, 'disk')), []);
});

for (const mount of [false, true])
  test(`what is out of reach is named, ${mount ? 'behind an empty mount' : 'without its folder'}`, async (t) => {
    const { tmp, person, program } = place(t);
    const disk = path.join(tmp, 'disk');
    const { 'work-tg': work } = fill([
      ['personal-wa', 'whatsapp'],
      ['work-tg', 'telegram', path.join(disk, 'work-tg')],
    ]);
    const store = new Store();
    // Never connected, so it never had a folder.
    store.add('later-wa', 'whatsapp', undefined, 0, 0);
    store.close();
    fs.renameSync(disk, path.join(tmp, 'unplugged'));
    if (mount) fs.mkdirSync(work, { recursive: true });
    const { text } = await press('DESTROY', { program, create: provider().create });
    assert.match(text, new RegExp(`${work} +messages and files, not found now\n`));
    assert.match(
      text,
      new RegExp(`Erased, except what follows\\.\n\nThese folders were not found[^\\n]+\n  ${work}\n`),
    );
    assert.doesNotMatch(text, /Everything is erased|ChatMirror\/WhatsApp\/later-wa/);
    assert.match(traces(path.join(tmp, 'unplugged')), /work-tg/);
    assert.deepEqual(fs.readdirSync(person), ['thesis.txt']);
  });

test('a private folder behind a link keeps what is not of ChatMirror', async (t) => {
  const { tmp, person, program } = place(t);
  fs.mkdirSync(path.join(tmp, 'notes'));
  fs.writeFileSync(path.join(tmp, 'notes/diary.txt'), 'mine');
  fs.symlinkSync(path.join(tmp, 'notes'), path.join(person, '.chatmirror'));
  fill([['personal-wa', 'whatsapp']]);
  const { text } = await press('DESTROY', { program, create: provider().create });
  assert.deepEqual(fs.readdirSync(path.join(tmp, 'notes')), ['diary.txt']);
  assert.match(text, new RegExp(`does not recognize:\n  ${path.join(tmp, 'notes')}\n`));
  assert.ok(!fs.existsSync(path.join(person, 'ChatMirror')));
});

test('a file that cannot go does not save the others', { skip: root && 'root erases it' }, (t) => {
  const { tmp } = place(t);
  const target = path.join(tmp, 'target'),
    locked = path.join(target, 'b/locked');
  for (const dir of ['a', 'b/locked', 'c']) fs.mkdirSync(path.join(target, dir), { recursive: true });
  for (const file of ['a/1', 'b/locked/2', 'b/3', 'c/4']) fs.writeFileSync(path.join(target, file), 'x');
  fs.mkdirSync(path.join(tmp, 'outside'));
  fs.writeFileSync(path.join(tmp, 'outside/5'), 'x');
  fs.symlinkSync(path.join(tmp, 'outside'), path.join(locked, 'link'));
  fs.chmodSync(locked, 0o500);
  const left = remove(target).sort();
  fs.chmodSync(locked, 0o700);
  assert.deepEqual(left, [path.join(locked, '2'), path.join(locked, 'link')]);
  assert.deepEqual(fs.readdirSync(target), ['b']);
  assert.deepEqual(fs.readdirSync(path.join(target, 'b')), ['locked']);
  // Nothing behind the link was touched.
  assert.ok(fs.existsSync(path.join(tmp, 'outside/5')));
});

test('the program leaves with a warning about what exists only there', async (t) => {
  const { person, program } = place(t);
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', program, '-c', 'user.name=a', '-c', 'user.email=a@example.com', ...args], {
      stdio: 'ignore',
    });
  git('init');
  git('add', '.');
  git('-c', 'commit.gpgsign=false', 'commit', '-m', 'first');
  fs.writeFileSync(path.join(program, 'notes.txt'), 'mine');
  const { text } = await press('', { program });
  assert.match(text, /everything in its folder, with changes that only exist here: 1 file and 1 commit\n/);
  // Also when nothing points to the commit any more, and when git cannot tell.
  git('checkout', '--detach');
  git('-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'second');
  assert.match((await press('', { program })).text, /only exist here: 1 file and 2 commits\n/);
  fs.renameSync(path.join(program, '.git/HEAD'), path.join(program, '.git/OLD'));
  assert.match((await press('', { program })).text, /which may have changes that only exist here\n/);
  if (!root) {
    // Such as an installation made by an administrator.
    fs.chmodSync(program, 0o500);
    const { text } = await press('DESTROY', { program });
    fs.chmodSync(program, 0o700);
    assert.match(text, /this program, which stays because another user owns it/);
    assert.match(text, new RegExp(`Erased, except what follows[^]+another user owns it:\n  ${program}\n`));
    assert.ok(fs.existsSync(path.join(program, 'notes.txt')));
  }
  await assert.rejects(press('DESTROY', { program: person }), /has much more/);
  assert.ok(fs.existsSync(path.join(person, 'thesis.txt')));
});

test('an open ChatMirror closes first, and a service that brings it back stops everything', async (t) => {
  const { person, program } = place(t);
  fill([['personal-mail', 'email']]);
  const children: ChildProcess[] = [];
  const open = async (...args: string[]) => {
    const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'inherit'] });
    children.push(child);
    await until(running);
    return child;
  };
  t.after(() => children.forEach((child) => child.kill('SIGKILL')));
  let service = true;
  const keep = async () => {
    const child = await open('--headless');
    child.once('exit', () => service && void keep());
  };
  await keep();
  const before = fs.readdirSync(home()).filter((name) => !name.includes('sqlite-'));
  await assert.rejects(press('DESTROY', { program, grace: 10000 }), /A service starts ChatMirror again/);
  assert.deepEqual(
    fs.readdirSync(home()).filter((name) => !name.includes('sqlite-')),
    before,
  );
  assert.ok(fs.existsSync(program));
  service = false;
  children.at(-1)!.kill();
  await once(children.at(-1)!, 'exit');
  // Opening the menu may pause a service, which comes back when the menu closes.
  const guest = await open();
  const back = once(guest, 'exit').then(() => open('--headless'));
  await assert.rejects(press('DESTROY', { program, grace: 20000 }), /A service starts ChatMirror again/);
  (await back).kill();
  await once(await back, 'exit');
  const menu = await open();
  let shown = '';
  menu.stdout!.on('data', (b) => (shown += b));
  const ended = once(menu, 'exit');
  const { text } = await press('DESTROY', { program });
  assert.deepEqual(await ended, [0, null]);
  assert.match(shown, /Closed by another command\./);
  assert.match(text, /Closing ChatMirror\./);
  assert.deepEqual(fs.readdirSync(person), ['thesis.txt']);
});

test('a frozen ChatMirror does not hold it for ever, and nothing is erased behind its back', async (t) => {
  const { person, program } = place(t);
  fill([['personal-mail', 'email']]);
  const child = spawn(cmd, ['--headless'], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill('SIGKILL'));
  await until(running);
  // As Ctrl+Z does.
  child.kill('SIGSTOP');
  await assert.rejects(press('DESTROY', { program, patience: 300 }), /does not close\. Close its window/);
  assert.deepEqual(fs.readdirSync(person).sort(), [
    '.chatmirror',
    'App.ChatMirror',
    'ChatMirror',
    'thesis.txt',
  ]);
  child.kill('SIGCONT');
  await once(child, 'exit');
  const { text } = await press('DESTROY', { program });
  assert.doesNotMatch(text, /Closing ChatMirror/);
  assert.deepEqual(fs.readdirSync(person), ['thesis.txt']);
});

test('npm run destroy works in a real copy, and nothing remote reaches it', async (t) => {
  const { tmp, person, program } = place(t);
  for (const name of ['src', 'bin', 'package.json'])
    fs.cpSync(name, path.join(program, name), { recursive: true });
  // Like any other link, this one leaves alone.
  fs.symlinkSync(path.resolve('node_modules'), path.join(program, 'node_modules'));
  fill([['personal-mail', 'email']]);
  setProfile('full', {
    accounts: ['*'],
    chats: {},
    permissions: ['read', 'download', 'send', 'sync', 'manage', 'cleanup'],
  });
  const child = spawn(cmd, ['--headless'], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill('SIGKILL'));
  await until(running);
  const remote = (raw: string, input = '') =>
    spawnSync(cmd, ['gateway', 'full'], {
      ...{ input, encoding: 'utf8' },
      env: { ...process.env, SSH_ORIGINAL_COMMAND: raw },
    });
  assert.match(remote('chatmirror destroy').stderr, /Unknown command/);
  assert.match(remote('chatmirror rpc', '{"op":"app.quit","args":{}}').stderr, /Only the local owner/);
  assert.match(spawnSync(cmd, ['destroy'], { encoding: 'utf8' }).stderr, /Unknown command/);
  assert.equal(child.exitCode, null);
  child.kill();
  await once(child, 'exit');
  const result = spawnSync('npm', ['run', 'destroy'], {
    ...{ cwd: program, input: 'DESTROY\n', encoding: 'utf8' },
    env: { ...process.env, npm_config_cache: path.join(tmp, 'npm'), npm_config_update_notifier: 'false' },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Everything is erased\.[^]+This folder no longer exists\. Type: cd/);
  assert.deepEqual(fs.readdirSync(person), ['thesis.txt']);
  assert.ok(fs.existsSync('node_modules/typescript'));
});
