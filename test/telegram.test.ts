import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { dayMs, LoginRequired, wait } from '../src/core/model.ts';
import { Api } from '../src/interfaces/api.ts';
import { uploadFile } from '../src/interfaces/cli.ts';
import type { Telegram } from '../src/providers/telegram.ts';
import { me, telegram } from './telegram-server.ts';
import { until } from './until.ts';

const now = Date.now();
const people = () =>
  ['Sam', 'Ana', 'Bruno'].map((name, i) => ({
    id: 77 + i,
    name,
    messages: [2, 1].map((n) => ({ id: 10 * i + n, at: now - (4 - n) * dayMs, text: `${name} ${n}` })),
  }));

test('the import waits as long as Telegram asks and goes on from the same place', async (t) => {
  const { server, sessions, account, status, saved } = await telegram(t);
  const { setTimeout: real } = globalThis;
  // Long waits take a moment here.
  t.mock.method(globalThis, 'setTimeout', (run: () => void, ms = 0, ...rest: []) =>
    real(run, ms > 10000 ? ms / 200 : ms, ...rest),
  );
  server.people = people();
  let waits = 1;
  server.fail = (method, peer) =>
    method === 'messages.getHistory' && peer === 78 && waits-- > 0
      ? { code: 420, text: 'FLOOD_WAIT_25' }
      : undefined;
  await sessions.connect(account());
  await until(() => saved().length === 6);
  await until(() => !status().syncing);
  assert.equal(status().issue, '');
  // A new connection only reads what may have changed since.
  server.calls = [];
  server.people[1].messages.unshift({ id: 13, at: now, text: 'Ana 3' });
  await sessions.stop(account(), false);
  await sessions.connect(account());
  await until(() => saved().length === 7);
  await until(() => !status().syncing);
  assert.deepEqual(
    server.calls.filter((c) => c.startsWith('messages.getHistory')),
    ['messages.getHistory 78'],
  );
});

test('a login ended on the phone is noticed, and a lost connection is not taken for one', async (t) => {
  const { tmp, server, sessions, account, status, saved } = await telegram(t);
  server.people = people();
  const [sam] = server.people;
  await sessions.connect(account());
  await until(() => saved().length === 6 && !status().syncing);
  server.push(sam, 20, 'Before');
  await until(() => saved().includes('Before'));
  server.drop();
  await until(() => status().status !== 'connected');
  server.push(sam, 21, 'Meanwhile');
  await until(() => saved().includes('Meanwhile'));
  assert.equal(status().status, 'connected');
  assert.equal(status().issue, '');
  server.authorized = false;
  server.drop();
  await until(() => status().status === 'login required');
  assert.ok(!sessions.retry.has('demo'));
  // Nothing is erased before the person signs in again.
  assert.ok(fs.existsSync(path.join(tmp, 'state/sessions/demo/telegram.session')));
  await assert.rejects(sessions.connect(account()), LoginRequired);
});

test('a long interruption in a busy channel is read again', async (t) => {
  const { server, sessions, account, status, saved } = await telegram(t);
  const items = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      id: count - i,
      at: now - i * 1000,
      text: 'Item ' + (count - i),
    }));
  const channel = { id: 601, name: 'Neighbours', group: 'channel' as const, messages: items(1) };
  server.people = [channel];
  await sessions.connect(account());
  await until(() => saved().length === 1 && !status().syncing);
  const running = sessions.clients.get('demo')!;
  assert.equal(running.again, Infinity);
  channel.messages = items(150);
  server.crowd(channel);
  await until(() => running.again < Infinity, 'another look at the history');
  running.again = 0;
  sessions.tick();
  await until(() => saved().length === 150);
  assert.equal(status().issue, '');
});

test('a choice in the middle of an import leaves the rest for another day', async (t) => {
  const { server, sessions, account, status, saved } = await telegram(t);
  const messages = Array.from({ length: 250 }, (_, n) => ({
    id: 250 - n,
    at: now - (n + 1) * 3600000,
    text: 'Item ' + (250 - n),
  }));
  const group = { id: 601, name: 'Neighbours', group: 'chat' as const, messages };
  server.people = [group];
  const api = new Api(sessions);
  const keep = (keep: string, confirmation?: string) =>
    api.call('owner', 'chats.keep', { account: 'demo', kind: 'group', keep, confirmation }) as any;
  void sessions.connect(account());
  await until(() => saved().length > 0);
  await keep('nothing', (await keep('nothing')).confirmation);
  await until(() => !status().syncing);
  const some = saved().length;
  assert.ok(some < 250);
  // It is not read to the end for nothing.
  assert.ok(server.calls.filter((c) => c === 'messages.getHistory 601').length < 3);
  await keep('everything');
  sessions.tick();
  await until(() => saved().length === 250);
});

