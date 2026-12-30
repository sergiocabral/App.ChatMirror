import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { proto } from '@whiskeysockets/baileys';
import { Api } from '../src/interfaces/api.ts';
import { uploadFile } from '../src/interfaces/cli.ts';
import { until } from './until.ts';
import { group, now, people, stranger, whatsapp } from './whatsapp-server.ts';

const [ana, bruno] = people;
const chat = ana.lid + '@lid';
const person = { target: '+1 (202) 555-0123' };
type Receipt = { status: string; id?: string; error?: string };
async function sender(t: TestContext) {
  const all = await whatsapp(t);
  const { sessions, account, server, clients } = all;
  await sessions.connect(account());
  const api = new Api(sessions);
  const receipt = (key: string) =>
    api.call('owner', 'messages.status', { account: 'demo', key }) as Promise<Receipt>;
  const left = t.mock.method(clients[0].socket!, 'sendMessage');
  return {
    ...all,
    api,
    receipt,
    // The last reaction that the library was asked to send, and to which chat.
    reaction: () => {
      const [to, content] = left.mock.calls.at(-1)!.arguments as [string, { react: proto.IReaction }];
      return { to, text: content.react.text, key: content.react.key };
    },
    send: (to: object, text: string, key: string = randomUUID()) =>
      api.call('owner', 'messages.send', { account: 'demo', ...to, text, key }),
    react: (chat: string, message: string, emoji: string) =>
      api.call('owner', 'messages.react', { account: 'demo', chat, message, emoji }),
    becomes: (key: string, status: string) =>
      until(async () => (await receipt(key)).status === status, status),
    answer: (tag: string, attrs: object) =>
      server.link!.node({ tag, attrs: { t: String(now()), ...attrs }, content: undefined }),
    drop: async () => {
      server.link!.ws.terminate();
      await until(() => sessions.status(account()).status === 'retrying');
    },
    // Someone wrote in the group.
    join: () =>
      clients.at(-1)!.socket!.ev.emit('messages.upsert', {
        type: 'notify',
        messages: [
          {
            key: { id: 'first', remoteJid: group, fromMe: false, participant: chat },
            messageTimestamp: now() - 60,
            message: { conversation: 'Hello, everyone' },
          },
        ],
      }),
  };
}

test('a refusal tells why, also when it comes late, and a late confirmation completes the message', async (t) => {
  const { server, send, receipt, becomes, answer, saved } = await sender(t);
  const [refused, slow, slower, late, fine] = Array.from({ length: 5 }, () => randomUUID());
  server.verdict = () => '463';
  await assert.rejects(send(person, 'Refused', refused), /limited from starting new conversations/);
  assert.equal((await receipt(refused)).status, 'refused');
  assert.match((await receipt(refused)).error!, /limited/);
  server.verdict = () => undefined;
  await assert.rejects(send(person, 'Slow', slow), /Delivery uncertain/);
  const { status, id } = await receipt(slow);
  assert.equal(status, 'unknown');
  await assert.rejects(send(person, 'Slower', slower), /Delivery uncertain/);
  await assert.rejects(send(person, 'Late', late), /Delivery uncertain/);
  assert.equal(saved().length, 0);
  // The delivery to the person proves that it left.
  answer('receipt', { id, from: chat });
  await becomes(slow, 'accepted');
  const verdict = async (key: string, more = {}) =>
    answer('ack', { class: 'message', id: (await receipt(key)).id, from: chat, ...more });
  await verdict(slower);
  await becomes(slower, 'accepted');
  await verdict(late, { error: '463' });
  await becomes(late, 'refused');
  assert.match((await receipt(late)).error!, /limited/);
  server.verdict = () => '';
  await send(person, 'Fine', fine);
  assert.equal((await receipt(fine)).status, 'accepted');
  assert.deepEqual(
    saved().map((m) => m.text),
    ['Slow', 'Slower', 'Fine'],
  );
});

