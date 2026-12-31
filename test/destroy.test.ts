import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setProfile } from '../src/core/access.ts';
import { home, real, sessionDir } from '../src/core/disk.ts';
import type { Account, Factory, Message, Provider } from '../src/core/model.ts';
import { Store } from '../src/core/store.ts';
import { destroy } from '../src/interfaces/destroy.ts';
import { listen, running } from '../src/interfaces/ipc.ts';
import { survey } from '../src/modules/erase.ts';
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
const logins = { whatsapp: 'auth.sqlite', telegram: 'app.json', email: 'login.json' };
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
    const files = path.join(a.root, garden(a.root), 'attachments');
    fs.mkdirSync(files);
    fs.writeFileSync(path.join(files, 'a'.repeat(24) + '-photo.jpg'), 'Private words');
    fs.mkdirSync(sessionDir(id), { recursive: true });
    fs.writeFileSync(path.join(sessionDir(id), logins[provider]), 'secret');
  }
  const roots = Object.fromEntries(store.accounts().map((a) => [a.id, a.root]));
  store.close();
  return roots;
}
// The folder of the only conversation.
const garden = (root: string) => fs.readdirSync(root).find((name) => name.startsWith('Garden'))!;
// Providers that only write down what was asked of them.
function provider(
  start: (a: Account, hooks: Parameters<Factory>[2]) => void | Promise<void> = (_, h) => h.ready('x'),
) {
  const events: string[] = [];
  const create: Factory = async (a, dir, hooks) => {
    assert.equal(fs.readFileSync(path.join(dir, logins[a.provider]), 'utf8'), 'secret');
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
const isLink = (file: string) => !!fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink();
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
  const { 'personal-wa': root } = fill([
    ['personal-wa', 'whatsapp'],
    ['personal-tg', 'telegram'],
    ['personal-mail', 'email'],
  ]);
  setProfile('reader', { accounts: ['*'], chats: {}, permissions: ['read'] });
  // What an interruption and a file manager leave.
  for (const dir of [root, path.join(root, garden(root)), home(), sessionDir('personal-tg')])
    for (const name of [
      '.cm-' + randomUUID(),
      '.part-' + randomUUID(),
      '.DS_Store',
      'Thumbs.db',
      'desktop.ini',
    ])
      fs.writeFileSync(path.join(dir, name), 'Private words');
  for (const name of ['._.chatmirror.json', '._' + garden(root), garden(root) + '/._contact.json'])
    fs.writeFileSync(path.join(root, name), 'Private words');
  const staging = path.join(root, '.cm-stage-' + randomUUID(), 'any');
  fs.mkdirSync(staging, { recursive: true });
  fs.writeFileSync(path.join(staging, 'thing'), 'Private words');
  for (const name of [`${'0'.repeat(36)}.part`, 'image3EB00123456789ABCDEF01-original'])
    fs.writeFileSync(path.join(home(), 'uploads', name), 'Private words');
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
  assert.doesNotMatch(text, /On your phone, open|damaged|except what follows/);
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
      assert.equal(/ChatMirror was never used here, or its private folder is gone/.test(text), !used);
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

test('a request to leave that did not arrive is not taken for one that did', async (t) => {
  const { program } = place(t);
  const wa = await whatsapp(t);
  const create: Factory = (a, dir, hooks) => {
    // From here on, the server receives nothing.
    const ready = (identity: string) => {
      wa.server.link!.ws._socket.pause();
      hooks.ready(identity);
    };
    const get = (all: typeof hooks, name: keyof typeof hooks) => (name === 'ready' ? ready : all[name]);
    return wa.sessions.factory(a, dir, new Proxy(hooks, { get } as ProxyHandler<typeof hooks>));
  };
  const { text } = await press('DESTROY', { program, create, limit: 4000 });
  assert.equal(wa.server.left, false);
  assert.match(text, /could not sign out[^]+Linked devices/);
});

test('without its database, the logins still tell the accounts', async (t) => {
  for (const broken of [true, false]) {
    const { person, program } = place(t);
    fill([
      ['personal-wa', 'whatsapp'],
      ['personal-tg', 'telegram'],
      ['personal-mail', 'email'],
    ]);
    for (const extra of ['', '-wal', '-shm'])
      fs.rmSync(path.join(home(), 'database.sqlite' + extra), { force: true });
    if (broken) fs.writeFileSync(path.join(home(), 'database.sqlite'), 'broken');
    const { events, create } = provider();
    const { done, text } = await press('DESTROY', { program, create });
    assert.equal(done, false);
    assert.match(text, /personal-wa +WhatsApp +messages not counted\n/);
    assert.match(text, /database is missing or damaged/);
    assert.match(
      text,
      /Erased, except what follows[^]+If you chose another folder for an account, erase that/,
    );
    assert.match(text, /revoke it/);
    assert.deepEqual(events.filter((e) => e.startsWith('logout')).sort(), [
      'logout personal-tg',
      'logout personal-wa',
    ]);
    assert.deepEqual(fs.readdirSync(person), ['thesis.txt']);
  }
});

test('a database that lost something does not pass for complete', async (t) => {
  // Without any database, and with one that does not have the last account.
  for (const older of [false, true]) {
    const { person, program } = place(t);
    if (older) fill([['old-wa', 'whatsapp']]);
    const copy = older && fs.readFileSync(path.join(home(), 'database.sqlite'));
    const { 'personal-wa': root } = fill([['personal-wa', 'whatsapp', path.join(person, 'chats')]]);
    for (const extra of ['-wal', '-shm', ''])
      fs.rmSync(path.join(home(), 'database.sqlite' + extra), { force: true });
    if (copy) fs.writeFileSync(path.join(home(), 'database.sqlite'), copy);
    else fs.rmSync(sessionDir('personal-wa'), { recursive: true });
    const { done, text } = await press('DESTROY', { program, create: provider().create });
    assert.equal(done, false);
    assert.doesNotMatch(text, /No accounts/);
    assert.match(text, /If you chose another folder for an account, erase that folder too/);
    assert.ok(fs.existsSync(root));
  }
});

test('without its database, a login also tells its folder in a place that the person chose', async (t) => {
  const { person, program } = place(t);
  process.env.CHATMIRROR_HOME = path.join(person, 'private');
  fs.mkdirSync(home(), { mode: 0o700 });
  const settings = { reserveBytes: 0, mirror: path.join(person, 'chats') };
  fs.writeFileSync(path.join(home(), 'settings.json'), JSON.stringify(settings));
  fill([['personal-wa', 'whatsapp']]);
  for (const name of fs.readdirSync(home()).filter((name) => name.startsWith('database')))
    fs.rmSync(path.join(home(), name));
  await press('DESTROY', { program, create: provider().create });
  // Only the place itself, which may not be of ChatMirror.
  assert.deepEqual(fs.readdirSync(person).sort(), ['chats', 'thesis.txt']);
  assert.deepEqual(fs.readdirSync(path.join(person, 'chats')), []);
});

test('a full disk or a folder that only allows reading still shows the accounts', async (t) => {
  place(t);
  fill([['personal-wa', 'whatsapp']]);
  // SQLite cannot write its own files beside the database there.
  for (const extra of ['-wal', '-shm'])
    fs.rmSync(path.join(home(), 'database.sqlite' + extra), { force: true });
  fs.chmodSync(home(), 0o500);
  const { accounts, complete } = survey();
  fs.chmodSync(home(), 0o700);
  assert.equal(complete, true);
  assert.deepEqual(accounts, [{ id: 'personal-wa', provider: 'whatsapp', messages: 1, login: true }]);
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
  // Files of the person everywhere, some with names that are almost like those of ChatMirror.
  const chat = garden(roots['personal-wa']);
  const others = [
    path.join(roots['personal-wa'], 'notes.txt'),
    path.join(roots['personal-wa'], 'trip-2026-01-02/2026-01-02.md'),
    path.join(roots['personal-wa'], 'backup-2026010203/2026-01.md'),
    path.join(roots['personal-wa'], chat, 'summary.md'),
    path.join(roots['personal-wa'], chat, 'attachments/scan.pdf'),
    path.join(roots['work-tg'], 'plan.odt'),
    path.join(person, 'ChatMirror/holiday.txt'),
    path.join(person, 'ChatMirror/WhatsApp/holiday/plan.txt'),
    path.join(home(), 'backup.zip'),
    path.join(home(), 'sessions/personal-wa/diary.txt'),
    path.join(home(), 'uploads/song.mp3'),
  ];
  for (const file of others) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'mine');
  }
  // Neither does a link go, nor what is behind it.
  const links = [path.join(roots['personal-wa'], 'photos'), path.join(person, 'ChatMirror/Telegram')];
  fs.mkdirSync(path.join(disk, 'elsewhere/other'), { recursive: true });
  fs.writeFileSync(path.join(disk, 'elsewhere/other/plan.txt'), 'mine');
  fs.symlinkSync(path.join(disk, 'photos'), links[0]);
  fs.symlinkSync(path.join(disk, 'elsewhere'), links[1]);
  const { done, text } = await press('DESTROY', { program, create: provider().create });
  // Nothing of ChatMirror is there.
  assert.equal(done, true);
  assert.throws(() => traces(tmp));
  const files = contents(tmp).filter((line) => !line.endsWith(' '));
  assert.deepEqual(
    files,
    [
      ...[...others, path.join(person, 'thesis.txt')].map((file) => file + ' ' + btoa('mine')),
      ...links.map((file) => file + ' link'),
      ...[disk + '/elsewhere', links[1]].map((dir) => dir + '/other/plan.txt ' + btoa('mine')),
      ...[disk + '/photos', links[0]].map((dir) => dir + '/a.jpg ' + btoa('photo')),
    ].sort(),
  );
  assert.match(text, new RegExp(`${roots['work-tg']} +messages and files`));
  assert.match(text, /Everything is erased\.\n\nThese stay, because ChatMirror does not recognize them:\n/);
  assert.match(text, /\n  and 8 others\n/);
});

