import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { deflateSync } from 'node:zlib';
import { proto } from '@whiskeysockets/baileys';
import { dayMs } from '../src/core/model.ts';
import { Store } from '../src/core/store.ts';
import { Api } from '../src/interfaces/api.ts';
import { Messenger } from '../src/modules/messenger.ts';
import { until } from './until.ts';
import { group, me, now, past, people, refusal, whatsapp } from './whatsapp-server.ts';

const [ana, bruno] = people;
const chat = ana.lid + '@lid';
const { HISTORY_SYNC_NOTIFICATION } = proto.Message.ProtocolMessage.Type;
const { RECENT, FULL } = proto.HistorySync.HistorySyncType;
type Fixture = Awaited<ReturnType<typeof whatsapp>>;
// The phone puts a part of the past in a file and announces it.
async function announce({ server, stanza }: Fixture, id: string, syncType: number, more = {}) {
  const { chats, messages } = past(id + '-', 50);
  const conversations = [{ ...chats[0], ...more, messages: messages.map((message) => ({ message })) }];
  const data = proto.HistorySync.encode({ syncType, conversations }).finish();
  const file = await server.upload(id, deflateSync(data), 'md-msg-hist');
  const historySyncNotification = { ...file, syncType, progress: 100 };
  const message = { protocolMessage: { type: HISTORY_SYNC_NOTIFICATION, historySyncNotification } };
  server.live(await stanza(me, id, message, now(), { category: 'peer' }));
  await until(() => server.confirmed.includes(id));
}
// What the account still remembers to download.
const pending = ({ tmp }: Fixture) => {
  const file = path.join(tmp, 'state/sessions/demo/notes.json');
  const parts = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).parts : {};
  return Object.keys(parts).filter((id) => parts[id]);
};

test('the phone is asked only for what is missing, and a clean pass ends the warning', async (t) => {
  const { server, sessions, account, clients, saved } = await whatsapp(t);
  const today = Date.now();
  const pass = async () => {
    await until(() => sessions.status(account()).syncing);
    await until(() => !sessions.status(account()).syncing);
  };
  let away = true;
  server.phone = (chat, id) =>
    away
      ? undefined
      : id === 'recent-1' && chat.startsWith(ana.lid)
        ? { messages: past('older-', 3, today - 9 * dayMs).messages }
        : { messages: [] };
  await sessions.connect(account());
  server.history(clients[0].socket!, past('recent-', 2, today - 2 * dayMs));
  server.history(clients[0].socket!, past('other-', 2, today - 3 * dayMs, bruno));
  await pass();
  assert.match(sessions.status(account()).issue, /only on the phone/);
  away = false;
  sessions.resume(account());
  await pass();
  assert.equal(sessions.status(account()).issue, '');
  await until(() => saved().length === 7);
  server.asked = [];
  await sessions.stop(account(), false);
  await sessions.connect(account());
  await pass();
  assert.deepEqual(server.asked, []);
  assert.equal(sessions.status(account()).issue, '');
});

