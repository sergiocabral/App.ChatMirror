import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { free } from '../src/core/disk.ts';
import { Store } from '../src/core/store.ts';
import { inOrder, Mirror, record } from '../src/modules/mirror.ts';
import { Cleanup, cutoff } from '../src/modules/cleanup.ts';
import { dayMs, isoDay, Later, PublicError, type Client } from '../src/core/model.ts';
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
  const files = ['broken', 'gone', 'busy', 'huge', 'fine'];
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
      throw Error('Connection lost');
    },
    gone: () => {
      throw new PublicError('no longer on the phone');
    },
    busy: () => {
      throw new Later(20 * 60000);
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
  assert.deepEqual(await minutes(0), ['broken', 'gone', 'busy', 'fine']);
  const state = (id: string) => m.message(a, '1', id).media!;
  assert.ok(state('fine').file);
  assert.equal(state('gone').error, 'no longer on the phone');
  assert.equal(state('huge').error, 'waiting for space');
  const { pending, failed } = store.usage(a.id);
  assert.deepEqual([pending, failed], [3, 1]);
  assert.equal(store.account(a.id).paused, 0);
  assert.deepEqual(await minutes(1), ['broken']);
  assert.deepEqual(await minutes(4), []);
  assert.deepEqual(await minutes(1), ['broken']);
  assert.deepEqual(await minutes(15), ['busy']);
  // With more space, the large one fits.
  answers.huge = () => Buffer.alloc(200000);
  a.quota = 0;
  store.run('UPDATE accounts SET quota=0');
  assert.deepEqual(await minutes(60), ['broken', 'busy', 'huge']);
  assert.ok(state('huge').file);
  assert.equal(state('huge').error, undefined);
  answers.busy = answers.fine;
  // After some days without success, only a person asks again.
  let tries = 4;
  for (let hour = 0; hour < 24 * 7; hour++)
    tries += (await minutes(60)).filter((id) => id === 'broken').length;
  assert.equal(tries, 10);
  assert.equal(state('broken').error, 'unavailable');
  assert.ok(state('busy').file);
  assert.deepEqual(store.all('SELECT * FROM attempts'), []);
});

test('files stop before the messages do, and a large one leaves the space that the small ones need', async (t) => {
  const { a, m, msg, store } = setup(t);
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
  assert.deepEqual({ ...m.position(a, '1', '10') }, { position: 2 });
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
