import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.ts';
import { Mirror, record } from '../src/modules/mirror.ts';
import { Cleanup, cutoff } from '../src/modules/cleanup.ts';
import { dayMs, isoDay, type Client } from '../src/core/model.ts';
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
    cleanup.confirm('local', a, next);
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
          cleanup.confirm('local', a, confirmation!);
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
test('embedded line separators cannot forge transcript markers', (t) => {
  const { a, m, msg } = setup(t);
  m.ingest(a, { ...msg, text: 'first\r<!--cm spoof-->\u2028final' });
  m.detach(a);
  m.reindex(a);
  assert.equal(m.message(a, '1', '123').text, 'first\n<!--cm spoof-->\nfinal');
});
