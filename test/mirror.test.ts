import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { filePath, free } from '../src/core/disk.ts';
import { Store } from '../src/core/store.ts';
import { inOrder, Mirror, record, type Row } from '../src/modules/mirror.ts';
import { Cleanup, cutoff } from '../src/modules/cleanup.ts';
import {
  dayMs,
  Gone,
  isoDay,
  Later,
  NoAnswer,
  PublicError,
  type Client,
  type Message,
} from '../src/core/model.ts';
function setup(t: test.TestContext) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mirror-'));
  process.env.CHATMIRROR_HOME = path.join(tmp, 'state');
  const store = new Store();
  t.after(() => {
    store.close();
    fs.rmSync(tmp, { recursive: true });
  });
  const a = store.add('demo', 'telegram', path.join(tmp, 'archive'), 30, 0);
  const m = new Mirror(store);
  m.verify(a);
  const msg = {
    id: '123',
    chat: { id: '1', name: '../../Name' },
    from: 'Alice',
    mine: false,
    text: 'First\n<!--cm fake-->',
    at: Date.now() - dayMs * 8,
  };
  const client = {
    async download() {
      return (async function* () {
        yield Buffer.from('123');
      })();
    },
  } satisfies Pick<Client, 'download'>;
  return { m, a, store, msg, client };
}
test('history boundary, duplicate, versions and detached reindex', (t) => {
  const { a, m, msg, store } = setup(t);
  m.ingest(a, { ...msg, id: 'old', at: a.since - 1 }, true);
  m.ingest(a, msg, true);
  m.ingest(a, msg);
  m.edit(a, '1', '123', 'Edited', Date.now());
  m.deleted(a, '1', ['123']);
  m.flush(a);
  const file = path.join(m.dir(a, '1'), isoDay(msg.at) + '.md');
  assert.match(fs.readFileSync(file, 'utf8'), /First[\s\S]*Edited/);
  assert.equal(store.usage(a.id).messages, 1);
  m.detach(a);
  m.reindex(a);
  assert.equal(record(m.row(a, '1', '123')!).versions[0].text, msg.text);
  assert.ok(m.message(a, '1', '123').deleted);
});
for (const part of ['media', 'text', 'all'] as const)
  test('cleanup ' + part + ' with guarded preview and no re-import', async (t) => {
    const { a, m, msg, client } = setup(t);
    const data = { ...msg, media: { name: '../../bad.txt', size: 3, mime: 'text/plain' } };
    m.ingest(a, data);
    await m.fetchOne(a, client, () => true);
    m.flush(a);
    const filename = path.join(m.dir(a, '1'), m.message(a, '1', '123').media!.file!);
    assert.equal(fs.readFileSync(filename, 'utf8'), '123');
    const cleanup = new Cleanup(m);
    const preview = () => cleanup.preview('local', a, { part, before: cutoff('1d') }).confirmation!;
    const first = preview();
    assert.throws(() => cleanup.confirm('attacker', a, first));
    m.edit(a, '1', '123', 'Second', Date.now());
    assert.throws(() => cleanup.confirm('local', a, first));
    const next = preview();
    await cleanup.confirm('local', a, next);
    assert.throws(() => cleanup.confirm('local', a, next));
    m.ingest(a, data);
    assert.equal(fs.existsSync(filename), part === 'text');
    if (part === 'all') assert.ok(!m.row(a, '1', '123'));
    else assert.equal(m.message(a, '1', '123').text, part === 'text' ? '' : 'Second');
  });
test('disk quota stops without deleting the journal', (t) => {
  const { a, m, msg, store } = setup(t);
  a.quota = 1;
  m.ingest(a, msg);
  m.flush(a);
  assert.equal(store.account(a.id).paused, 2);
  assert.equal(store.usage(a.id).messages, 1);
});