test('the first message to someone opens the conversation where the answer arrives', async (t) => {
  const { server, store, send, stanza, saved, quiet } = await sender(t);
  const { chat } = (await send({ target: '+' + stranger.phone }, 'Hello, Dora')) as { chat: string };
  assert.equal(chat, stranger.lid + '@lid');
  server.live(await stanza(stranger, 'answer', { conversation: 'Hello!' }));
  await quiet();
  assert.deepEqual(
    saved().map((m) => [m.chat.id, m.text]),
    [
      [chat, 'Hello, Dora'],
      [chat, 'Hello!'],
    ],
  );
  assert.equal(store.all('SELECT * FROM chats').length, 1);
});

test('a lost connection separates what may have left from what surely did not', async (t) => {
  const { server, sessions, account, clients, send, receipt, becomes, answer, drop, saved, api, tmp } =
    await sender(t);
  clients[0].second = 1000;
  server.verdict = () => undefined;
  const key = randomUUID();
  const sending = assert.rejects(send(person, 'On its way', key), /Delivery uncertain/);
  await until(() => server.received.length === 1);
  await drop();
  await sending;
  await sessions.connect(account());
  answer('receipt', { id: (await receipt(key)).id, from: chat });
  await becomes(key, 'accepted');
  assert.deepEqual(
    saved().map((m) => m.text),
    ['On its way'],
  );
  // From here on, the library already knows where to deliver.
  server.verdict = () => '';
  await send({ chat }, 'Here again');
  const file = path.join(tmp, 'notes.txt');
  fs.writeFileSync(file, 'Notes');
  const call = (name: string, args: object) => api.call('owner', name, args as Record<string, unknown>);
  const attach = async () => ({ chat, upload: await uploadFile(call as never, 'demo', file) });
  // No server takes the file.
  await assert.rejects(send(await attach(), 'Look'), /did not reach WhatsApp. Nothing was sent/);
  const place = { mediaUrl: 'https://example.invalid/file', directPath: '/file' };
  clients.at(-1)!.socket!.waUploadToServer = async () => {
    await drop();
    return place;
  };
  await assert.rejects(send(await attach(), 'Look'), /No connection to WhatsApp. Nothing was sent/);
  const lost = { chat: { id: chat, name: 'Ana' }, text: 'Lost' };
  await assert.rejects(clients.at(-1)!.send(lost), /No connection to WhatsApp. Nothing was sent/);
  assert.equal(server.received.length, 2);
});

test('any member of a group confirms a message, and a group may refuse it', async (t) => {
  const { server, sessions, account, send, receipt, becomes, answer, join, drop, quiet, saved } =
    await sender(t);
  join();
  await quiet();
  server.verdict = () => undefined;
  const key = randomUUID();
  await assert.rejects(send({ chat: group }, 'At noon', key), /Delivery uncertain/);
  await drop();
  await sessions.connect(account());
  answer('receipt', { id: (await receipt(key)).id, from: group, participant: bruno.lid + '@lid' });
  await becomes(key, 'accepted');
  assert.equal(saved().at(-1).text, 'At noon');
  const { length } = server.received;
  server.group = { error: '403' };
  await assert.rejects(send({ chat: group }, 'Hello?'), /does not let you write in this group/);
  server.group = { error: '500' };
  await assert.rejects(send({ chat: group }, 'Hello?'), /did not answer. Nothing was sent/);
  assert.equal(server.received.length, length);
});