test('a part of the past survives whatever interrupts its download', async (t) => {
  const all = await whatsapp(t);
  const { server, sessions, clients, account, saved } = all;
  const status = () => sessions.status(account());
  const connected = () => until(() => status().status === 'connected');
  // The phone also brings something that the library saves with the login, which is closed by then.
  const token = { tcToken: Buffer.from('token'), tcTokenTimestamp: now() };
  let held = Promise.withResolvers<Response | undefined>();
  server.serveFile = () => held.promise;
  await sessions.connect(account());
  await announce(all, 'pause', RECENT, token);
  await until(() => server.downloads.includes('pause'));
  await sessions.pause(account());
  held.resolve(undefined);
  await sessions.resume(account());
  await until(() => saved().length === 50, 'the part that a pause interrupted');
  await connected();
  held = Promise.withResolvers();
  await announce(all, 'drop', RECENT);
  await until(() => server.downloads.includes('drop'));
  server.link!.ws.terminate();
  held.reject(new TypeError('fetch failed'));
  await until(() => status().status === 'retrying');
  held = Promise.withResolvers();
  held.resolve(undefined);
  await sessions.connect(account());
  await until(() => saved().length === 100, 'the part that a lost connection interrupted');
  // The connection stays, and WhatsApp is the one that fails.
  const again = async () => {
    await until(() => !status().syncing);
    sessions.clients.get('demo')!.again = 0;
    sessions.tick();
    await until(() => !status().syncing);
  };
  await again();
  clients.at(-1)!.second = 5;
  server.serveFile = () => new Response('', { status: 503 });
  await announce(all, 'fail', RECENT);
  await new Promise((resolve) => setTimeout(resolve, 700));
  await again();
  assert.match(status().issue, /could not be downloaded/);
  server.serveFile = () => undefined;
  await again();
  await until(() => saved().length === 150, 'the part that WhatsApp could not send at first');
  assert.equal(status().issue, '');
  // What WhatsApp no longer has is not asked for ever, and nobody takes the past for complete.
  server.serveFile = () => new Response('', { status: 410 });
  await announce(all, 'gone', RECENT);
  assert.deepEqual(pending(all), ['gone']);
  await new Promise((resolve) => setTimeout(resolve, 700));
  await again();
  assert.deepEqual(pending(all), []);
  const { length } = server.downloads;
  await again();
  assert.equal(server.downloads.length, length);
  assert.match(status().issue, /no longer at WhatsApp/);
  assert.equal(status().status, 'connected');
});

for (const days of [0, 30])
  test(`the oldest part of the past ${days ? 'stays on the phone after' : 'comes when someone wants'} ${days || 'every'} day${days ? 's' : ''}`, async (t) => {
    const all = await whatsapp(t, { days });
    const { server, sessions, account, saved } = all;
    await sessions.connect(account());
    await announce(all, 'oldest', FULL);
    await announce(all, 'recent', RECENT);
    await until(() => saved().length === (days ? 50 : 100));
    assert.deepEqual(server.downloads, days ? ['recent'] : ['oldest', 'recent']);
    assert.deepEqual(pending(all), []);
  });

test('a phone that answers late leaves no hole', async (t) => {
  const { server, sessions, account, clients, saved } = await whatsapp(t);
  const { chats, messages } = past('m', 300);
  // One message every two hours, for 25 days.
  for (const [i, message] of messages.entries()) message.messageTimestamp = now() - (i + 1) * 7200;
  server.phone = async (_, id) => {
    if (server.asked.length === 1) await new Promise((resolve) => setTimeout(resolve, 25 * 40));
    const from = messages.findIndex(({ key }) => key.id === id) + 1;
    return { messages: messages.slice(from, from + 50) };
  };
  await sessions.connect(account());
  server.history(clients[0].socket!, { chats, messages: messages.slice(0, 100) });
  await until(() => sessions.status(account()).syncing);
  await until(() => !sessions.status(account()).syncing);
  assert.equal(saved().length, 300);
  assert.equal(sessions.status(account()).issue, '');
  assert.equal(sessions.clients.get('demo')!.again, Infinity);
});

