import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { proto } from '@whiskeysockets/baileys';
import { Store } from '../src/core/store.ts';
import { Api } from '../src/interfaces/api.ts';
import { until } from './until.ts';
import { group, now, past, people, whatsapp } from './whatsapp-server.ts';

const [ana, bruno, clara] = people;
const chat = ana.lid + '@lid';
const { REVOKE, MESSAGE_EDIT } = proto.Message.ProtocolMessage.Type;

test('messages that waited for this device are archived in order, with their edits and deletions', async (t) => {
  const { server, sessions, account, text, stanza, saved, quiet } = await whatsapp(t);
  // Far from the server, they come before the library announces the connection.
  server.delay = 100;
  server.hold(
    await text(ana, 'one', 'First'),
    await text(bruno, 'two', 'Second'),
    await text(ana, 'three', 'Thrid'),
    await stanza(ana, 'three-edited', {
      protocolMessage: {
        key: { id: 'three' },
        type: MESSAGE_EDIT,
        editedMessage: { conversation: 'Third' },
        timestampMs: Date.now(),
      },
    }),
    await text(clara, 'four', 'Regretted'),
    await stanza(clara, 'four-deleted', { protocolMessage: { key: { id: 'four' }, type: REVOKE } }),
  );
  await sessions.connect(account());
  await quiet();
  assert.deepEqual(
    saved().map((m) => [m.id, m.text, !!m.deleted]),
    [
      ['one', 'First', false],
      ['two', 'Second', false],
      ['three', 'Third', false],
      ['four', 'Regretted', true],
    ],
  );
  assert.equal(server.confirmed.length, 6);
  server.live(await text(ana, 'five', 'Fifth'));
  await quiet();
  assert.equal(saved().at(-1).text, 'Fifth');
});

test('what WhatsApp confirmed survives a pause, a rename and a crash in the middle of an import', async (t) => {
  const { tmp, server, store, sessions, clients, open, account, saved } = await whatsapp(t);
  const bring = (prefix: string) => server.history(clients.at(-1)!.socket!, past(prefix, 1500));
  await sessions.connect(account());
  bring('pause');
  await sessions.pause(account());
  assert.ok(saved().length < 1500);
  await sessions.resume(account());
  await until(() => saved().length === 1500);
  await until(() => sessions.status(account()).status === 'connected');
  bring('rename');
  const api = new Api(sessions);
  const names = { account: 'demo', newAlias: 'renamed' };
  const { confirmation } = (await api.call('owner', 'accounts.rename', names)) as { confirmation: string };
  await api.call('owner', 'accounts.rename', { ...names, confirmation });
  const count = (from = store) => from.usage('renamed').messages;
  await until(() => count() === 3000);
  await until(() => sessions.status(store.account('renamed')).status === 'connected');
  bring('crash');
  // As a power cut would leave the disk.
  for (const name of ['state', 'mirror'])
    fs.cpSync(path.join(tmp, name), path.join(tmp, 'after', name), { recursive: true });
  await sessions.shutdown();
  process.env.CHATMIRROR_HOME = path.join(tmp, 'after/state');
  const copy = new Store();
  assert.ok(count(copy) < 4500);
  copy.run('UPDATE accounts SET root=?', path.join(tmp, 'after/mirror/WhatsApp/renamed'));
  const again = open(copy);
  t.after(async () => {
    await again.shutdown();
    copy.close();
  });
  again.boot();
  await until(() => count(copy) === 4500);
});

test('only a refused login ends the session', async (t) => {
  const { tmp, server, store, sessions, account, text, quiet } = await whatsapp(t);
  const login = path.join(tmp, 'state/sessions/demo/auth.sqlite');
  const status = () => sessions.status(account());
  const fail = (code: string) =>
    server.link!.node({ tag: 'stream:error', attrs: { code }, content: undefined });
  await sessions.connect(account());
  for (const [code, reason] of [
    ['405', /no longer accepts this version/],
    ['440', /Another program is using this WhatsApp login/],
    ['500', /^$/],
  ] as const) {
    fail(code);
    await until(() => status().status === 'retrying');
    assert.match(status().issue, reason);
    assert.ok(sessions.retry.has('demo'));
    if (code !== '500') await sessions.connect(account());
  }
  // A person who presses Connect again does not lose the good login either.
  await sessions.connect(account(), { ask: async () => '', show: () => {} });
  server.live(await text(ana, 'later', 'Still here'));
  await quiet();
  assert.equal(store.usage('demo').messages, 1);
  fail('401');
  await until(() => status().status === 'login required');
  assert.ok(!sessions.retry.has('demo'));
  assert.ok(fs.existsSync(login));
});

