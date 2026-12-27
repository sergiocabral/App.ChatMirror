import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { deflateSync } from 'node:zlib';
import { proto } from '@whiskeysockets/baileys';
import { dayMs } from '../src/core/model.ts';
import { until } from './until.ts';
import { me, now, past, people, whatsapp } from './whatsapp-server.ts';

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

test('a conversation that takes the phone too long does not end there', async (t) => {
  const { server, sessions, account, clients, saved } = await whatsapp(t);
  const { chats, messages } = past('m', 200);
  for (const [i, message] of messages.entries()) message.messageTimestamp = now() - (i + 1) * 7200;
  let slow = 2;
  server.phone = async (chat, id) => {
    if (!chat.startsWith(ana.lid)) return {};
    if (slow-- > 0) await new Promise((resolve) => setTimeout(resolve, 45 * 20));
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
  await until(() => known() === 150);
  await until(() => sessions.clients.get('demo')!.again < Infinity);
  sessions.clients.get('demo')!.again = 0;
  sessions.tick();
  await pass();
  assert.equal(known(), 200);
  assert.equal(sessions.status(account()).issue, '');
});

test('files that only the phone still has wait for it, and the others go on', async (t) => {
  const { server, store, sessions, account, clients, stanza, quiet } = await whatsapp(t);
  const expired = new Set(['gone', 'late']);
  server.serveFile = (id) => (expired.has(id) ? new Response('', { status: 410 }) : undefined);
  const media = (id: string) => sessions.m.message(account(), chat, id).media!;
  for (const [i, id] of ['fine', 'gone', 'late'].entries()) {
    const file = await server.upload(id, Buffer.from('File ' + id), 'image');
    server.hold(await stanza(ana, id, { imageMessage: { ...file, mimetype: 'image/jpeg' } }, now() - 60 + i));
  }
  await sessions.connect(account());
  sessions.boot();
  await quiet();
  // The phone is away. The newest file has to wait for it, and the oldest does not.
  await until(() => media('fine').file, 'the file that WhatsApp still has');
  assert.deepEqual([store.usage('demo').pending, store.usage('demo').failed], [2, 0]);
  // After a silence, nobody insists.
  assert.deepEqual(server.askedFiles, ['late']);
  const saved = path.join(sessions.m.dir(account(), chat), media('fine').file!);
  assert.equal(fs.readFileSync(saved, 'utf8'), 'File fine');
  server.file = async ({ key, message }) => {
    if (key.id === 'gone') throw Object.assign(Error('Not found'), { output: { statusCode: 404 } });
    expired.delete('late');
    return { key, message };
  };
  Object.assign(clients[0], { phoneFree: 0 });
  await sessions.resume(account());
  await until(() => media('late').file && media('gone').error, 'the answers of the phone');
  assert.equal(media('gone').error, 'no longer on the phone');
  assert.deepEqual([store.usage('demo').pending, store.usage('demo').failed], [0, 1]);
});