test('a choice to keep nothing ends the questions about a chat, and another one goes on from there', async (t) => {
  const { server, store, sessions, account, clients, saved } = await whatsapp(t);
  const { chats, messages } = past('m', 330);
  for (const [i, message] of messages.entries()) message.messageTimestamp = now() - (i + 1) * 7200;
  // Another one waits for its turn.
  const other = past('other-', 2, Date.now() - 3 * dayMs, bruno);
  const api = new Api(sessions);
  const keep = async (keep: string) => {
    const args = { account: 'demo', chat: [chats[0].id, other.chats[0].id], keep };
    const { confirmation } = (await api.call('owner', 'chats.keep', args)) as { confirmation: string };
    if (confirmation) await api.call('owner', 'chats.keep', { ...args, confirmation });
  };
  server.phone = async (_, id) => {
    const from = messages.findIndex(({ key }) => key.id === id) + 1;
    if (server.asked.length === 2) {
      await until(() => !store.one('SELECT 1 FROM arrivals'));
      await keep('nothing');
    }
    return { messages: messages.slice(from, from + 50) };
  };
  await sessions.connect(account());
  server.history(clients[0].socket!, other);
  server.history(clients[0].socket!, { chats, messages: messages.slice(0, 20) });
  await until(() => sessions.status(account()).syncing);
  await until(() => !sessions.status(account()).syncing);
  assert.deepEqual([server.asked.length, saved().length], [2, 72]);
  await keep('default');
  sessions.tick();
  await until(() => sessions.status(account()).syncing);
  await until(() => !sessions.status(account()).syncing);
  assert.equal(saved().length, 332);
});

test('a conversation that takes the phone too long does not end there', async (t) => {
  const { server, sessions, account, clients, saved } = await whatsapp(t);
  const { chats, messages } = past('m', 200);
  for (const [i, message] of messages.entries()) message.messageTimestamp = now() - (i + 1) * 7200;
  const late = Promise.withResolvers<void>();
  let slow = 2;
  server.phone = async (chat, id) => {
    if (!chat.startsWith(ana.lid)) return {};
    if (slow-- > 0) await late.promise;
    const from = messages.findIndex(({ key }) => key.id === id) + 1;
    return { messages: messages.slice(from, from + 50) };
  };
  const pass = async () => {
    await until(() => sessions.status(account()).syncing);
    await until(() => !sessions.status(account()).syncing);
  };
  await sessions.connect(account());
  clients[0].second = 20;
  // The phone answers at once about someone else, so it is not away.
  server.history(clients[0].socket!, past('other-', 2, Date.now() - 3600000, bruno));
  server.history(clients[0].socket!, { chats, messages: messages.slice(0, 100) });
  await pass();
  const known = () => saved().filter((m) => m.chat.id === chat).length;
  assert.equal(known(), 100);
  late.resolve();
  await until(() => known() === 150);
  await until(() => sessions.clients.get('demo')!.again < Infinity);
  sessions.clients.get('demo')!.again = 0;
  sessions.tick();
  await pass();
  assert.equal(known(), 200);
  assert.equal(sessions.status(account()).issue, '');
});