test('unfinished media cannot revive a locally deleted file', async (t) => {
  const { a, m, msg, store } = setup(t);
  m.ingest(a, { ...msg, media: { name: 'a.txt', mime: 'text/plain' } });
  const cleanup = new Cleanup(m);
  await m.fetchOne(
    a,
    {
      async download() {
        return (async function* () {
          yield Buffer.from('part');
          const { confirmation } = cleanup.preview('local', a, { part: 'media', before: cutoff('1d') });
          await cleanup.confirm('local', a, confirmation!);
          yield Buffer.from('rest');
        })();
      },
    },
    () => true,
  );
  assert.equal(m.message(a, '1', '123').media!.removed, true);
  assert.deepEqual(fs.readdirSync(path.join(m.dir(a, '1'), 'attachments')), []);
  assert.equal(store.usage(a.id).pending, 0);
});
test('reattaching a mirror can refresh a missing media pointer without re-importing its text', async (t) => {
  const { a, m, msg, store, client } = setup(t);
  const original = { ...msg, media: { name: 'a.txt', mime: 'text/plain' }, pointer: 'key' };
  m.ingest(a, original);
  m.flush(a);
  m.detach(a);
  m.reindex(a);
  assert.equal(store.usage(a.id).failed, 1);
  m.ingest(a, { ...original, pointer: 'fresh' }, true);
  assert.equal(m.message(a, '1', '123').pointer, 'fresh');
  await m.fetchOne(a, client, () => true);
  m.flush(a);
  assert.equal(store.usage(a.id).failed, 0);
  assert.equal(store.mirrorSize(a.id), store.usage(a.id).size);
});
test('a file that fails waits longer each time, and none holds the others', async (t) => {
  const { a, m, msg, store } = setup(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  a.quota = 100000;
  store.run('UPDATE accounts SET quota=?', a.quota);
  const files = ['broken', 'gone', 'refused', 'busy', 'ignored', 'huge', 'fine'];
  for (const [i, id] of files.entries())
    m.ingest(a, {
      ...msg,
      id,
      at: msg.at - i,
      media: { name: id + '.txt', mime: 'text/plain', size: id === 'huge' ? 200000 : undefined },
    });
  const asked: string[] = [];
  const answers: Record<string, () => Uint8Array> = {
    broken: () => {
      throw Object.assign(Error('Connection lost'), { status: 410 });
    },
    gone: () => {
      throw new Gone('no longer on the phone');
    },
    refused: () => {
      throw new PublicError('the phone could not send it');
    },
    busy: () => {
      throw new Later(20 * 60000, 'waiting for the phone');
    },
    ignored: () => {
      throw new NoAnswer('the phone did not answer', 'waiting for the phone');
    },
    fine: () => Buffer.from('fine'),
  };
  const client = {
    async download({ id }) {
      asked.push(id);
      return (async function* () {
        yield answers[id]();
      })();
    },
  } satisfies Pick<Client, 'download'>;
  const minutes = async (n: number) => {
    asked.length = 0;
    t.mock.timers.setTime(Date.now() + n * 60000);
    while ((await m.fetchOne(a, client, () => true)) <= Date.now());
    return [...asked];
  };
  assert.deepEqual(await minutes(0), ['broken', 'gone', 'refused', 'busy', 'ignored', 'fine']);
  const state = (id: string) => m.message(a, '1', id).media!;
  assert.ok(state('fine').file);
  assert.equal(state('gone').error, 'no longer on the phone');
  assert.equal(state('refused').error, 'the phone could not send it');
  assert.equal(state('broken').error, 'unavailable (410)');
  assert.equal(state('ignored').error, 'waiting for the phone');
  assert.equal(state('huge').error, 'waiting for space');
  // What nobody has anymore is not a failure to try again.
  const { pending, waitingForSpace, waitingForPhone, failed, gone } = store.usage(a.id);
  assert.deepEqual([pending, waitingForSpace, waitingForPhone, failed, gone], [4, 1, 2, 1, 1]);
  assert.equal(store.account(a.id).paused, 0);
  assert.deepEqual(await minutes(1), ['broken', 'ignored']);
  assert.deepEqual(await minutes(4), []);
  assert.deepEqual(await minutes(1), ['broken', 'ignored']);
  assert.deepEqual(await minutes(15), ['busy']);
  // With more space, the large one fits.
  answers.huge = () => Buffer.alloc(200000);
  a.quota = 0;
  store.run('UPDATE accounts SET quota=0');
  // The ones that failed less go first.
  assert.deepEqual(await minutes(60), ['busy', 'huge', 'broken', 'ignored']);
  assert.ok(state('huge').file);
  assert.equal(state('huge').error, undefined);
  answers.busy = answers.fine;
  // After some days without success, only a person asks again. A phone may be away for longer.
  const tries: Record<string, number> = { broken: 4, ignored: 4 };
  const days = async (n: number) => {
    for (let hour = 0; hour < 24 * n; hour++) for (const id of await minutes(60)) tries[id]++;
  };
  await days(9);
  const silent = answers.ignored;
  answers.ignored = answers.broken;
  await days(1);
  answers.ignored = silent;
  await days(6);
  assert.deepEqual([tries.broken, store.usage(a.id).waitingForPhone], [10, 1]);
  await days(4);
  assert.deepEqual([tries.broken, tries.ignored], [10, 24]);
  assert.equal(state('broken').error, 'unavailable (410)');
  assert.equal(state('ignored').error, 'the phone did not answer');
  assert.equal(store.usage(a.id).failed, 3);
  assert.ok(state('busy').file);
  assert.deepEqual(store.all('SELECT * FROM attempts'), []);
});

test('files stop before the messages do, and a large one leaves the space that the small ones need', async (t) => {
  const { a, m, msg, store } = setup(t);
  store.run('UPDATE accounts SET active=1');
  const MiB = 1024 ** 2;
  const limit = (quota: number) => {
    a.quota = quota;
    store.run('UPDATE accounts SET quota=?', quota);
    store.run('DELETE FROM attempts');
  };
  const sizes: Record<string, number> = {};
  const add = (id: string, size: number, at: number) => {
    sizes[id] = size;
    m.ingest(a, { ...msg, id, at, media: { name: id + '.bin', mime: 'application/zip', size } });
  };
  const client = {
    async download({ id }) {
      return (async function* () {
        yield Buffer.alloc(sizes[id]);
      })();
    },
  } satisfies Pick<Client, 'download'>;
  const round = async () => {
    while ((await m.fetchOne(a, client, () => true)) <= Date.now());
    return Object.keys(sizes).filter((id) => m.message(a, '1', id).media!.file);
  };
  // It is under the limit, but would leave no room for the messages.
  limit(1000000);
  add('tight', 950000, msg.at);
  assert.deepEqual(await round(), []);
  assert.equal(m.message(a, '1', 'tight').media!.error, 'waiting for space');
  m.ingest(a, { ...msg, id: 'later', text: 'Still here' });
  m.flush(a);
  assert.equal(store.account(a.id).paused, 0);
  add('loose', 800000, msg.at);
  assert.deepEqual(await round(), ['loose']);
  // The same with the free space of the disk, whose reserve belongs to the messages.
  limit(0);
  const { reserveBytes } = store.settings;
  store.settings.reserveBytes = free(a.root) - 200 * MiB;
  assert.deepEqual(await round(), ['loose']);
  assert.equal(store.account(a.id).paused, 0);
  store.settings.reserveBytes = reserveBytes;
  // The newest is large, and the small ones would not fit after it.
  limit(50 * MiB);
  add('film', 30 * MiB, msg.at + 2);
  add('photo', 9 * MiB, msg.at + 1);
  add('song', 8 * MiB, msg.at);
  assert.deepEqual(await round(), ['tight', 'loose', 'photo', 'song']);
  limit(60 * MiB);
  assert.deepEqual(await round(), ['tight', 'loose', 'film', 'photo', 'song']);
  // The small ones of another account only count while it works, and as far as its own limit goes.
  limit(0);
  const other = store.add('other', 'telegram', path.join(path.dirname(a.root), 'other'), 30, 0);
  store.run("UPDATE accounts SET active=1 WHERE id='other'");
  for (let i = 0; i < 20; i++)
    m.ingest(other, {
      ...msg,
      id: 'small' + i,
      media: { name: 'a.bin', mime: 'application/zip', size: 18 * MiB },
    });
  store.settings.reserveBytes = free(a.root) - 500 * MiB;
  for (const [id, change, undo] of [
    ['late film', 'paused=1', 'paused=0'],
    ['last film', 'quota=' + 100 * MiB, 'quota=0'],
  ] as const) {
    add(id, 30 * MiB, msg.at + 3);
    await round();
    assert.equal(m.message(a, '1', id).media!.error, 'waiting for space');
    store.run(`UPDATE accounts SET ${change} WHERE id='other'`);
    store.run('DELETE FROM attempts');
    await round();
    assert.ok(m.message(a, '1', id).media!.file);
    store.run(`UPDATE accounts SET ${undo} WHERE id='other'`);
  }
});

test('files that do not fit wait together, and all of them come once there is space', async (t) => {
  const { a, m, msg, store } = setup(t);
  store.run('UPDATE accounts SET quota=1000000 WHERE id=?', a.id);
  const add = (id: string, size: number, at: number) =>
    m.ingest(a, { ...msg, id, at, media: { name: id + '.bin', mime: 'application/zip', size } });
  for (let i = 0; i < 20; i++) add('film' + i, 950000 + i, msg.at + 1000 - i);
  add('smaller', 920000, msg.at);
  const client = {
    async download({ media }) {
      return Readable.from([Buffer.alloc(media!.size!)]);
    },
  } satisfies Pick<Client, 'download'>;
  const looks = async () => {
    let n = 0;
    while ((await m.fetchOne(store.account(a.id), client, () => true)) <= Date.now()) n++;
    return n;
  };
  assert.equal(await looks(), 21);
  assert.equal(store.usage(a.id).waitingForSpace, 21);
  // An hour later, one of each size that still says something new.
  store.run('UPDATE attempts SET after=0');
  assert.equal(await looks(), 2);
  store.run('UPDATE accounts SET quota=0 WHERE id=?', a.id);
  store.run('UPDATE attempts SET after=0');
  assert.equal(await looks(), 21);
  assert.equal(store.usage(a.id).pending, 0);
});

test('a message that gets its author asks for its file again, and another one cannot sign it', async (t) => {
  const { a, m, msg, store } = setup(t);
  const chat = { id: 'trip@g.us', name: 'Trip' };
  const photo = { ...msg, chat, from: chat.id, text: '', media: { name: 'a.jpg', mime: 'image/jpeg' } };
  const signed = { ...photo, from: 'Ana', senderId: 'ana', pointer: 'signed' };
  const states = ['pending', 'failed', 'gone'];
  for (const id of states) {
    m.ingest(a, { ...photo, id, pointer: 'unsigned' });
    store.run('UPDATE messages SET download=? WHERE id=?', id, id);
  }
  // Somebody else uses the same ID, later. That neither signs a message nor puts another file in it.
  m.ingest(a, { ...photo, id: 'words', text: 'Only words', media: undefined });
  for (const id of [...states, 'words']) {
    const before = m.row(a, chat.id, id);
    m.ingest(a, { ...signed, id, from: 'Bruno', senderId: 'bruno', at: photo.at + 60000 });
    assert.deepEqual(m.row(a, chat.id, id), before);
  }
  const asked: string[] = [];
  const client = {
    async download({ id, pointer }) {
      asked.push(id + ' ' + pointer);
      // The author comes in the middle of the first request, which ends badly.
      for (const id of states) m.ingest(a, { ...signed, id }, true);
      if (pointer === 'unsigned') throw new Gone('no longer on the phone');
      return Readable.from([Buffer.from('A photo')]);
    },
  } satisfies Pick<Client, 'download'>;
  while ((await m.fetchOne(a, client, () => true)) <= Date.now());
  assert.deepEqual(asked, ['pending unsigned', 'pending signed', 'failed signed', 'gone signed']);
  for (const id of states) {
    const { from, media } = m.message(a, chat.id, id);
    assert.deepEqual([from, !!media!.file, media!.error], ['Ana', true, undefined]);
  }
  // What is already here is not asked for again. What was given up only comes back with another address.
  m.ingest(a, { ...signed, id: 'gone', pointer: 'newer' }, true);
  assert.equal(store.usage(a.id).pending, 0);
  const file = { ...signed, id: 'old', media: { name: 'b.jpg', mime: 'image/jpeg' } };
  const again = (more: Partial<Message>, download: string) => {
    store.run("UPDATE messages SET download=? WHERE id='old'", download);
    m.ingest(a, { ...file, ...more }, true);
    return [store.usage(a.id).pending, m.message(a, chat.id, 'old').pointer];
  };
  m.ingest(a, file);
  assert.deepEqual(again({ pointer: 'signed' }, 'gone'), [0, 'signed']);
  assert.deepEqual(again({ pointer: 'newer' }, 'gone'), [1, 'newer']);
  // The phone and WhatsApp may disagree about the second of a message, and about how to name its author.
  assert.deepEqual(again({ pointer: 'newest', at: file.at + 1000 }, 'failed'), [1, 'newest']);
  store.run("UPDATE messages SET data=json_set(data,'$.mine',json('true'))");
  const own = { pointer: 'own', at: file.at + 1000, mine: true, senderId: 'me' };
  assert.deepEqual(again(own, 'failed'), [1, 'own']);
});

test('a backup made of links keeps its content and does not stop the pages', async (t) => {
  const { a, m, msg, client, store } = setup(t);
  m.ingest(a, { ...msg, media: { name: 'a.txt', mime: 'text/plain' } });
  await m.fetchOne(a, client, () => true);
  m.flush(a);
  const dir = m.dir(a, '1'),
    day = isoDay(msg.at) + '.md',
    backup = path.join(path.dirname(a.root), 'backup');
  fs.mkdirSync(backup);
  const files = [day, 'contact.json', m.message(a, '1', '123').media!.file!];
  const copy = (name: string) => path.join(backup, path.basename(name));
  for (const name of files) fs.linkSync(path.join(dir, name), copy(name));
  fs.linkSync(path.join(a.root, '.chatmirror.json'), copy('.chatmirror.json'));
  m.verify(a);
  // Nobody reads through a link, because it could lead to something else.
  assert.throws(() => filePath(dir, day), /unlinked/);
  m.contact(a, { id: '1', name: 'Another name' });
  m.edit(a, '1', '123', 'Edited', Date.now());
  const cleanup = new Cleanup(m);
  const { confirmation } = cleanup.preview('local', a, { part: 'media', before: cutoff('1d') });
  await cleanup.confirm('local', a, confirmation!);
  assert.match(fs.readFileSync(filePath(dir, day), 'utf8'), /Edited/);
  assert.match(fs.readFileSync(filePath(dir, 'contact.json'), 'utf8'), /Another name/);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'attachments')), []);
  assert.doesNotMatch(fs.readFileSync(copy(day), 'utf8'), /Edited/);
  assert.equal(fs.readFileSync(copy(files[2]), 'utf8'), '123');
  assert.deepEqual(store.all('SELECT * FROM garbage'), []);
});