test('a chat that keeps nothing is not read, and what it missed comes after another choice', async (t) => {
  const { server, sessions, account, status, saved, store } = await telegram(t);
  const item = (id: number, days: number) => ({ id, at: now - days * dayMs, text: 'Item ' + id });
  const group = { id: 601, name: 'Neighbours', group: 'chat' as const, messages: [item(1, 9)] };
  server.people = [group];
  await sessions.connect(account());
  await until(() => saved().length === 1 && !status().syncing);
  // That was eight days ago.
  store.run('UPDATE history SET until=?', now - 8 * dayMs);
  const api = new Api(sessions);
  const keep = (keep: string, confirmation?: string) =>
    api.call('owner', 'chats.keep', { account: 'demo', kind: 'group', keep, confirmation }) as any;
  await keep('nothing', (await keep('nothing')).confirmation);
  server.push(group, 2, 'Item 2');
  server.push({ id: 77, name: 'Sam', messages: [] }, 20, 'Hello');
  await until(() => saved().includes('Hello'));
  assert.deepEqual(saved(), ['Item 1', 'Hello']);
  group.messages = [item(4, 0), item(3, 5), item(2, 7), item(1, 9)];
  const running = sessions.clients.get('demo')!;
  const reads = async () => {
    server.calls = [];
    sessions.tick();
    await until(() => server.calls.some((c) => c.startsWith('messages.getDialogs')) && !running.history);
    return server.calls.filter((c) => c === 'messages.getHistory 601').length;
  };
  running.again = 0;
  assert.equal(await reads(), 0);
  assert.deepEqual(saved(), ['Item 1', 'Hello']);
  // The next look at the history does not wait for anything else.
  await keep('text');
  assert.ok((await reads()) > 0);
  assert.deepEqual(saved().sort(), ['Hello', 'Item 1', 'Item 2', 'Item 3', 'Item 4']);
  assert.equal(status().issue, '');
});

test('protected content stays out, and only a new text counts as an edit', async (t) => {
  const { server, sessions, account, status, store } = await telegram(t);
  const item = (id: number, text: string, more = {}) => ({ id, at: now - 1000 + id, text, more });
  const editDate = Math.floor(now / 1000);
  const closed = {
    id: 502,
    name: 'Closed group',
    group: 'chat' as const,
    protected: true,
    messages: [item(1, 'SECRET')],
  };
  server.people = [
    closed,
    { ...closed, id: 501, group: 'channel', messages: [item(2, 'SECRET')] },
    {
      id: 503,
      name: 'Open group',
      group: 'channel' as const,
      messages: [
        item(6, 'SECRET', { noforwards: true }),
        item(5, 'Edited', { editDate }),
        item(4, 'Only reacted to', { editDate, editHide: true }),
      ],
    },
  ];
  await sessions.connect(account());
  await until(() => !status().syncing);
  server.push(closed, 7, 'SECRET');
  server.push({ id: 77, name: 'Sam', messages: [] }, 8, 'Hello');
  const rows = () =>
    store
      .all<{ data: string }>('SELECT data FROM messages ORDER BY id')
      .map((r) => JSON.parse(r.data))
      .map((m) => [m.text, !!m.edited, m.versions.map((v: { text: string }) => v.text)]);
  await until(() => rows().length === 3);
  assert.deepEqual(rows(), [
    ['Only reacted to', false, []],
    ['Edited', true, []],
    ['Hello', false, []],
  ]);
  // Telegram hides the mark of some edits. Their text counts.
  const later = { editDate: editDate + 60, editHide: true };
  server.change(server.people[2], item(4, 'Reacted to, then changed', later));
  await until(() => rows()[0][0] !== 'Only reacted to');
  assert.deepEqual(rows()[0], ['Reacted to, then changed', true, ['Only reacted to']]);
});

test('a message whose answer was lost counts as sent, and only once', async (t) => {
  const { server, sessions, account, saved, status } = await telegram(t);
  server.people = people();
  await sessions.connect(account());
  await until(() => saved().length === 6 && !status().syncing);
  server.lose = true;
  const api = new Api(sessions);
  const message = { account: 'demo', chat: '77', text: 'Once', key: randomUUID() };
  const { status: result } = (await api.call('owner', 'messages.send', message)) as { status: string };
  assert.equal(result, 'accepted');
  assert.deepEqual(server.sent, ['Once']);
  await until(() => !status().syncing);
  assert.equal(saved().filter((text) => text === 'Once').length, 1);
});