test('the past of a group tells who wrote, also where an earlier version did not know', async (t) => {
  const { server, store, sessions, account, clients, open, quiet } = await whatsapp(t);
  const photos = ['g60', 'g59', 'g58'];
  const expired = new Set(photos);
  server.serveFile = (id) => (expired.has(id) ? new Response('', { status: 410 }) : undefined);
  // The phone finds a message of a group by its author.
  server.file = async ({ key, message }) => {
    if (!key.participant) throw refusal('NOT_FOUND', 404);
    expired.delete(key.id!);
    return { key, message };
  };
  const images = new Map<string, proto.IMessage>();
  for (const id of photos) {
    const file = await server.upload(id, Buffer.from('Photo ' + id), 'image');
    images.set(id, { imageMessage: { ...file, mimetype: 'image/jpeg' } });
  }
  // Some phones name the author beside the key.
  const messages = Array.from({ length: 120 }, (_, i) => ({
    key: { id: 'g' + (120 - i), remoteJid: group, fromMe: false },
    participant: [bruno, ana][i % 2].lid + '@lid',
    // WhatsApp still has newer files.
    messageTimestamp: now() - 20 * 86400 - i * 60,
    message: images.get('g' + (120 - i)) ?? { conversation: 'Hello' },
  }));
  const chats = [{ id: group, name: 'Trip' }];
  await sessions.connect(account());
  const { ev } = clients[0].socket!;
  // This is all that an earlier version saw.
  server.history(clients[0].socket!, { chats, messages: messages.map(({ participant, ...m }) => m) });
  const fresh = { id: 'fresh', remoteJid: group, fromMe: false, participant: ana.lid + '@lid' };
  const hello = { key: fresh, messageTimestamp: now(), message: { conversation: 'Hello' } };
  ev.emit('messages.upsert', { type: 'notify', messages: [hello] });
  await quiet();
  sessions.boot();
  await until(() => store.usage('demo').failed === 3);
  // Without its author, the phone would only say that a file is gone.
  assert.deepEqual(server.askedFiles, []);
  assert.equal(sessions.m.message(account(), group, 'g60').media!.error, 'its author is not known yet');
  sessions.m.contact(account(), { id: ana.lid + '@lid', name: 'Ana' });
  sessions.m.flush(account(), -1);
  sessions.m.contact(account(), { id: bruno.lid + '@lid', name: bruno.lid + '@lid', phone: bruno.phone });
  await sessions.stop(account(), false);
  const authors = (all: typeof sessions) => {
    const list = new Messenger(all).list(all.s.account('demo'), group, undefined, 200, 0);
    const names = list.map((m) => m.from);
    return Object.fromEntries(
      [...new Set(names)].map((name) => [name, names.filter((n) => n === name).length]),
    );
  };
  assert.deepEqual(authors(sessions), { Ana: 1, Unknown: 120 });

  server.phone = (_, id) => {
    const from = messages.findIndex(({ key }) => key.id === id) + 1;
    return { messages: messages.slice(from, from + 50) };
  };
  server.asked = [];
  const again = async (rewrite: boolean, check: (next: typeof sessions) => Promise<void> | void) => {
    const updated = new Store(),
      next = open(updated);
    const waiting = updated.all('SELECT * FROM pages WHERE dirty=1').length;
    try {
      assert.equal(waiting > 0, rewrite);
      next.boot();
      await until(() => next.status(updated.account('demo')).syncing);
      await until(() => !next.status(updated.account('demo')).syncing);
      await check(next);
    } finally {
      await next.shutdown();
      updated.close();
    }
  };
  store.db.exec('PRAGMA user_version=1');
  // Some files still waited, and an earlier version may have taken one for gone.
  store.run("UPDATE messages SET download='pending' WHERE id='g59'");
  store.run("INSERT INTO attempts VALUES('demo',?,'g59',0,?)", group, Date.now() + dayMs);
  store.run("UPDATE messages SET download='gone' WHERE id='g58'");
  await again(true, async (next) => {
    const a = next.s.account('demo');
    assert.deepEqual(
      server.asked.map((a) => a.id),
      ['fresh', 'g71', 'g21', 'g1'],
    );
    assert.deepEqual(authors(next), { Ana: 61, ['+' + bruno.phone]: 60 });
    // Now the phone can find the files.
    const file = (id: string) => next.m.message(a, group, id).media?.file;
    await until(() => photos.every(file), 'the files of the group');
    const folder = next.m.dir(a, group);
    assert.deepEqual(
      photos.map((id) => fs.readFileSync(path.join(folder, file(id)!), 'utf8')),
      ['Photo g60', 'Photo g59', 'Photo g58'],
    );
    // The pages on disk have the names too.
    next.m.flush(a, -1);
    const pages = fs.readdirSync(folder).filter((name) => name.endsWith('.md'));
    const text = pages.map((name) => fs.readFileSync(path.join(folder, name), 'utf8')).join('');
    assert.equal(text.match(/UTC — Ana$/gm)?.length, 61);
    assert.ok(!/UTC — .*@/.test(text));
  });
  // Nobody asks twice.
  await again(false, () => assert.equal(server.asked.length, 4));
});