test('each file that stays is named once, and an account in a folder of the person takes only its own', async (t) => {
  const { person, program } = place(t);
  const documents = path.join(person, 'Documents');
  fill([['personal-wa', 'whatsapp', documents]]);
  fs.mkdirSync(path.join(documents, 'taxes'));
  fs.writeFileSync(path.join(documents, 'taxes/2025.pdf'), 'mine');
  const { text } = await press('DESTROY', { program, create: provider().create });
  assert.deepEqual(fs.readdirSync(person).sort(), ['Documents', 'thesis.txt']);
  assert.deepEqual(fs.readdirSync(documents, { recursive: true }).sort(), ['taxes', 'taxes/2025.pdf']);
  assert.match(text, new RegExp(`does not recognize them:\n  ${documents}/taxes\n$`));
});

test('another private folder spares a second installation and unknown files', async (t) => {
  const { person, program } = place(t);
  const { 'personal-wa': kept } = fill([['personal-wa', 'whatsapp']]);
  const first = contents(path.join(person, '.chatmirror'));
  process.env.CHATMIRROR_HOME = path.join(person, 'demo');
  const { 'demo-tg': demo } = fill([['demo-tg', 'telegram', path.join(person, 'demo-files')]]);
  fs.writeFileSync(path.join(person, 'demo/notes.txt'), 'mine');
  const { text } = await press('DESTROY', { program, create: provider().create });
  assert.doesNotMatch(text, /personal-wa +WhatsApp/);
  for (const dir of [kept, path.join(person, '.chatmirror')]) {
    assert.match(text, new RegExp(`${dir} +maybe of another ChatMirror, so it stays\n`));
    assert.match(text, new RegExp(`another ChatMirror, so they stay:\n(  .+\n)*  ${dir}\n`));
  }
  assert.deepEqual(contents(path.join(person, '.chatmirror')), first);
  assert.ok(fs.existsSync(path.join(kept, '.chatmirror.json')));
  assert.ok(!fs.existsSync(demo));
  assert.deepEqual(fs.readdirSync(path.join(person, 'demo')), ['notes.txt']);
  assert.match(text, new RegExp(`does not recognize them:\n  ${path.join(person, 'demo/notes.txt')}\n`));
});