test('without a connection nothing hangs, and nothing leaves later by itself', async (t) => {
  const { tmp, server, sessions, account, saved, status } = await telegram(t);
  server.people = people();
  await sessions.connect(account());
  await until(() => saved().length === 6 && !status().syncing);
  const api = new Api(sessions);
  const call = (name: string, args: object) => api.call('owner', name, args as Record<string, unknown>);
  const send = (args: object) => call('messages.send', { account: 'demo', key: randomUUID(), ...args });
  const file = path.join(tmp, 'notes.txt');
  fs.writeFileSync(file, 'Notes');
  const attach = async () => ({ chat: '77', upload: await uploadFile(call as never, 'demo', file) });
  const [early, late] = [await attach(), await attach()];
  const cut = assert.rejects(send(early), /did not reach Telegram. Nothing was sent/);
  const back = await server.away();
  await until(() => status().status !== 'connected');
  const nothing = /No connection to Telegram. Nothing was sent/;
  await Promise.all([
    cut,
    assert.rejects(send(late), nothing),
    assert.rejects(send({ chat: '77', text: 'Lost' }), nothing),
    assert.rejects(send({ target: '@example', text: 'Lost' }), nothing),
    assert.rejects(api.messenger.find(account(), '@example'), nothing),
  ]);
  // A short interruption only delays a message.
  const waiting = send({ chat: '77', text: 'Found' }) as Promise<{ status: string }>;
  await back();
  assert.equal((await waiting).status, 'accepted');
  // The network goes away between the file and its message.
  const ready = await attach();
  let again = async () => {};
  (sessions.client(account()) as Telegram).tg.uploadFile = async () => {
    again = await server.away();
    await until(() => status().status !== 'connected');
    return {} as never;
  };
  await assert.rejects(send({ ...ready, text: 'Look' }), nothing);
  await again();
  await until(() => status().status === 'connected');
  await send({ chat: '77', text: 'After all' });
  assert.deepEqual(server.sent, ['Found', 'After all']);
  await server.away();
  await until(() => status().status !== 'connected');
  assert.equal((await sessions.remove(account(), false)).loggedOut, false);
  assert.equal(status().status, 'offline');
});

test('an expired code ends the login with a reason', async (t) => {
  const { app, server, sessions, account } = await telegram(t);
  server.authorized = false;
  server.fail = (method) =>
    method === 'auth.signIn' ? { code: 400, text: 'PHONE_CODE_EXPIRED' } : undefined;
  let asked = 0;
  const ask = async () => String(11111 * ++asked);
  await assert.rejects(
    sessions.connect(account(), { ...app, phone: '+12025550100', ask, show: () => {} }),
    /This login code expired/,
  );
  assert.equal(asked, 1);
});

test('signing in explains a wrong code and asks again', async (t) => {
  const { app, server, sessions, account, status } = await telegram(t);
  server.authorized = false;
  const codes = ['11111', '22222'],
    shown: string[] = [];
  let wrong = true;
  server.fail = (method) => {
    if (method !== 'auth.signIn' || !wrong) return;
    wrong = false;
    return { code: 400, text: 'PHONE_CODE_INVALID' };
  };
  const ask = async (question: string) => {
    shown.push(question);
    return codes.shift()!;
  };
  await sessions.connect(account(), {
    ...app,
    phone: '+12025550100',
    ask,
    show: (text) => shown.push(text),
  });
  assert.equal(status().status, 'connected');
  assert.deepEqual(shown, [
    'Look in the Telegram app on your phone.',
    'One-time login code sent by Telegram: ',
    'Telegram did not accept this code. Try again.',
    'One-time login code sent by Telegram: ',
  ]);
});