test('the search for authors goes on until every group had its turn', async (t) => {
  const { store, sessions, account, open } = await whatsapp(t);
  store.run("UPDATE accounts SET identity='me',active=1,paused=1");
  sessions.m.verify(account(), true);
  const at = Date.now() - 5 * dayMs;
  const add = (id: string, minutes: number, senderId?: string) =>
    sessions.m.ingest(account(), {
      id,
      chat: { id: group, name: 'Trip' },
      at: at + minutes * 60000,
      from: senderId ?? group,
      senderId,
      mine: false,
      text: 'Hello',
    });
  add('first', 0);
  add('lost', 1);
  add('next', 2, ana.lid + '@lid');
  add('last', 3, ana.lid + '@lid');
  const version = () => store.one<{ user_version: number }>('PRAGMA user_version')!.user_version;
  const marks = () =>
    store
      .all<{ account: string; since: number }>('SELECT account,since FROM history')
      .map(({ account, since }) => [account, (since - at) / 60000]);
  const start = () => {
    const again = new Store();
    again.close();
  };
  // Older messages may still wait in the queue of an earlier version, and they have no author either.
  store.db.exec(
    "PRAGMA user_version=1; INSERT INTO arrivals(account,identity,data) VALUES('demo','me','{}')",
  );
  start();
  assert.equal(version(), 1);
  assert.deepEqual(marks(), [['demo', 2]]);
  store.db.exec('DELETE FROM arrivals');
  start();
  assert.equal(version(), 2);
  // A person who asks for more days does not end the search. The other accounts are not asked again.
  store.add('other', 'whatsapp', undefined, 30, 0);
  store.db.exec(`INSERT INTO messages(account,chat,id,at,day,data)
 SELECT 'other',chat,id,at,day,data FROM messages WHERE id='lost'; DELETE FROM history`);
  const next = open(store);
  t.mock.method(next, 'connect', async () => {});
  await next.resume(account(), 90);
  assert.deepEqual(marks(), [['demo', 2]]);
});

// WhatsApp still has the files of the last weeks.
const old = 60 * 86400;
test('files that only the phone still has wait for it, and the others go on', async (t) => {
  const { server, store, sessions, account, clients, stanza, quiet } = await whatsapp(t, { days: 0 });
  const expired = new Set(['gone', 'refused', 'late', 'ignored']);
  server.serveFile = (id) => (expired.has(id) ? new Response('', { status: 410 }) : undefined);
  const media = (id: string) => sessions.m.message(account(), chat, id).media!;
  for (const [i, id] of ['fine', 'gone', 'refused', 'late', 'ignored'].entries()) {
    const file = await server.upload(id, Buffer.from('File ' + id), 'image');
    server.hold(
      await stanza(ana, id, { imageMessage: { ...file, mimetype: 'image/jpeg' } }, now() - old + i),
    );
  }
  await sessions.connect(account());
  sessions.boot();
  await quiet();
  // The phone is away. The newest files have to wait for it, and the oldest does not.
  await until(() => media('fine').file, 'the file that WhatsApp still has');
  const files = () => {
    const { pending, waitingForPhone, failed, gone } = store.usage('demo');
    return [pending, waitingForPhone, failed, gone];
  };
  assert.deepEqual(files(), [4, 4, 0, 0]);
  // After two silences, nobody insists. The others go first, each with a turn of its own, seconds apart.
  assert.deepEqual(server.askedFiles, ['ignored', 'late']);
  const { second } = clients[0];
  const turns = store.all<{ id: string; after: number }>('SELECT id,after FROM attempts ORDER BY after');
  assert.deepEqual(
    turns.map((r) => r.id),
    ['refused', 'gone', 'ignored', 'late'],
  );
  assert.ok(Math.abs(turns[1].after - turns[0].after - 10 * second) < second);
  assert.ok(turns[0].after > Date.now() + 500 * second);
  const saved = path.join(sessions.m.dir(account(), chat), media('fine').file!);
  assert.equal(fs.readFileSync(saved, 'utf8'), 'File fine');
  // Back again, it ignores one of the files. That does not hold the others.
  const silence = server.file;
  server.file = async (wanted) => {
    const { id } = wanted.key;
    if (id === 'gone') throw refusal('NOT_FOUND', 404);
    if (id === 'refused') throw refusal('GENERAL_ERROR', 418);
    if (id === 'ignored') return silence(wanted);
    expired.delete(id!);
    return wanted;
  };
  Object.assign(clients[0], { phoneFree: 0, phoneAnswers: true, expired: new Map() });
  server.askedFiles = [];
  await sessions.resume(account());
  await until(() => store.usage('demo').pending === 1, 'the answers of the phone');
  assert.deepEqual(server.askedFiles, ['ignored', 'late', 'refused', 'gone']);
  assert.ok(media('late').file);
  assert.equal(media('gone').error, 'no longer on the phone');
  assert.equal(media('refused').error, 'the phone could not send it (GENERAL_ERROR)');
  assert.deepEqual(files(), [1, 1, 1, 1]);
  // The silence counts as a try.
  const [again, ...rest] = store.all<{ id: string; tries: number }>('SELECT id,tries FROM attempts');
  assert.deepEqual([again.id, again.tries, rest.length], ['ignored', 1, 0]);
  // Only what may still come is asked for again, unless a person names the file or its chat.
  assert.equal(sessions.refetch(account()), 1);
  assert.equal(sessions.refetch(account(), chat, 'gone'), 1);
  assert.equal(sessions.refetch(account(), chat, 'fine'), 0);
});