test('messages of the same second keep the order in which they were sent', (t) => {
  const { a, m, msg, store } = setup(t);
  const at = Math.floor(msg.at / 1000) * 1000;
  // Telegram counts, and its history comes from the newest to the oldest.
  for (const id of ['100', '99', '9', '10']) m.ingest(a, { ...msg, id, at, text: 'Number ' + id });
  // WhatsApp has random IDs, and its queue is already in order.
  for (const id of ['3EB0F', '3EB0A', '3EB0C'])
    m.ingest(a, { ...msg, id, at, chat: { id: '2', name: 'Other' }, text: 'Item ' + id });
  m.flush(a);
  const page = (chat: string) => fs.readFileSync(path.join(m.dir(a, chat), isoDay(at) + '.md'), 'utf8');
  const listed = (chat: string) =>
    store
      .all<{ id: string }>('SELECT id FROM messages WHERE chat=? ORDER BY ' + inOrder('DESC'), chat)
      .map((r) => r.id);
  assert.deepEqual(page('1').match(/Number \d+/g), ['Number 9', 'Number 10', 'Number 99', 'Number 100']);
  assert.deepEqual(listed('1'), ['100', '99', '10', '9']);
  assert.deepEqual(page('2').match(/Item \w+/g), ['Item 3EB0F', 'Item 3EB0A', 'Item 3EB0C']);
  assert.deepEqual(listed('2'), ['3EB0C', '3EB0A', '3EB0F']);
  const beside = (id: string, newer: boolean) => m.beside(a, '1', id, newer, 9).map((r) => r.id);
  assert.deepEqual(beside('10', true), ['99', '100']);
  assert.deepEqual(beside('99', false), ['10', '9']);
});