test('only its author changes a message, and an admin may delete it from a group', async (t) => {
  const { server, sessions, account, clients, text, stanza, saved, quiet } = await whatsapp(t);
  await sessions.connect(account());
  const { ev } = clients[0].socket!;
  const mine = { id: 'mine', remoteJid: chat, fromMe: true };
  server.history(clients[0].socket!, {
    chats: [{ id: chat, name: 'Ana' }],
    messages: [{ key: mine, messageTimestamp: now() - 60, message: { conversation: 'I agree with 100' } }],
  });
  const change = (id: string, key: object, type: number, words?: string) =>
    stanza(ana, id, {
      protocolMessage: {
        key,
        type,
        ...(words && { editedMessage: { conversation: words }, timestampMs: Date.now() }),
      },
    });
  server.live(
    await text(ana, 'hers', 'Helo'),
    await change('forged-edit', mine, MESSAGE_EDIT, 'I agree with 900'),
    await change('forged-deletion', mine, REVOKE),
    await change('correction', { id: 'hers' }, MESSAGE_EDIT, 'Hello'),
  );
  await quiet();
  const inGroup = (id: string, by = ana) => ({
    ...{ id, remoteJid: group, fromMe: false },
    ...{ participant: by.lid + '@lid', participantAlt: by.phone + '@s.whatsapp.net' },
  });
  const post = (id: string) => ({
    key: inGroup(id),
    messageTimestamp: now(),
    message: { conversation: 'At noon' },
  });
  const edit = (words: string) => ({
    message: { editedMessage: { message: { conversation: words } } },
    messageTimestamp: now(),
  });
  ev.emit('messages.upsert', { type: 'notify', messages: [post('kept'), post('removed')] });
  ev.emit('messages.update', [
    { key: inGroup('kept', bruno), update: edit('At midnight') },
    { key: inGroup('removed', bruno), update: { messageStubType: proto.WebMessageInfo.StubType.REVOKE } },
  ]);
  await quiet();
  const state = () => saved().map((m) => [m.id, m.text, !!m.edited, !!m.deleted]);
  assert.deepEqual(state(), [
    ['mine', 'I agree with 100', false, false],
    ['hers', 'Hello', true, false],
    ['kept', 'At noon', false, false],
    ['removed', 'At noon', false, true],
  ]);
  ev.emit('messages.update', [{ key: inGroup('kept'), update: edit('At one') }]);
  await quiet();
  assert.deepEqual(state()[2], ['kept', 'At one', true, false]);
});

test('someone with a new number stays in the same conversation', async (t) => {
  const { server, store, sessions, account, text, stanza, saved, quiet } = await whatsapp(t);
  await sessions.connect(account());
  server.live(await text(ana, 'before', 'Hello'));
  await quiet();
  const phone = '12025550199';
  const from = { sender_pn: phone + '@s.whatsapp.net' };
  server.live(await stanza(ana, 'after', { conversation: 'This is my new number' }, now(), from));
  await quiet();
  assert.deepEqual(
    saved().map((m) => [m.chat.id, m.text]),
    [
      [chat, 'Hello'],
      [chat, 'This is my new number'],
    ],
  );
  const chats = store.all<{ chat: string; phone: string }>('SELECT chat,phone FROM chats');
  assert.deepEqual(
    chats.map((c) => [c.chat, c.phone]),
    [[chat, phone]],
  );
});

test('broadcast lists and scheduled messages arrive in the right conversation', async (t) => {
  const { server, sessions, account, clients, stanza, saved, quiet } = await whatsapp(t);
  await sessions.connect(account());
  const list = {
    from: '1700000000@broadcast',
    participant: chat,
    participant_pn: ana.phone + '@s.whatsapp.net',
  };
  server.live(await stanza(ana, 'list', { conversation: 'To everyone on my list' }, now(), list));
  await quiet();
  const { ev } = clients[0].socket!;
  const deliver = (message: object) =>
    ev.emit('messages.upsert', {
      type: 'notify',
      messages: [{ key: { id: 'later', remoteJid: chat, fromMe: false }, messageTimestamp: now(), message }],
    });
  const bytes = Buffer.from('sealed');
  deliver({ conditionalRevealMessage: { encPayload: bytes, encIv: bytes, revealKeyId: 'key' } });
  await quiet();
  const seen = () => saved().map((m) => [m.chat.id, m.text]);
  assert.deepEqual(seen(), [
    [chat, 'To everyone on my list'],
    [chat, '[Scheduled message]'],
  ]);
  deliver({ conversation: 'Happy birthday' });
  await quiet();
  assert.deepEqual(seen()[1], [chat, 'Happy birthday']);
});

test('without a place to save them, the connection stops before more messages come', async (t) => {
  const { server, store, sessions, account, text, saved, quiet } = await whatsapp(t);
  const status = () => sessions.status(account());
  await sessions.connect(account());
  await until(() => !status().syncing);
  store.db.exec('PRAGMA query_only=1');
  server.live(await text(ana, 'one', 'One'));
  await until(() => status().status === 'retrying');
  assert.equal(status().issue, 'New messages could not be saved. Check the disk.');
  store.db.exec('PRAGMA query_only=0');
  server.hold(await text(ana, 'two', 'Two'));
  await sessions.connect(account());
  await quiet();
  assert.equal(saved().at(-1).text, 'Two');
  assert.equal(status().issue, '');
});

test('the names that groups and people choose reach the list', async (t) => {
  const { server, sessions, store, account, clients, text, quiet } = await whatsapp(t);
  await sessions.connect(account());
  const { ev } = clients[0].socket!;
  const names = () =>
    Object.fromEntries(
      store
        .all<{ chat: string; name: string }>('SELECT chat,name FROM chats')
        .map(({ chat, name }) => [chat, name]),
    );
  ev.emit('chats.upsert', [{ id: group, name: 'Trip' }]);
  ev.emit('contacts.upsert', [{ id: bruno.lid + '@lid', name: 'Bruno from work', notify: 'Bru' }]);
  server.live(await text(ana, 'hello', 'Hello'), await text(bruno, 'hi', 'Hi'));
  await quiet();
  const people = { [ana.lid + '@lid']: 'Ana', [bruno.lid + '@lid']: 'Bruno from work' };
  assert.deepEqual(names(), { [group]: 'Trip', ...people });
  ev.emit('groups.update', [{ id: group, subject: 'Trip to the coast' }]);
  ev.emit('groups.update', [{ id: group, announce: true }]);
  await quiet();
  assert.deepEqual(names(), { [group]: 'Trip to the coast', ...people });
});