test('folders of messages in a place that serves others too stay and are named', async (t) => {
  const { tmp, person, program } = place(t);
  const share = path.join(tmp, 'share');
  // Another computer keeps its messages in the same place.
  process.env.CHATMIRROR_HOME = path.join(tmp, 'other');
  const other = fill([['bruno-wa', 'whatsapp', path.join(share, 'WhatsApp/bruno-wa')]])['bruno-wa'];
  delete process.env.CHATMIRROR_HOME;
  fs.mkdirSync(home());
  fs.writeFileSync(path.join(home(), 'settings.json'), JSON.stringify({ reserveBytes: 0, mirror: share }));
  fs.chmodSync(home(), 0o700);
  const { 'personal-wa': own } = fill([['personal-wa', 'whatsapp']]);
  // The person exchanged two folders, so this one has the signature of another account.
  const { 'work-wa': swapped } = fill([['work-wa', 'whatsapp']]);
  fs.writeFileSync(path.join(swapped, '.chatmirror.json'), '{"version":1,"account":"of-another","cuts":{}}');
  // One more is behind a link that the person made.
  const linked = path.join(tmp, 'linked/linked-tg');
  fs.mkdirSync(linked, { recursive: true });
  fs.writeFileSync(path.join(linked, '.chatmirror.json'), '{}');
  fs.symlinkSync(path.dirname(linked), path.join(share, 'Telegram'));
  const before = [...contents(other), ...contents(swapped)];
  const { done, text } = await press('DESTROY', { program, create: provider().create });
  assert.equal(done, false);
  assert.ok(!fs.existsSync(own));
  assert.deepEqual([...contents(other), ...contents(swapped)], before);
  assert.match(text, new RegExp(`${other} +maybe of another ChatMirror, so it stays\n`));
  assert.match(
    text,
    new RegExp(`another ChatMirror, so they stay:\n  ${swapped}\n  ${other}\n  ${linked}\n`),
  );
  assert.ok(fs.existsSync(path.join(linked, '.chatmirror.json')));
  assert.deepEqual(fs.readdirSync(person), ['thesis.txt']);
});