test('a large cleanup lets the rest of the program work', async (t) => {
  const { a, m, msg } = setup(t);
  for (let day = 0; day < 200; day++)
    m.ingest(a, { ...msg, id: 'day' + day, at: msg.at - day * dayMs, text: 'Day ' + day });
  await m.flushAll(a);
  const cleanup = new Cleanup(m);
  const { confirmation } = cleanup.preview('local', a, { part: 'all', before: cutoff('1d') });
  let turns = 0,
    working = true;
  const other = () => {
    turns++;
    if (working) setImmediate(other);
  };
  setImmediate(other);
  await cleanup.confirm('local', a, confirmation!);
  working = false;
  assert.ok(turns > 5);
  assert.deepEqual(
    fs.readdirSync(m.dir(a, '1')).filter((name) => name.endsWith('.md')),
    [],
  );
});

test('many files leave in parts, so the rest of the program works', async (t) => {
  const { a, m, msg, store } = setup(t);
  m.ingest(a, msg);
  await m.flushAll(a);
  const folder = path.join(a.root, 'gone');
  fs.mkdirSync(folder);
  for (let n = 0; n < 400; n++) {
    fs.writeFileSync(path.join(folder, n + '.txt'), 'x');
    store.run('INSERT INTO garbage VALUES(?,?)', a.id, 'gone/' + n + '.txt');
  }
  const left: number[] = [];
  let working = true;
  const other = () => {
    if (!working) return;
    left.push(fs.readdirSync(folder).length);
    setImmediate(other);
  };
  setImmediate(other);
  await m.flushAll(a);
  working = false;
  assert.ok(left.filter((n) => n > 0 && n < 400).length > 3);
  assert.deepEqual(fs.readdirSync(folder), []);
  assert.deepEqual(store.all('SELECT * FROM garbage'), []);
  // Very large ones take longer, so fewer leave in each step.
  for (let n = 0; n < 60; n++) {
    fs.writeFileSync(path.join(folder, n + '.txt'), 'x');
    store.run('INSERT INTO garbage VALUES(?,?)', a.id, 'gone/' + n + '.txt');
  }
  const remove = fs.rmSync;
  t.mock.method(fs, 'rmSync', (...args: Parameters<typeof remove>) => {
    const end = Date.now() + 20;
    while (Date.now() < end);
    remove(...args);
  });
  m.flush(a);
  assert.ok(fs.readdirSync(folder).length > 50);
  t.mock.restoreAll();
  await m.flushAll(a);
  assert.deepEqual(fs.readdirSync(folder), []);
});