test('a reaction reaches the person, takes the place of the one before and leaves again', async (t) => {
  const { server, send, react, reaction, api, text, saved, quiet } = await sender(t);
  server.live(await text(ana, 'question', 'Lunch at noon?'));
  await quiet();
  const taken = await api.call('owner', 'chats.reactions', { account: 'demo', chat });
  const { emojis, any } = taken as { emojis: string[]; any: boolean };
  assert.deepEqual([any, emojis.slice(0, 6)], [true, ['👍', '❤️', '😂', '😮', '😢', '🙏']]);
  const now = (id = 'question') => saved().find((m) => m.id === id);
  // A keyboard may leave out the mark for the color.
  for (const [typed, emoji] of [
    ['❤', '❤️'],
    ['🫡', '🫡'],
    ['none', null],
  ] as const) {
    const id = 'question',
      key = { id, remoteJid: chat, fromMe: false, participant: undefined };
    assert.deepEqual(await react(chat, id, typed), { chat, message: id, emoji });
    assert.deepEqual(reaction(), { to: chat, text: emoji ?? '', key });
    const mine = now().reactions.map(({ emoji, count, actors }: any) => [emoji, count, actors[0].id]);
    assert.deepEqual(mine, emoji ? [[emoji, 1, 'me']] : []);
  }
  assert.equal(now().reactionHistory.length, 3);
  server.verdict = () => '479';
  await assert.rejects(react(chat, 'question', '👍'), /WhatsApp refused this reaction \(479\)/);
  server.verdict = () => '';
  for (const wrong of ['ok', '👍👍', '1', ' '])
    await assert.rejects(react(chat, 'question', wrong), /Use one emoji, or the word none/);
  await assert.rejects(react(chat, 'other', '👍'), /Message not found/);
  assert.equal(server.received.length, 4);
  assert.deepEqual(now().reactions, []);
  // The own messages take them too.
  const { id } = (await send({ chat }, 'At noon')) as { id: string };
  await react(chat, id, '👍');
  assert.equal(reaction().key!.fromMe, true);
  assert.equal(now(id).reactions[0].emoji, '👍');
});

test('without an answer a reaction stays out, may be tried again and still counts when it comes late', async (t) => {
  const { server, clients, react, answer, drop, text, saved, quiet } = await sender(t);
  server.live(await text(ana, 'question', 'Lunch at noon?'));
  await quiet();
  const again = /Nobody confirmed this reaction. Try again/,
    try_ = (emoji: string) => assert.rejects(react(chat, 'question', emoji), again);
  const verdict = (more = {}) =>
    answer('ack', { class: 'message', id: server.received.at(-1)!.attrs.id, from: chat, ...more });
  server.verdict = () => undefined;
  await try_('👍');
  assert.equal(saved()[0].reactions, undefined);
  verdict();
  await until(() => saved()[0].reactions?.[0].emoji === '👍');
  await try_('😂');
  verdict({ error: '479' });
  await try_('🙏');
  verdict();
  await until(() => saved()[0].reactions[0].emoji === '🙏');
  assert.deepEqual(
    saved()[0].reactionHistory.map((e: any) => e.emoji),
    ['👍', '🙏'],
  );
  // The connection drops before the answer, and then there is none.
  clients[0].second = 1000;
  const waiting = try_('😮');
  await until(() => server.received.length === 4);
  await drop();
  await waiting;
  await assert.rejects(react(chat, 'question', '😮'), /offline or paused/);
  const [m] = saved();
  await assert.rejects(clients[0].react(m, '😮'), /No connection to WhatsApp. Nothing was sent/);
  assert.equal(server.received.length, 4);
});

test('in a group a reaction names the author, and a channel takes none from here', async (t) => {
  const { server, clients, react, reaction, api, join, saved, quiet } = await sender(t);
  join();
  const channel = '120363000000000002@newsletter';
  const post = (id: string, remoteJid: string) => ({
    key: { id, remoteJid, fromMe: false },
    messageTimestamp: now() - 30,
    message: { conversation: 'News' },
  });
  // In an older history, a group message may come without its author.
  clients[0].socket!.ev.emit('messages.upsert', {
    type: 'notify',
    messages: [post('unsigned', group), post('news', channel)],
  });
  await quiet();
  await react(group, 'first', '🎉');
  const key = { id: 'first', remoteJid: group, fromMe: false, participant: chat };
  assert.deepEqual(reaction(), { to: group, text: '🎉', key });
  assert.equal(saved().find((m) => m.id === 'first').reactions[0].emoji, '🎉');
  await assert.rejects(react(group, 'unsigned', '👍'), /author of this message is not known yet/);
  await assert.rejects(react(channel, 'news', '👍'), /takes no reactions from here/);
  assert.deepEqual(await api.call('owner', 'chats.reactions', { account: 'demo', chat: channel }), {
    emojis: [],
    any: false,
  });
  assert.equal(server.received.length, 1);
  server.group = { error: '403' };
  await assert.rejects(react(group, 'first', '👍'), /WhatsApp does not let you write in this group/);
});