const team = () => ({
  id: 500,
  name: 'Team',
  group: 'chat' as const,
  // The last ones are only for Premium, or gone.
  takes: ['🔥', '👍', '😎', '👻'],
  messages: [{ id: 50, at: now - dayMs, text: 'Release tonight', others: ['👍', '🔥'] }],
});
const news = () => ({
  id: 900,
  name: 'News',
  group: 'channel' as const,
  takes: [] as string[],
  messages: [{ id: 90, at: now - dayMs, text: 'Nothing new' }],
});
test('each chat tells which reactions it takes, and what everyone thinks is kept', async (t) => {
  const { server, sessions, account, store, saved, status } = await telegram(t);
  // This one takes every reaction.
  const club = { ...team(), id: 600, name: 'Club', takes: undefined };
  server.people = [...people(), team(), news(), club];
  await sessions.connect(account());
  await until(() => saved().length === 9 && !status().syncing);
  const api = new Api(sessions);
  const taken = (chat: string) => api.call('owner', 'chats.reactions', { account: 'demo', chat });
  const react = (chat: string, message: string, emoji: string) =>
    api.call('owner', 'messages.react', { account: 'demo', chat, message, emoji });
  const here = (id: string) => {
    const { data } = store.one<{ data: string }>('SELECT data FROM messages WHERE id=?', id)!;
    return JSON.parse(data).reactions?.map((r: any) => [r.emoji, r.count, r.actors.map((a: any) => a.id)]);
  };
  // The most used come first, with their color.
  const all = ['👍', '❤️', '🔥', '🤣', '😁', '👎', '🕊️', '❤️‍🔥'];
  assert.deepEqual(await taken('77'), { emojis: all, any: false });
  assert.deepEqual(await taken('-500'), { emojis: ['👍', '🔥'], any: false });
  assert.deepEqual(await taken('-1000000000900'), { emojis: [], any: false });
  assert.deepEqual(await sessions.client(account()).reactions!({ id: '-600', name: 'Club' }), [
    ...['❤', '👍', '👎', '🔥', '😁', '🤣', '🕊', '❤‍🔥'],
  ]);
  // They are tags in the own chat.
  const own = { id: String(me), name: 'Rae' };
  assert.deepEqual(await sessions.client(account()).reactions!(own), []);
  const note = { chat: own, id: '1', at: now, from: 'Rae', mine: true, text: 'A note' };
  await assert.rejects(sessions.client(account()).react!(note, '👍'), /takes no reactions from here/);
  assert.equal(server.calls.filter((c) => c === 'messages.getAvailableReactions').length, 1);

  const start = server.calls.length;
  await react('77', '1', '❤️');
  assert.deepEqual(here('1'), [['❤', 1, ['me']]]);
  const others = [
    ['👍', 1, []],
    ['🔥', 1, []],
  ];
  assert.deepEqual(here('50'), others);
  await react('-500', '50', '👍');
  assert.deepEqual(here('50'), [['👍', 2, ['me']], others[1]]);
  // It was already there.
  await react('-500', '50', '👍');
  await react('-500', '50', '🔥');
  assert.deepEqual(here('50'), [others[0], ['🔥', 2, ['me']]]);
  await react('-500', '50', 'none');
  assert.deepEqual(here('50'), others);
  await assert.rejects(react('-500', '50', '❤️'), /This chat does not take this reaction/);
  // Telegram has no such reaction at all.
  await assert.rejects(react('77', '1', '😂'), /This chat does not take this reaction/);
  assert.deepEqual(server.reacted, [
    [1, '❤'],
    [50, '👍'],
    [50, '👍'],
    [50, '🔥'],
    [50, undefined],
  ]);
  // An answer without the new state.
  server.brief = true;
  await react('77', '1', '👍');
  assert.deepEqual(here('1'), [['👍', 1, ['me']]]);
  await react('77', '1', 'none');
  assert.deepEqual(here('1'), []);
  // What came with the answers counts, so nothing is missing when the next message arrives.
  server.push(server.people[0], 3, 'After all');
  await until(() => saved().includes('After all'));
  assert.deepEqual(
    server.calls.slice(start).filter((c) => c === 'updates.getDifference'),
    [],
  );
  server.people[0].messages = [];
  await assert.rejects(react('77', '1', '👍'), /Telegram no longer has this message/);
  // Another login may not know a chat that the person left.
  const gone = { id: '-1000000000700', name: 'Neighbors', kind: 'supergroup' };
  sessions.m.ingest(account(), { ...note, chat: gone, id: '70' });
  await assert.rejects(react(gone.id, '70', '👍'), /This Telegram login does not know this chat/);
  await assert.rejects(taken(gone.id), /This Telegram login does not know this chat/);
  server.fail = (method) => ({ code: 403, text: 'CHAT_' + method });
  await assert.rejects(react('-500', '50', '👍'), /Telegram does not let you react in this chat/);
  await assert.rejects(taken('-500'), /Telegram does not let you react in this chat/);
});