// These files are only on the phone, the first one the newest.
async function expiredFiles(t: TestContext, ids: string[]) {
  const phone = await whatsapp(t, { days: 0 });
  const { server, store, sessions, account, clients, stanza, quiet } = phone;
  const expired = new Set(ids);
  // An address that expired, or a file that WhatsApp deleted.
  const answers = [403, 404, 410];
  server.serveFile = (id) =>
    expired.has(id) ? new Response('', { status: answers[ids.indexOf(id) % 3] }) : undefined;
  for (const [i, id] of ids.toReversed().entries()) {
    const file = await server.upload(id, Buffer.from('File ' + id), 'video');
    server.hold(await stanza(ana, id, { videoMessage: { ...file, mimetype: 'video/mp4' } }, now() - old + i));
  }
  await sessions.connect(account());
  clients[0].second = 50;
  await quiet();
  return {
    ...phone,
    expired,
    // The clock of the phone runs faster here, and so does the one that looks for files.
    start: () => {
      const timer = setInterval(() => sessions.tick(), 20);
      t.after(() => clearInterval(timer));
    },
    media: (id: string) => sessions.m.message(account(), chat, id).media!,
    attempt: (id: string) =>
      store.one<{ tries: number; after: number }>('SELECT tries,after FROM attempts WHERE id=?', id),
  };
}
test('the phone sends each file once, and its late answer still counts', async (t) => {
  const files = ['slow', 'fine', 'denied', 'useless', 'missing'];
  const { server, store, sessions, account, clients, start, media, expired, attempt } = await expiredFiles(
    t,
    files,
  );
  const sent = Promise.withResolvers<void>();
  server.file = async (wanted) => {
    const id = wanted.key.id!;
    // These take longer than anyone waits.
    if (id === 'slow' || id === 'denied') await sent.promise;
    if (id === 'denied') throw refusal('NOT_FOUND', 404);
    if (id === 'slow' || id === 'fine') expired.delete(id);
    return wanted;
  };
  start();
  await until(() => media('fine').file && attempt('missing')?.tries === 1, 'the other turns');
  const slow = ['slow', 'denied'];
  for (const id of slow)
    assert.deepEqual([attempt(id)!.tries, media(id).error], [1, 'waiting for the phone']);
  const look = async () => {
    store.run('UPDATE attempts SET after=0');
    sessions.wake('demo');
    await until(() => slow.every((id) => attempt(id)?.after !== 0), 'a look at the slow ones');
  };
  // Nobody asks for them again while they may be on their way, not even without others in the line. In the
  // meantime, others may have come that open nowhere else.
  Object.assign(clients[0], { locked: 10 });
  await new Promise((resolve) => setTimeout(resolve, 700));
  await look();
  assert.deepEqual(server.askedFiles.toSorted(), files.toSorted());
  // It may need hours. Then it is asked once more, and any answer counts.
  for (const one of clients[0]['expired'].values()) one.asked -= 3600 * clients[0].second;
  await look();
  assert.deepEqual(
    slow.map((id) => media(id).error),
    ['waiting for the phone', 'waiting for the phone'],
  );
  sent.resolve();
  await until(async () => {
    await look();
    return media('slow').file && media('denied').error === 'no longer on the phone';
  }, 'the late answers');
  assert.equal(server.askedFiles.length, files.length + slow.length);
  assert.equal(
    fs.readFileSync(path.join(sessions.m.dir(account(), chat), media('slow').file!), 'utf8'),
    'File slow',
  );
  // WhatsApp refuses this one even after the phone sent it, so it would send it in vain each time.
  assert.equal(media('useless').error, 'unavailable (403)');
  assert.equal(attempt('useless'), undefined);
});
test('a phone whose copies open nowhere else is not asked for all of them', async (t) => {
  const files = Array.from({ length: 13 }, (_, n) => 'file' + n);
  const { server, store, sessions, account, clients, start, media, expired } = await expiredFiles(t, files);
  clients[0].second = 5;
  const originals = new Map(server.files);
  let locks = true;
  server.file = async (wanted) => {
    const id = wanted.key.id!;
    // The phone encrypts the file again, with a key that it tells nobody.
    if (locks) await server.upload(id, Buffer.from('File ' + id), 'video');
    else server.files.set(id, originals.get(id)!);
    expired.delete(id);
    return wanted;
  };
  // The one that a person asks for says nothing about the others, and this one has its turn tomorrow.
  assert.equal(sessions.refetch(account(), chat, 'file11'), 1);
  store.run("INSERT INTO attempts VALUES('demo',?,'file12',0,?)", chat, Date.now() + 86400000);
  start();
  await until(() => store.usage('demo').gone === files.length, 'an end for every file');
  assert.deepEqual(server.askedFiles.toSorted(), [...files.slice(0, 10), 'file11'].toSorted());
  for (const id of files) assert.equal(media(id).error, 'too old, it may still open on the phone');
  assert.deepEqual([clients[0]['expired'].size, clients[0]['phoneFree']], [0, 0]);
  // Nothing asks again by itself, but a person may find out that they open now, for one file or for the chat.
  assert.equal(sessions.refetch(account()), 0);
  for (const id of files) expired.add(id);
  locks = false;
  server.askedFiles = [];
  assert.equal(sessions.refetch(account(), chat, 'file12'), 1);
  await until(() => media('file12').file, 'the file that the person wants');
  assert.equal(clients[0]['locked'], 0);
  Object.assign(clients[0], { locked: 10 });
  assert.equal(sessions.refetch(account(), chat), files.length - 1);
  await until(() => files.every((id) => media(id).file), 'the other files of the chat');
  assert.deepEqual(server.askedFiles.toSorted(), files.toSorted());
});
test('a file that WhatsApp refuses too early is only late', async (t) => {
  const { server, store, sessions, account, clients, stanza, start, media, attempt } = await expiredFiles(
    t,
    [],
  );
  // The phone is left alone now, and these do not need it.
  Object.assign(clients[0], { locked: 10 });
  // An address works longer than the file is sure to be there.
  const days = { '403': 25, '404': 10, '410': 10, new: 0 };
  const files = Object.keys(days);
  const refused = new Set(files);
  server.serveFile = (id) => (refused.has(id) ? new Response('', { status: Number(id) || 403 }) : undefined);
  for (const [id, age] of Object.entries(days)) {
    const file = await server.upload(id, Buffer.from('File ' + id), 'video');
    const message = { videoMessage: { ...file, mimetype: 'video/mp4' } };
    server.live(await stanza(ana, id, message, now() - age * 86400));
  }
  start();
  await until(() => files.every((id) => attempt(id)?.tries === 1), 'a try of each file');
  for (const id of files) assert.equal(media(id).error, `unavailable (${Number(id) || 403})`);
  assert.deepEqual(server.askedFiles, []);
  // Only a person's request goes to the phone.
  server.file = async (wanted) => {
    refused.delete(wanted.key.id!);
    return wanted;
  };
  assert.equal(sessions.refetch(account(), chat, '410'), 1);
  await until(() => media('410').file, 'the file that the person wants');
  refused.clear();
  store.run('UPDATE attempts SET after=0');
  sessions.wake('demo');
  await until(() => files.every((id) => media(id).file), 'all of them');
  assert.deepEqual(server.askedFiles, ['410']);
});
test('a failure of another kind does not go to the phone, and no failure of a moment gives a file up', async (t) => {
  const files = ['busy', 'damaged', 'cut', 'short'];
  const { server, store, start, media, attempt } = await expiredFiles(t, files);
  const [damaged, cut] = [Buffer.from(server.files.get('damaged')!), server.files.get('cut')!];
  damaged[0] ^= 1;
  server.file = async (wanted) => wanted;
  server.serveFile = (id) => {
    if (id === 'busy') return new Response('', { status: 503 });
    if (id === 'damaged') return new Response(damaged);
    if (!server.askedFiles.includes(id)) return new Response('', { status: 410 });
    // The copy of the phone stops in the middle, or it did not send all of it.
    if (id === 'short') return new Response(new Uint8Array(server.files.get(id)!.subarray(0, 16)));
    const half = new ReadableStream({
      pull(body) {
        body.enqueue(new Uint8Array(cut.subarray(0, 16)));
        body.error(new Error('dropped'));
      },
    });
    return new Response(half);
  };
  start();
  await until(() => files.every((id) => attempt(id)?.tries === 1), 'a try of each file');
  assert.deepEqual(server.askedFiles, ['cut', 'short']);
  assert.deepEqual(
    files.map((id) => media(id).error),
    ['unavailable (503)', 'unavailable (400)', 'unavailable', 'unavailable (400)'],
  );
  assert.equal(store.usage('demo').pending, 4);
});
test('files that the phone ignored before take the turns that nobody else needs', async (t) => {
  const files = ['one', 'two', 'three', 'four'];
  const { server, store, start, media, expired } = await expiredFiles(t, files);
  server.file = async (wanted) => {
    expired.delete(wanted.key.id!);
    return wanted;
  };
  for (const id of files) store.run("INSERT INTO attempts VALUES('demo',?,?,1,0)", chat, id);
  start();
  // One turn after the other, without ten minutes between them.
  await until(() => files.every((id) => media(id).file), 'all files');
});
test('a file that the phone ignored before waits while others have their turns', async (t) => {
  const { server, store, start, media, expired } = await expiredFiles(t, ['first', 'second', 'ignored']);
  server.file = async (wanted) => {
    expired.delete(wanted.key.id!);
    return wanted;
  };
  store.run("INSERT INTO attempts VALUES('demo',?,'ignored',1,0)", chat);
  start();
  await until(() => media('first').file && media('second').file, 'the others');
  // The next two turns pass without it.
  await new Promise((resolve) => setTimeout(resolve, 1200));
  assert.deepEqual(server.askedFiles.toSorted(), ['first', 'second']);
});
test('the file that a person asks for goes first', async (t) => {
  const others = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'];
  const { server, sessions, account, start, media, expired, attempt } = await expiredFiles(t, [
    ...others,
    'wanted',
  ]);
  server.file = async (wanted) => {
    expired.delete(wanted.key.id!);
    return wanted;
  };
  start();
  await until(() => others.slice(1).every(attempt), 'a turn for each of the others');
  assert.equal(sessions.refetch(account(), chat, 'wanted'), 1);
  await until(() => media('wanted').file, 'the file that the person wants');
  // The next one in the line may already be on its way.
  assert.ok(server.askedFiles.indexOf('wanted') <= 2);
});