test('two installations with the same alias do not take the messages of each other', async (t) => {
  const { person, program } = place(t);
  const chosen = fill([['personal-wa', 'whatsapp', path.join(person, 'chats')]])['personal-wa'];
  process.env.CHATMIRROR_HOME = path.join(person, 'demo');
  const usual = fill([['personal-wa', 'whatsapp']])['personal-wa'];
  delete process.env.CHATMIRROR_HOME;
  // The main one finds the messages of the other in the usual place, and says so.
  const main = await press('', { program });
  assert.match(
    main.text,
    /personal-wa +WhatsApp +1 message\n +personal-wa +WhatsApp +messages without a login\n/,
  );
  assert.match(main.text, /If another ChatMirror uses them, cancel and set its CHATMIRROR_HOME/);
  // The other way round, a login is not enough when the database is lost, even if the main one lost its own.
  const kept = contents(usual);
  for (const name of fs.readdirSync(home()).filter((name) => name.startsWith('database')))
    fs.rmSync(path.join(home(), name));
  process.env.CHATMIRROR_HOME = path.join(person, 'other');
  fill([['personal-wa', 'whatsapp', path.join(person, 'more')]]);
  for (const name of fs.readdirSync(home()).filter((name) => name.startsWith('database')))
    fs.rmSync(path.join(home(), name));
  const { done, text } = await press('DESTROY', { program, create: provider().create });
  assert.equal(done, false);
  assert.deepEqual(contents(usual), kept);
  assert.ok(fs.existsSync(chosen));
  assert.match(text, new RegExp(`${usual} +maybe of another ChatMirror, so it stays\n`));
  assert.ok(!fs.existsSync(home()));
});

test('names that a person may use too are not taken for those of ChatMirror', async (t) => {
  const { person, program } = place(t);
  const documents = path.join(person, 'Documents');
  const { 'personal-wa': root } = fill([['personal-wa', 'whatsapp', documents]]);
  const mine = [
    // A copy of a diary beside the conversations.
    'journal-1767225600/2026-01-01.md',
    '._private/passport.jpg',
    '.part-time-job/contract.odt',
    '.cm-drawings/house.dwg',
    'letter.odt',
    // What a Mac knows about that letter, and the looks of a folder that stays.
    '._letter.odt',
    'desktop.ini',
    '.directory',
  ].map((name) => path.join(root, name));
  // Not a folder of messages.
  mine.push(path.join(person, 'ChatMirror'), path.join(person, 'thesis.txt'));
  for (const file of mine) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'mine');
  }
  for (const name of ['Thumbs.db', '.DS_Store', '._' + garden(root)])
    fs.writeFileSync(path.join(root, name), 'Private words');
  const { done, text } = await press('DESTROY', { program, create: provider().create });
  assert.equal(done, true);
  const files = contents(person).filter((line) => !line.endsWith(' '));
  assert.deepEqual(files, mine.map((file) => file + ' ' + btoa('mine')).sort());
  assert.doesNotMatch(text, /ana\/ChatMirror |desktop\.ini/);
});

test('an account that kept only its files does not count as empty', async (t) => {
  const { person, program } = place(t);
  const { 'personal-wa': root } = fill([['personal-wa', 'whatsapp']]);
  const store = new Store();
  new Mirror(store).detach(store.account('personal-wa'));
  store.close();
  fs.rmSync(sessionDir('personal-wa'), { recursive: true });
  assert.match(traces(root), /Garden/);
  const { done, text } = await press('DESTROY', { program, create: provider().create });
  assert.equal(done, true);
  assert.match(text, /personal-wa +WhatsApp +messages not counted\n/);
  assert.doesNotMatch(text, /without a login|On your phone/);
  assert.deepEqual(fs.readdirSync(person), ['thesis.txt']);
});

test('older messages in the usual place leave too, also without their marks', async (t) => {
  const { person, program } = place(t);
  const { 'old-wa': old } = fill([
    ['old-wa', 'whatsapp'],
    ['work-wa', 'whatsapp', path.join(person, 'ChatMirror/work')],
  ]);
  // A copy without hidden files.
  fs.rmSync(path.join(old, '.chatmirror.json'));
  // Then the person started again with another place.
  fs.rmSync(home(), { recursive: true });
  fs.mkdirSync(home(), { mode: 0o700 });
  const settings = { reserveBytes: 0, mirror: path.join(person, 'chats') };
  fs.writeFileSync(path.join(home(), 'settings.json'), JSON.stringify(settings));
  fill([['personal-wa', 'whatsapp']]);
  const { text } = await press('DESTROY', { program, create: provider().create });
  assert.match(text, /old-wa +WhatsApp +messages without a login\n/);
  // This one was chosen for an account that nobody knows any more.
  assert.match(text, new RegExp(`another ChatMirror, so they stay:\n  ${person}/ChatMirror/work\n`));
  fs.rmSync(path.join(person, 'ChatMirror/work'), { recursive: true });
  fs.rmdirSync(path.join(person, 'ChatMirror'));
  assert.deepEqual(fs.readdirSync(person).sort(), ['chats', 'thesis.txt']);
  assert.deepEqual(fs.readdirSync(path.join(person, 'chats')), []);
});