test('the folder of a sender leaves with the last email, however many leave together', async (t) => {
  const { m, msg, store } = setup(t);
  const inbox = store.add(
    'inbox',
    'email',
    path.join(path.dirname(store.account('demo').root), 'inbox'),
    0,
    0,
  );
  m.verify(inbox, true);
  for (let n = 0; n < 150; n++) {
    const from = 'sender' + n + '@example.com';
    const media = { name: 'a.pdf', mime: 'application/pdf', size: 1 };
    m.ingest(inbox, {
      ...msg,
      id: '1.' + n,
      chat: { id: from, name: 'Sender ' + (150 - n), kind: 'email' },
      from,
      media,
    });
    await m.fetchOne(inbox, { download: async () => Readable.from([Buffer.from('x')]) }, () => true);
  }
  await m.flushAll(inbox);
  const folders = () => fs.readdirSync(inbox.root).filter((f) => !f.startsWith('.')).length;
  assert.equal(folders(), 150);
  store.tx(() => {
    for (const r of store.all<Row>("SELECT * FROM messages WHERE account='inbox'")) m.drop(inbox, r);
  });
  await m.flushAll(inbox);
  assert.equal(folders(), 0);
});

test('a deletion that names no chat never reaches a channel', (t) => {
  const { a, m, msg } = setup(t);
  for (const id of ['1', '-10012', '-13']) m.ingest(a, { ...msg, chat: { id, name: 'Chat ' + id }, id: '5' });
  m.deleted(a, undefined, ['5', '6']);
  const gone = (chat: string) => !!m.message(a, chat, '5').deleted;
  assert.deepEqual(['1', '-10012', '-13'].map(gone), [true, false, true]);
});