test('the newest choice says how long messages last, whichever address it names', async (t) => {
  const { server, clients, send, stanza, saved, quiet } = await sender(t);
  const { EPHEMERAL_SETTING } = proto.Message.ProtocolMessage.Type;
  const day = 86400;
  // What the phone tells about the past may name the number and leave out the rest.
  const past = (more: object, id = ana.phone + '@s.whatsapp.net') => {
    const about = proto.Conversation.create({ id, name: 'Ana', ...more });
    server.history(clients[0].socket!, { chats: [about as never] });
  };
  const since = (hours: number) => ({
    ephemeralExpiration: day,
    ephemeralSettingTimestamp: now() - hours * 3600,
  });
  const choose = async (id: string, ephemeralExpiration: number) => {
    server.live(await stanza(ana, id, { protocolMessage: { type: EPHEMERAL_SETTING, ephemeralExpiration } }));
    await quiet();
  };
  past(since(1));
  past({});
  await send(person, 'Gone tomorrow');
  await choose('off', 0);
  await send(person, 'For good');
  past(since(2), chat);
  await send(person, 'For good too');
  await choose('on', day);
  await send(person, 'Gone tomorrow too');
  assert.deepEqual(
    saved().map((m) => m.text),
    ['For good', 'For good too'],
  );
});

test('messages that disappear never touch the disk, nor do their edits and answers', async (t) => {
  const { tmp, server, account, sessions, send, receipt, becomes, answer, join, stanza, text, saved, quiet } =
    await sender(t);
  const { MESSAGE_EDIT } = proto.Message.ProtocolMessage.Type;
  const day = 86400;
  const secret = (words: string) => ({
    extendedTextMessage: { text: 'SECRET ' + words, contextInfo: { expiration: day } },
  });
  const change = { key: { id: 'one' }, type: MESSAGE_EDIT, editedMessage: secret('changed') };
  server.live(
    await stanza(ana, 'one', secret('one')),
    await stanza(ana, 'two', { protocolMessage: { ...change, timestampMs: Date.now() } }),
    await text(ana, 'plain', 'Lunch?'),
  );
  join();
  await quiet();
  // This chat now deletes everything after a day, and so does the group.
  await send({ chat }, 'SECRET answer');
  server.group = { timer: day };
  await send({ chat: group }, 'SECRET in a group');
  assert.equal(server.received.at(-1)!.attrs.expiration, String(day));
  server.verdict = () => undefined;
  const key = randomUUID();
  await assert.rejects(send({ chat }, 'SECRET and slow', key), /Delivery uncertain/);
  answer('receipt', { id: (await receipt(key)).id, from: chat });
  await becomes(key, 'accepted');
  sessions.tick();
  assert.deepEqual(
    saved()
      .map((m) => m.text)
      .sort(),
    ['Hello, everyone', 'Lunch?'],
  );
  const files = ['state', 'mirror'].flatMap((name) =>
    fs
      .readdirSync(path.join(tmp, name), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(entry.parentPath, entry.name)),
  );
  assert.ok(files.some((file) => fs.readFileSync(file).includes('Lunch?')));
  assert.deepEqual(
    files.filter((file) => fs.readFileSync(file).includes('SECRET')),
    [],
  );
  assert.equal(sessions.status(account()).issue, '');
});