test('the last reaction chosen stays, and what others do never hides or brings back the own one', async (t) => {
  const { server, sessions, account, store, saved, status } = await telegram(t);
  const room = { ...team(), id: 1000000900, group: 'channel' as const, takes: undefined };
  const item: { id: number; at: number; text: string; others?: string[]; mine?: string } = {
    ...room.messages[0],
    at: now - 3600000,
  };
  server.people = [{ ...room, messages: [item] }];
  await sessions.connect(account());
  await until(() => saved().length === 1 && !status().syncing);
  const api = new Api(sessions);
  const { chat } = store.one<{ chat: string }>('SELECT chat FROM messages')!;
  const react = (emoji: string) =>
    api.call('owner', 'messages.react', { account: 'demo', chat, message: '50', emoji });
  const own = () => {
    const { data } = store.one<{ data: string }>('SELECT data FROM messages')!;
    const mine = JSON.parse(data).reactions.filter((r: any) => r.actors.some((a: any) => a.id === 'me'));
    return mine.map((r: any) => r.emoji + r.count);
  };
  await react('👍');
  server.opine(server.people[0], item, '👍');
  await until(() => own()[0] !== '👍2');
  assert.deepEqual(own(), ['👍3']);
  // The second one only leaves after the answer to the first.
  server.hold = 'messages.sendReaction';
  const both = Promise.all([react('❤️'), react('none')]);
  await until(() => server.held.length === 1);
  await wait(100);
  assert.deepEqual(server.reacted.at(-1), [50, '❤']);
  server.hold = undefined;
  server.held.pop()!();
  await both;
  assert.deepEqual([server.reacted.at(-1), own()], [[50, undefined], []]);
  // A page of the history that was asked for before tells an older state.
  delete item.others;
  await react('👍');
  const again = async (hold?: string) => {
    server.hold = hold;
    await sessions.stop(account(), false);
    await sessions.connect(account());
  };
  await again('messages.getHistory');
  await until(() => server.held.length === 1);
  server.brief = true;
  await react('none');
  server.hold = undefined;
  server.held.pop()!();
  await until(() => !status().syncing);
  assert.deepEqual(own(), []);
  // Everything that left while nobody was connected leaves here too.
  await react('🔥');
  delete item.mine;
  await again();
  await until(() => !status().syncing && !own().length);
});

test('a reaction that Telegram does not confirm may be tried again', async (t) => {
  const { server, sessions, account, store, saved, status } = await telegram(t);
  server.people = [...people(), team()];
  await sessions.connect(account());
  await until(() => saved().length === 7 && !status().syncing);
  const api = new Api(sessions);
  const react = (emoji = '👍') =>
    api.call('owner', 'messages.react', { account: 'demo', chat: '-500', message: '50', emoji });
  server.hold = 'messages.sendReaction';
  await assert.rejects(react(), /Nobody confirmed this reaction. Try again/);
  server.hold = undefined;
  assert.deepEqual(await react(), { chat: '-500', message: '50', emoji: '👍' });
  // It counts once Telegram takes it, although nobody answers what comes next.
  server.fail = (method) =>
    method.endsWith('getMessages') ? { code: 420, text: 'FLOOD_WAIT_30' } : undefined;
  assert.deepEqual(await react('🔥'), { chat: '-500', message: '50', emoji: '🔥' });
  const own = () => {
    const { data } = store.one<{ data: string }>("SELECT data FROM messages WHERE id='50'")!;
    return JSON.parse(data).reactions.find((r: any) => r.actors.some((a: any) => a.id === 'me')).emoji;
  };
  await until(() => own() === '🔥');
  server.fail = () => undefined;
  await server.away();
  await until(() => status().status !== 'connected');
  await assert.rejects(react(), /No connection to Telegram. Nothing was sent/);
  await assert.rejects(
    api.call('owner', 'chats.reactions', { account: 'demo', chat: '-500' }),
    /No connection to Telegram/,
  );
});

test('a refused message tells why and one that deletes itself still counts as sent', async (t) => {
  const { server, sessions, account, saved, status } = await telegram(t);
  server.people = people();
  await sessions.connect(account());
  await until(() => saved().length === 6 && !status().syncing);
  const api = new Api(sessions);
  const send = (text: string, key: string = randomUUID()) =>
    api.call('owner', 'messages.send', { account: 'demo', chat: '77', text, key }) as Promise<{
      status: string;
    }>;
  server.fail = (method) =>
    method === 'messages.sendMessage' ? { code: 400, text: 'USER_IS_BLOCKED' } : undefined;
  const key = randomUUID();
  await assert.rejects(send('Blocked', key), /This person blocked you/);
  const receipt = await api.call('owner', 'messages.status', { account: 'demo', key });
  assert.deepEqual(receipt, { status: 'refused', chat: '77', error: 'This person blocked you.' });
  server.fail = () => undefined;
  server.ttl = 86400;
  assert.equal((await send('Gone tomorrow')).status, 'accepted');
  server.ttl = undefined;
  assert.equal((await send('Stays')).status, 'accepted');
  assert.deepEqual(server.sent, ['Blocked', 'Gone tomorrow', 'Stays']);
  assert.deepEqual(saved().slice(6), ['Stays']);
});