test('a folder that ChatMirror never used is refused', async (t) => {
  const { person, program } = place(t);
  process.env.CHATMIRROR_HOME = path.join(person, 'site');
  for (const name of ['sessions', 'uploads']) fs.mkdirSync(path.join(home(), name), { recursive: true });
  fs.writeFileSync(path.join(home(), 'uploads/logo.png'), 'mine');
  fs.writeFileSync(path.join(home(), 'settings.json'), '{"theme":"dark"}');
  const before = contents(person);
  await assert.rejects(press('DESTROY', { program }), /never used [^ ]+site\. Correct CHATMIRROR_HOME/);
  assert.deepEqual(contents(person), before);
});

test('folders that the database forgot are listed and leave too, and so do links to them', async (t) => {
  const { tmp, person, program } = place(t);
  // The person moved both folders to a larger disk.
  for (const name of ['ChatMirror', '.chatmirror']) {
    fs.mkdirSync(path.join(tmp, 'disk', name), { recursive: true });
    fs.symlinkSync(path.join(tmp, 'disk', name), path.join(person, name));
  }
  fill([['old-wa', 'whatsapp']]);
  for (const name of fs.readdirSync(home()).filter((name) => name !== 'settings.json'))
    fs.rmSync(path.join(home(), name), { recursive: true });
  const { done, text } = await press('DESTROY', { program, create: provider().create });
  assert.match(text, /old-wa +WhatsApp +messages without a login\n/);
  assert.match(text, /If another ChatMirror uses them, cancel and set its CHATMIRROR_HOME/);
  // Its login may still work somewhere.
  assert.equal(done, false);
  assert.match(text, /erase its private folder too:\n  old-wa\n/);
  assert.match(text, /Linked devices and remove this computer \(old-wa\)/);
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
    const { done, text } = await press('DESTROY', { program, create: provider().create });
    assert.equal(done, false);
    assert.match(text, new RegExp(`${work} +not found now\n`));
    assert.match(
      text,
      new RegExp(`Erased, except what follows\\.\n\nThese folders were not found[^\\n]+\n  ${work}\n`),
    );
    assert.doesNotMatch(text, /Everything is erased|ChatMirror\/WhatsApp\/later-wa/);
    assert.match(traces(path.join(tmp, 'unplugged')), /work-tg/);
    assert.deepEqual(fs.readdirSync(person), ['thesis.txt']);
  });

test('with a disk away, no place where something may be is taken for erased', async (t) => {
  const cases: Record<string, (p: ReturnType<typeof place>, disk: string) => string[]> = {
    // The person moved a folder to the disk and left a link.
    'an account': ({ person }, disk) => {
      const root = path.join(person, 'ChatMirror/WhatsApp/personal-wa');
      fs.renameSync(root, path.join(disk, 'wa'));
      fs.symlinkSync(path.join(disk, 'wa'), root);
      return [`${root} -> ${disk}/wa`];
    },
    'the accounts of a provider': ({ person }, disk) => {
      const house = path.join(person, 'ChatMirror/WhatsApp');
      fs.renameSync(house, path.join(disk, 'all'));
      fs.symlinkSync(path.join(disk, 'all'), house);
      return [`${house}/personal-wa -> ${disk}/all/personal-wa`];
    },
    'both folders': ({ person }, disk) =>
      ['.chatmirror', 'ChatMirror'].map((name) => {
        fs.renameSync(path.join(person, name), path.join(disk, name));
        fs.symlinkSync(path.join(disk, name), path.join(person, name));
        return `${path.join(person, name)} -> ${path.join(disk, name)}`;
      }),
    'the place of the private folder': ({ person }, disk) => {
      fs.renameSync(path.join(person, '.chatmirror'), path.join(disk, 'private'));
      fs.mkdirSync(path.join(person, '.chatmirror'), { mode: 0o700 });
      return [path.join(person, '.chatmirror')];
    },
    'a private folder that the person chose': ({ person }, disk) => {
      fs.renameSync(path.join(person, '.chatmirror'), path.join(disk, 'private'));
      return [(process.env.CHATMIRROR_HOME = path.join(disk, 'private'))];
    },
    'the database': (_, disk) => {
      fs.renameSync(path.join(home(), 'database.sqlite'), path.join(disk, 'database.sqlite'));
      fs.symlinkSync(path.join(disk, 'database.sqlite'), path.join(home(), 'database.sqlite'));
      return [path.join(disk, 'database.sqlite')];
    },
  };
  for (const [name, move] of Object.entries(cases))
    for (const closed of root ? [false] : [false, true]) {
      const p = place(t);
      fill([['personal-wa', 'whatsapp']]);
      fs.rmSync(path.join(home(), 'sessions/personal-wa'), { recursive: true });
      const disk = path.join(p.tmp, 'disk');
      fs.mkdirSync(disk);
      const expected = move(p, disk);
      // Or it is there, but this user may not look.
      if (closed) fs.chmodSync(disk, 0);
      else fs.renameSync(disk, path.join(p.tmp, 'unplugged'));
      const { done, text } = await press('DESTROY', { program: p.program });
      if (closed) fs.chmodSync(disk, 0o700);
      assert.equal(done, false, name);
      assert.doesNotMatch(text, /Everything is erased|No accounts/, name);
      for (const line of expected) assert.ok(text.split('Erasing.')[1].includes(`\n  ${line}\n`), name);
      // The login may still work.
      if (/private|both/.test(name)) assert.match(text, /Devices and end this session \(if you used it\)/);
      // A link stays, because it tells where to look.
      for (const [link] of expected.filter((line) => line.includes(' -> ')).map((line) => line.split(' ')))
        assert.ok(isLink(link) || isLink(path.dirname(link)), name);
      delete process.env.CHATMIRROR_HOME;
    }
});