test('a download that stops moving is given up and leaves no file behind', async (t) => {
  const { a, m, msg, store } = setup(t);
  m.ingest(a, { ...msg, media: { name: 'a.txt', mime: 'text/plain' } });
  const stalled = Promise.withResolvers<void>();
  const client = {
    async download() {
      return (async function* () {
        yield Buffer.from('part');
        stalled.resolve();
        await new Promise(() => {});
      })();
    },
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fetching = m.fetchOne(a, client, () => true);
  await stalled.promise;
  const unfinished = () => fs.readdirSync(a.root).filter((name) => name.startsWith('.part-'));
  assert.equal(unfinished().length, 1);
  t.mock.timers.tick(60000);
  await fetching;
  assert.equal(store.one<{ tries: number }>('SELECT tries FROM attempts')!.tries, 1);
  assert.deepEqual(unfinished(), []);
  // One that a crash left there goes away with the next start.
  fs.writeFileSync(path.join(a.root, '.part-crash'), 'part');
  fs.writeFileSync(path.join(a.root, 'notes.txt'), 'Notes');
  m.sweep(a);
  assert.deepEqual(unfinished(), []);
  assert.ok(fs.existsSync(path.join(a.root, 'notes.txt')));
});

test('embedded line separators cannot forge transcript markers', (t) => {
  const { a, m, msg } = setup(t);
  m.ingest(a, { ...msg, text: 'first\r<!--cm spoof-->\u2028final' });
  m.detach(a);
  m.reindex(a);
  assert.equal(m.message(a, '1', '123').text, 'first\n<!--cm spoof-->\nfinal');
});