test('an empty place of a disk may have other files, and every folder that is away has its line', async (t) => {
  const { tmp, program } = place(t);
  const ids = [...'abcdefgh'].map((letter) => 'mail-' + letter);
  const disk = path.join(tmp, 'disk');
  const roots = fill(ids.map((id) => [id, 'email', path.join(disk, id)]));
  fs.renameSync(disk, path.join(tmp, 'unplugged'));
  fs.mkdirSync(roots['mail-a'], { recursive: true });
  fs.writeFileSync(path.join(roots['mail-a'], 'NOT_MOUNTED'), '');
  const { unlinkSync } = fs,
    order: string[] = [];
  t.mock.method(fs, 'unlinkSync', (file: string) => {
    unlinkSync(file);
    order.push(path.basename(file));
  });
  const { done, text } = await press('DESTROY', { program, create: provider().create });
  assert.equal(done, false);
  for (const root of Object.values(roots)) assert.equal(text.split(`\n  ${root}\n`).length, 2, root);
  assert.ok(fs.existsSync(path.join(roots['mail-a'], 'NOT_MOUNTED')));
  // Only the database knows these folders, so it waits for the program in case of an interruption.
  assert.ok(order.indexOf('package.json') < order.indexOf('database.sqlite'));
});

test('a private folder behind a link keeps what is not of ChatMirror', async (t) => {
  const { tmp, person, program } = place(t);
  fs.mkdirSync(path.join(tmp, 'notes'));
  fs.writeFileSync(path.join(tmp, 'notes/diary.txt'), 'mine');
  fs.symlinkSync(path.join(tmp, 'notes'), path.join(person, '.chatmirror'));
  fill([['personal-wa', 'whatsapp']]);
  const { text } = await press('DESTROY', { program, create: provider().create });
  assert.deepEqual(fs.readdirSync(path.join(tmp, 'notes')), ['diary.txt']);
  assert.match(text, new RegExp(`does not recognize them:\n  ${path.join(tmp, 'notes/diary.txt')}\n`));
  assert.ok(!fs.existsSync(path.join(person, 'ChatMirror')));
});

test('files that a person moved and linked are named where they are', async (t) => {
  const { tmp, person, program } = place(t);
  fill([
    ['personal-wa', 'whatsapp'],
    ['personal-mail', 'email'],
  ]);
  const moved = ['database.sqlite', 'sessions/personal-mail/login.json', 'sessions/personal-wa/auth.sqlite'];
  for (const name of moved) {
    const to = path.join(tmp, path.basename(name));
    fs.renameSync(path.join(home(), name), to);
    fs.symlinkSync(to, path.join(home(), name));
  }
  // SQLite keeps the last messages beside the real file.
  fs.writeFileSync(path.join(tmp, 'database.sqlite-wal'), '');
  const { done, text } = await press('DESTROY', { program, create: provider().create });
  assert.equal(done, false);
  assert.match(text, /personal-wa +WhatsApp +1 message\n/);
  const files = ['auth.sqlite', 'login.json', 'database.sqlite', 'database.sqlite-wal'];
  const lines = text.match(/Some files were links\. Erase what they pointed to:\n((?: {2}.+\n)+)/)![1];
  for (const name of files) assert.match(lines, new RegExp(`^  ${path.join(tmp, name)}$`, 'm'));
  assert.deepEqual(fs.readdirSync(person), ['thesis.txt']);
});

test('a file that cannot go saves nothing else, and another run finishes', async (t) => {
  const { person, program } = place(t);
  const { 'personal-wa': stuck } = fill([
    ['personal-wa', 'whatsapp'],
    ['work-wa', 'whatsapp'],
  ]);
  const photo = path.join(stuck, garden(stuck), 'attachments', 'a'.repeat(24) + '-photo.jpg');
  const { unlinkSync } = fs,
    order: string[] = [];
  const mock = t.mock.method(fs, 'unlinkSync', (file: string) => {
    if (file === photo) throw Object.assign(Error('refused'), { code: 'EPERM' });
    unlinkSync(file);
    order.push(path.relative(person, file));
  });
  const first = await press('DESTROY', { program, create: provider().create });
  mock.mock.restore();
  assert.equal(first.done, false);
  assert.match(first.text, new RegExp(`could not be erased:\n  ${photo}\n`));
  // The signature stays with it, for the next time.
  assert.deepEqual(fs.readdirSync(stuck).sort(), ['.chatmirror.json', garden(stuck)]);
  assert.deepEqual(fs.readdirSync(person).sort(), ['ChatMirror', 'thesis.txt']);
  // An interruption at any moment leaves what the next run needs: marks, then the program, then settings.
  const last = (start: string) => order.findLastIndex((file) => file.startsWith(start));
  assert.equal(order[last('ChatMirror/WhatsApp/work-wa')], 'ChatMirror/WhatsApp/work-wa/.chatmirror.json');
  assert.match(order[last('ChatMirror/WhatsApp/work-wa/Garden')], /contact\.json$/);
  assert.ok(last('ChatMirror/') < order.findIndex((file) => file.startsWith('.chatmirror/')));
  const own = order.indexOf('App.ChatMirror/package.json');
  assert.ok(order.indexOf('.chatmirror/database.sqlite') < own);
  assert.ok(order.indexOf('.chatmirror/control.sock') > own);
  assert.equal(order.at(-1), '.chatmirror/settings.json');
  fs.mkdirSync(program);
  const second = await press('DESTROY', { program, create: provider().create });
  assert.match(second.text, /personal-wa +WhatsApp +messages without a login\n/);
  assert.deepEqual(fs.readdirSync(person), ['thesis.txt']);
});

test('folders without permission do not stop it halfway', async (t) => {
  const { tmp, person, program } = place(t);
  const share = path.join(tmp, 'share');
  const { 'work-tg': work } = fill([
    ['personal-wa', 'whatsapp'],
    ['work-tg', 'telegram', path.join(share, 'work-tg')],
  ]);
  // The person closed their own folders. The share answers nothing at all.
  for (const dir of ['ChatMirror', '.chatmirror'])
    execFileSync('find', [path.join(person, dir), '-depth', '-exec', 'chmod', '600', '{}', '+']);
  fs.chmodSync(share, 0);
  const { events, create } = provider();
  const { done, text } = await press('DESTROY', { program, create });
  fs.chmodSync(share, 0o700);
  assert.match(text, /personal-wa +WhatsApp +1 message\n/);
  assert.match(text, /Linked devices and remove this computer \(personal-wa\)/);
  assert.deepEqual(events, []);
  assert.deepEqual(fs.readdirSync(person), ['thesis.txt']);
  if (root) return;
  assert.equal(done, false);
  assert.match(text, new RegExp(`could not be erased:\n  ${work}\n`));
  assert.ok(fs.existsSync(path.join(work, '.chatmirror.json')));
});

test('files in strange places do not stop it either', async (t) => {
  const { tmp, person, program } = place(t);
  fill([['personal-wa', 'whatsapp']]);
  // As a copy of the private folder has it, and settings that a person emptied.
  fs.writeFileSync(path.join(home(), 'control.sock'), '');
  fs.writeFileSync(path.join(home(), 'settings.json'), 'null');
  await press('DESTROY', { program, create: provider().create });
  assert.deepEqual(fs.readdirSync(person), ['thesis.txt']);
  // The program is among the messages.
  fill([['personal-wa', 'whatsapp']]);
  const among = path.join(person, 'ChatMirror/App.ChatMirror');
  fs.mkdirSync(among);
  await press('DESTROY', { program: among, create: provider().create });
  assert.deepEqual(fs.readdirSync(person), ['thesis.txt']);
  // The private folder is in a place where no socket can be.
  const far = path.join(tmp, 'a-very-long-name-'.repeat(8), 'private');
  fs.mkdirSync(far, { recursive: true });
  fs.symlinkSync(far, path.join(person, '.chatmirror'));
  fs.mkdirSync(program);
  fill([['personal-mail', 'email']]);
  assert.equal((await press('DESTROY', { program })).done, true);
  assert.deepEqual(fs.readdirSync(person), ['thesis.txt']);
  assert.ok(!fs.existsSync(far));
});

test('a private folder that only allows reading is named, and the rest goes', async (t) => {
  const { person, program } = place(t);
  fill([['personal-mail', 'email']]);
  // As a disk with an error does.
  for (const name of ['chmodSync', 'unlinkSync', 'rmdirSync'] as const) {
    const act = fs[name] as (file: string, ...args: unknown[]) => void;
    t.mock.method(fs, name, (file: string, ...args: unknown[]) => {
      if (file.startsWith(home())) throw Object.assign(Error('refused'), { code: 'EROFS' });
      act(file, ...args);
    });
  }
  const { done, text } = await press('DESTROY', { program, create: provider().create });
  assert.equal(done, false);
  // One line says enough.
  assert.match(text, new RegExp(`could not be erased:\n  ${home()}\n\n`));
  assert.deepEqual(fs.readdirSync(person).sort(), ['.chatmirror', 'thesis.txt']);
});

test('only the user who owns ChatMirror erases it', async (t) => {
  const { person, program } = place(t);
  fill([['personal-wa', 'whatsapp']]);
  const before = contents(person);
  const { SUDO_USER } = process.env;
  t.after(() => {
    if (SUDO_USER === undefined) delete process.env.SUDO_USER;
    else process.env.SUDO_USER = SUDO_USER;
  });
  delete process.env.SUDO_USER;
  const user = process.getuid!();
  t.mock.method(process as Required<typeof process>, 'getuid', () => user + 1);
  await assert.rejects(
    press('DESTROY', { program }),
    /Another user owns [^ ]+\.chatmirror\. Run this as that/,
  );
  process.env.SUDO_USER = 'ana';
  await assert.rejects(press('DESTROY', { program }), /Run this without sudo/);
  assert.deepEqual(contents(person), before);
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
  // Also what git ignores, except the packages, and when nothing points to the commit any more.
  fs.writeFileSync(path.join(program, '.git/info/exclude'), 'node_modules/\n*.env\n');
  fs.writeFileSync(path.join(program, 'mine.env'), 'mine');
  fs.mkdirSync(path.join(program, 'node_modules'));
  fs.writeFileSync(path.join(program, 'node_modules/a.js'), '');
  git('checkout', '--detach');
  git('-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'second');
  assert.match((await press('', { program })).text, /only exist here: 2 files and 2 commits\n/);
  // Nor a branch, but a tag.
  git('tag', 'mine');
  git('checkout', 'HEAD~1');
  assert.match((await press('', { program })).text, /only exist here: 2 files and 2 commits\n/);
  // Or when git cannot tell.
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
  for (const folder of [person, path.dirname(person), '/'])
    await assert.rejects(press('DESTROY', { program: folder }), /has much more/);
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

test('the main program of a container has to stop from outside', async (t) => {
  const { person, program } = place(t);
  fill([['personal-mail', 'email']]);
  const server = await listen(
    () =>
      ({ call: async () => ({ pid: 1, headless: true }) }) as unknown as ReturnType<
        Parameters<typeof listen>[0]
      >,
  );
  t.after(() => server.close());
  await assert.rejects(press('DESTROY', { program }), /main program of this container[^]+Nothing was erased/);
  assert.match(traces(person), /personal-mail/);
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
  // Libraries keep their temporary files in the private folder too.
  const report =
    "import os from 'node:os'; process.on('exit', () => console.log('temporary: ' + os.tmpdir()))";
  const child = spawn(cmd, ['--headless'], {
    stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, NODE_OPTIONS: '--import=data:text/javascript,' + encodeURIComponent(report) },
  });
  let shown = '';
  child.stdout!.on('data', (b) => (shown += b));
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
  assert.match(shown, new RegExp(`temporary: ${path.join(home(), 'uploads')}\n`));
  const npm = () =>
    spawnSync('npm', ['run', 'destroy'], {
      ...{ cwd: program, input: 'DESTROY\n', encoding: 'utf8' },
      env: { ...process.env, npm_config_cache: path.join(tmp, 'npm'), npm_config_update_notifier: 'false' },
    });
  // Before the packages arrive, it only says what is missing.
  fs.renameSync(path.join(program, 'node_modules'), path.join(tmp, 'packages'));
  const early = npm();
  assert.equal(early.status, 2);
  assert.match(early.stderr, new RegExp(`What to do: run npm install in ${program}\nThen try again\\.\n`));
  assert.doesNotMatch(early.stderr, /ERR_|at .*\.js:/);
  fs.renameSync(path.join(tmp, 'packages'), path.join(program, 'node_modules'));
  const result = npm();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Everything is erased\.[^]+This folder no longer exists\. Type: cd/);
  assert.deepEqual(fs.readdirSync(person), ['thesis.txt']);
  assert.ok(fs.existsSync('node_modules/typescript'));
});
