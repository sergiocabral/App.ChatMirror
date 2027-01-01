import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { setProfile } from '../src/core/access.ts';
import { socketPath } from '../src/core/disk.ts';
import { dayMs, PublicError, Uncertain } from '../src/core/model.ts';
import { actions, type Api } from '../src/interfaces/api.ts';
import { uploadFile } from '../src/interfaces/cli.ts';
import { listen, rpc } from '../src/interfaces/ipc.ts';
import { Activity } from '../src/modules/activity.ts';
import { FolderMissing } from '../src/modules/mirror.ts';
import { ImapServer } from './imap-fixture.ts';
import { until } from './until.ts';
import { fixture, panel, unused } from './web-fixture.ts';

const cmd = path.resolve('bin/chatmirror');
const everything = ['read', 'download', 'send', 'sync', 'manage', 'cleanup'] as const;
type Listed = ReturnType<Activity['list']>;
const list = async (api: Api, question = {}) =>
  (await api.call('owner', 'activity.list', { limit: 100, ...question })) as Listed;
// One line as a person reads it.
const say = ({ who, by, what, times, account, chat, detail }: Listed['rows'][number]) =>
  [who, by, what, times > 1 && times + ' times', chat && 'label' in chat ? chat.label : account, detail]
    .filter(Boolean)
    .join(' · ');
const told = async (api: Api, question = {}) => (await list(api, question)).rows.map(say);
// What the table holds, whatever the list shows of it.
const stored = (api: Api) => JSON.stringify(api.sessions.s.all('SELECT * FROM activity'));
async function service(t: TestContext) {
  const all = await fixture(t);
  const server = await listen(() => all.api);
  t.after(() => void server.close());
  return all;
}

test('every way in tells a person from an AI, whatever a program says about itself', async (t) => {
  const { api, start } = await service(t);
  setProfile('laptop', { accounts: ['studio'], chats: {}, permissions: ['read'] });
  const { call } = await panel(await start());
  const room = { account: 'studio', chat: 'room-1' };
  await call('messages.page', room);
  await api.call('owner', 'messages.list', room, { via: 'terminal' });
  await rpc('owner')('messages.list', room);
  await rpc('laptop')('messages.list', room);
  // The program that an MCP server serves tells its own name.
  for (const args of [['mcp'], ['gateway', 'laptop']]) {
    const client = new Client({ name: 'some assistant', version: '1.0' });
    const env = { ...process.env, SSH_ORIGINAL_COMMAND: 'chatmirror mcp' } as Record<string, string>;
    await client.connect(new StdioClientTransport({ command: cmd, args, env }));
    const { tools } = await client.listTools();
    assert.equal(
      tools.some((tool) => tool.name === 'activity_list'),
      args[0] === 'mcp',
    );
    await client.callTool({ name: 'messages_list', arguments: room });
    await client.close();
  }
  const read = (who: string, by: string) => `${who} · ${by} · Read a conversation · Alex Kim`;
  const persons = [read('person', 'page'), read('person', 'terminal')];
  const programs = [
    read('ai', 'MCP some assistant'),
    read('ai', 'MCP some assistant · SSH laptop'),
    read('ai', 'SSH laptop'),
    read('ai', 'command'),
  ];
  assert.deepEqual((await told(api, { who: 'person' })).sort(), persons);
  assert.deepEqual((await told(api, { who: 'ai' })).sort(), programs);
  assert.equal((await told(api)).length, 6);
  // Somebody writes to the socket by hand.
  const by = { via: 'page', door: { via: 'page' }, who: 'person', client: 'page' };
  for (const claim of [by, { mcp: 'page', ...by }, { profile: 'page' }]) {
    const socket = net.connect(socketPath());
    socket.write(JSON.stringify({ profile: 'owner', op: 'messages.list', args: room, ...claim }) + '\n');
    await once(socket.resume(), 'end');
  }
  assert.deepEqual((await told(api, { who: 'person' })).sort(), persons);
  const ai = await told(api, { who: 'ai' });
  assert.ok(ai.includes('ai · command · Read a conversation · 2 times · Alex Kim'));
  assert.ok(ai.includes('ai · MCP page · Read a conversation · Alex Kim'));
  assert.equal(ai.filter((line) => /SSH unknown · Did not read a conversation/.test(line)).length, 1);
});
test('every operation leaves a line or is known to leave none', async (t) => {
  const { api, store } = await fixture(t);
  const times = () => store.one<{ n: number | null }>('SELECT sum(times) AS n FROM activity')!.n ?? 0;
  const none: string[] = [];
  for (const op of Object.keys(actions)) {
    const before = times();
    const refuse = () => {
      throw new PublicError('No.');
    };
    await assert.rejects(api.activity.record({ via: 'command' }, 'owner', op, {}, refuse), /No\./);
    if (times() === before) none.push(op);
  }
  // They ask for a state or show what a next step would do.
  assert.deepEqual(none.sort(), [
    'accounts.list',
    'activity.list',
    'chats.reactions',
    'cleanup.preview',
    'messages.status',
  ]);
  // The page has some of its own. Whoever adds another one decides here whether it leaves a line.
  const page = fs.readFileSync('src/web/server.ts', 'utf8').matchAll(/case '(\w+\.\w+)'/g);
  const lines = ['media.ticket', 'messages.page', 'pair.begin', 'profiles.drop', 'profiles.save', 'web.stop'];
  const steps = ['chats.names', 'chats.news', 'pair.answer', 'pair.cancel', 'pair.poll', 'profiles.list'];
  assert.deepEqual(
    Array.from(page, ([, op]) => op).sort(),
    [...lines, ...steps, 'recipient.find', 'web.status'].sort(),
  );
});
test('an action is one line that tells how it ended', async (t) => {
  const { api, store, sessions, hooks } = await fixture(t);
  const send = (text: string, more = {}) =>
    api.call('owner', 'messages.send', { account: 'studio', chat: 'room-1', text, key: text, ...more });
  await send('hello');
  const sent = 'ai · command · Sent a message · Alex Kim';
  // The same request again sends nothing, so it says nothing.
  await send('hello');
  assert.deepEqual(await told(api), [sent]);
  const no = 'ai · command · Did not send a message · ';
  await assert.rejects(send('other', { key: 'hello' }), /already used/);
  await assert.rejects(send('refused'), /does not accept/);
  await assert.rejects(send('refused', { key: 'again' }), /does not accept/);
  await assert.rejects(send('uncertain'), /uncertain/);
  assert.deepEqual(await told(api), [
    'ai · command · Tried to send a message · Alex Kim · The provider did not confirm it',
    no + '2 times · Alex Kim · This person does not accept messages.',
    no + 'Alex Kim · Operation key already used for different content.',
    sent,
  ]);
  // The chat of a new person is only known at the end, also if it keeps no copy here.
  const nina = { chat: undefined, target: '+12025550150' };
  await send('temporary', nina);
  assert.deepEqual((await list(api)).rows[0].chat, { id: 'room-nina' });
  await send('first', nina);
  assert.equal((await told(api))[0], 'ai · command · Sent a message · Nina Park');

  // The provider answers late, and then the line tells it.
  const client = sessions.client(store.account('studio')),
    { send: deliver } = client;
  for (const [id, reason] of [['late'], ['lost', 'This person does not accept messages.']]) {
    client.send = async (data) => {
      const at = Date.now();
      throw new Uncertain({ id, at, chat: data.chat, text: data.text, from: 'Me', mine: true });
    };
    await assert.rejects(send(id), /uncertain/);
    assert.match(
      (await told(api))[0],
      /Tried to send a message · Alex Kim · The provider did not confirm it/,
    );
    hooks.studio!.outcome(id, reason);
    assert.equal((await told(api))[0], reason ? no + 'Alex Kim · ' + reason : sent);
  }

  // What stopped before the message left is not about the one that leaves later, also with the same key.
  const { resolve } = client;
  client.send = deliver;
  client.resolve = async () => {
    throw Error('Lost provider connection');
  };
  await assert.rejects(send('second try', nina), /Lost provider/);
  client.resolve = resolve;
  await send('second try', nina);
  assert.deepEqual((await told(api)).slice(0, 2), [
    'ai · command · Sent a message · Nina Park',
    no + 'studio · Operation failed. Check connection, permissions and inputs.',
  ]);
  const began = 'ai · command · Started to send a message · Alex Kim · ',
    unknown = began + 'There is no record of how it ended';
  const cut = { account: 'studio', chat: 'room-1', key: 'cut' };
  void api.activity.record({ via: 'command' }, 'owner', 'messages.send', cut, () => new Promise(() => {}));
  await send('cut');
  assert.deepEqual(new Activity(store).list({ limit: 2 }).rows.map(say), [sent, unknown]);

  // It begins before the end is known, and whoever starts after an interruption still sees it.
  const gate = Promise.withResolvers<void>();
  client.send = async (data) => {
    await gate.promise;
    return deliver.call(client, data);
  };
  const leaving = send('slow');
  await until(async () => (await told(api))[0] === began + 'In progress');
  const [line] = new Activity(store).list({ limit: 1 }).rows;
  assert.equal(say(line), unknown);
  assert.deepEqual([line.outcome, line.who], ['interrupted', 'ai']);
  gate.resolve();
  await leaving;
  assert.equal((await told(api))[0], sent);

  // An answer that came late stays in the log after the account and its receipts left.
  client.send = async ({ chat, text }) => {
    throw new Uncertain({ id: text, at: Date.now(), chat, text, from: 'Me', mine: true });
  };
  for (const id of ['taken', 'denied', 'silent']) await assert.rejects(send(id), /uncertain/);
  hooks.studio!.outcome('taken');
  hooks.studio!.outcome('denied', 'This person does not accept messages.');
  await api.call('owner', 'accounts.remove', { account: 'studio', keep: 'files', confirm: 'studio' });
  assert.equal(store.one('SELECT 1 FROM requests'), undefined);
  assert.deepEqual((await told(api)).slice(1, 4), [
    'ai · command · Tried to send a message · studio · The provider did not confirm it',
    no + 'studio · This person does not accept messages.',
    'ai · command · Sent a message · studio',
  ]);
});
test('what may already be done is not told as something that was not', async (t) => {
  const { api, sessions, store } = await fixture(t);
  const call = (op: string, args: object) => api.call('owner', op, args) as Promise<any>;
  const confirmed = async (op: string, args: object) =>
    call(op, { ...args, confirmation: (await call(op, args)).confirmation });
  const last = async () => (await told(api))[0];
  const tried = (what: string, where: string, reason: string) =>
    `ai · command · Tried to ${what} · ${where} · ${reason}`;
  const mail = await new ImapServer().listen(t);
  for (const subject of ['First', 'Second']) mail.deliver({ subject });
  const pair = { ...mail.login, ask: async () => '', show: () => {} };
  await sessions.connect(store.add('mail', 'email', undefined, 0, 0), pair);
  const inbox = { account: 'mail', chat: 'ana@example.com' };
  await until(
    () => store.one<{ n: number }>("SELECT count(*) n FROM messages WHERE account='mail'")!.n === 2,
  );
  // It stops before anything leaves the inbox.
  mail.hasTrash = false;
  await assert.rejects(confirmed('messages.delete', inbox), /no Trash/);
  const refused = 'ai · command · Did not delete emails · ana@example.com · ';
  assert.equal(await last(), refused + 'This server has no Trash. Nothing was deleted.');
  mail.hasTrash = true;
  mail.unlisted.add(1);
  const again = 'The deletion was interrupted. Preview and confirm again to finish it.';
  await assert.rejects(confirmed('messages.delete', inbox), /interrupted/);
  assert.equal(await last(), tried('delete emails', 'ana@example.com', again));
  mail.unlisted.clear();

  // The index is ready, and then the files cannot follow it.
  const missing = new FolderMissing();
  const flush = t.mock.method(sessions.m, 'flush', () => {
    throw missing;
  });
  await assert.rejects(confirmed('messages.delete', inbox), /folder/);
  assert.equal(mail.trash.length, 2);
  assert.equal(await last(), tried('delete emails', 'ana@example.com', missing.message));
  flush.mock.restore();
  t.mock.method(sessions.m, 'flushAll', async () => {
    throw missing;
  });
  const [plan] = await call('cleanup.preview', { account: 'studio', olderThan: '1d', part: 'all' });
  await assert.rejects(
    call('cleanup.confirm', { account: 'studio', confirmation: plan.confirmation }),
    /folder/,
  );
  assert.equal(store.one("SELECT 1 FROM messages WHERE account='studio'"), undefined);
  assert.equal(await last(), tried('delete old content from the archive', 'studio', missing.message));
  const maya = { account: 'weekend', chat: 'room-3' };
  await call('chats.keep', { ...maya, keep: 'text' });
  await assert.rejects(confirmed('attachments.release', maya), /folder/);
  assert.equal(await last(), tried('delete local files', 'Maya Chen', missing.message));
  await assert.rejects(
    call('accounts.remove', { account: 'work', keep: 'files', confirm: 'work' }),
    /folder/,
  );
  assert.equal(sessions.clients.get('work'), undefined);
  assert.equal(await last(), tried('remove an account', 'work', missing.message));
  // A reaction that nobody confirmed may have arrived.
  const client = sessions.client(store.account('personal'));
  client.react = async () => {
    throw Error('Lost provider connection');
  };
  const reaction = { account: 'personal', chat: 'room-1', message: 'm0', emoji: '🔥' };
  await assert.rejects(call('messages.react', reaction), /Nobody confirmed/);
  assert.equal(
    await last(),
    tried('react to a message', 'Alex Kim', 'Nobody confirmed this reaction. Try again.'),
  );
  // Nobody knows where a failure without an explanation stopped.
  t.mock.method(sessions, 'configure', () => {
    throw Object.assign(Error('write'), { code: 'ENOSPC' });
  });
  await assert.rejects(call('accounts.configure', { account: 'studio', quota: 0 }));
  assert.equal(
    await last(),
    tried('set the space limit of an account', 'studio', 'Disk full. Free space and resume.'),
  );
});
test('a preview leaves no line, and what was confirmed tells how much it was', async (t) => {
  const { api, sessions, store } = await fixture(t);
  const call = (op: string, args: object) => api.call('owner', op, args) as Promise<any>;
  const studio = { account: 'studio' };
  const twice = async (op: string, args: object) => {
    const before = stored(api);
    const { confirmation } = await call(op, args);
    assert.ok(confirmation, op);
    assert.equal(stored(api), before, op);
    return call(op, { ...args, confirmation });
  };
  await call('chats.keep', { ...studio, chat: 'room-3', keep: 'text' });
  await twice('attachments.release', { ...studio, chat: 'room-3' });
  await twice('chats.keep', { ...studio, kind: 'group', keep: 'nothing' });
  await call('chats.keep', { ...studio, kind: 'group', keep: 'default' });
  await call('chats.keep', { ...studio, chat: ['room-1', 'room-2'], keep: 'default' });
  const [plan] = await call('cleanup.preview', { account: '*', olderThan: '1d', part: 'text' });
  await call('cleanup.confirm', { account: plan.account, confirmation: plan.confirmation });
  await twice('accounts.rename', { ...studio, newAlias: 'atelier' });
  await until(() => sessions.clients.get('atelier')?.ready);
  const line = (what: string, where: string, fact: string) => `ai · command · ${what} · ${where} · ${fact}`;
  // A rename takes the lines of the account along.
  assert.deepEqual(await told(api), [
    line('Renamed an account', 'atelier', 'studio → atelier'),
    line('Deleted old content from the archive', plan.account, `The text of ${plan.messages} messages`),
    line('Chose what to keep', 'atelier', '2 chats: like its type'),
    line('Chose what to keep', 'atelier', 'Groups: everything'),
    line('Chose what to keep', 'atelier', 'Groups: nothing'),
    line('Deleted local files', 'Maya Chen', '1 file'),
    line('Chose what to keep', 'Maya Chen', 'Text only'),
  ]);
  assert.equal(plan.account, 'personal');
  // Nobody asks twice for what is refused at once.
  await assert.rejects(call('messages.delete', { account: 'work', olderThan: '1d' }), /Only email/);
  assert.match((await told(api))[0], /Did not delete emails · work · Only email accounts/);

  // The lines outlive what they are about, and a line without a name keeps the address.
  await call('accounts.remove', { account: 'atelier', keep: 'files', confirm: 'atelier' });
  await call('accounts.add', { account: 'spare', provider: 'telegram' });
  await call('accounts.remove', { account: 'spare', keep: 'offline', confirm: 'spare' });
  assert.equal(store.accounts().length, 4);
  const { rows } = await list(api, { limit: 3 });
  assert.deepEqual(rows.map(say), [
    line('Removed an account', 'spare', 'Its messages and files stay here'),
    line('Added an account', 'spare', 'Telegram'),
    line('Removed an account', 'atelier', 'Its files stay on the disk'),
  ]);
  const [gone] = (await list(api, { account: 'atelier' })).rows.slice(-1);
  assert.deepEqual(gone.chat, { id: 'room-3' });
});
test('the readings of an hour are one line for each conversation', async (t) => {
  const { api, start, hooks, store } = await service(t);
  const { call } = await panel(await start());
  const begun = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: begun });
  const minutes = (n: number) => t.mock.timers.tick(n * 60000);
  const ai = rpc('owner');
  const read = (chat: string, more = {}) => ai('messages.list', { account: 'studio', chat, ...more });
  await read('room-3');
  minutes(10);
  await read('room-1');
  await read('room-3');
  // The rest of the same conversation is not another reading.
  await read('room-3', { offset: 30 });
  minutes(40);
  await read('room-3');
  const line = (what: string, where: string) => `ai · command · ${what} · ${where}`;
  const first = [line('Read a conversation · 3 times', 'Maya Chen'), line('Read a conversation', 'Alex Kim')];
  assert.deepEqual(await told(api), first);
  const [{ at, since }] = (await list(api)).rows;
  assert.deepEqual([since, at], [begun, begun + 50 * 60000]);
  // An hour after the first one, another line begins.
  minutes(11);
  await read('room-3');
  assert.deepEqual(await told(api), [line('Read a conversation', 'Maya Chen'), ...first]);

  // For a person only the time moves, because the page asks again for every stretch.
  const room = { account: 'studio', chat: 'room-3' };
  const { mark, reading, rows } = await call('messages.page', room);
  const opened = Date.now();
  minutes(5);
  await call('messages.page', { ...room, older: rows.at(-1).id });
  const [mine] = (await list(api, { who: 'person' })).rows;
  assert.equal(say(mine), 'person · page · Read a conversation · Maya Chen');
  assert.deepEqual([mine.since, mine.at, mine.times], [opened, Date.now(), 1]);
  // An open page looks for news by itself, also when there are some, and shows the photos that it has.
  const before = stored(api);
  minutes(1);
  await call('messages.page', { ...room, reading, known: mark });
  await hooks.studio!.receive({
    ...{ id: 'news', chat: { id: 'room-3', name: 'Maya Chen' }, at: Date.now() },
    ...{ text: 'Are you there?', from: 'Maya', mine: false },
  });
  for (const known of [mark, undefined])
    assert.ok((await call('messages.page', { ...room, reading, known })).rows.length);
  await call('media.ticket', { ...room, message: 'm53', download: false, reading });
  for (const op of ['chats.browse', 'chats.usage']) await call(op, { account: 'studio' });
  for (const op of ['overview', 'web.status', 'profiles.list', 'activity.list']) await call(op);
  assert.equal(stored(api), before);
  // Nobody read a conversation without messages.
  hooks.studio!.contacts([{ id: 'quiet', name: 'Quiet Person' }]);
  await call('messages.page', { account: 'studio', chat: 'quiet' });
  await read('quiet');
  assert.equal(stored(api), before);

  await call('media.ticket', { ...room, message: 'm53', download: true });
  await call('messages.search', { account: 'studio', text: 'needle' });
  await ai('messages.search', { account: 'studio', chat: 'room-3', text: 'needle' });
  await ai('attachments.download', { ...room, message: 'm53' });
  for (const op of ['chats.list', 'chats.browse', 'chats.usage', 'chats.map'])
    await ai(op, { account: 'studio' });
  assert.deepEqual((await told(api, { only: 'readings' })).slice(0, 5), [
    line('Listed conversations · 4 times', 'studio'),
    line('Downloaded a file', 'Maya Chen'),
    line('Searched messages', 'Maya Chen'),
    'person · page · Searched messages · studio',
    'person · page · Downloaded a file · Maya Chen',
  ]);
  assert.deepEqual(await told(api, { only: 'actions' }), []);

  // In parts, and each line once.
  const all = (await list(api)).rows.map((r) => r.id);
  const parts: number[] = [];
  let before_: string | undefined;
  do {
    const part = await list(api, { limit: 2, before: before_ });
    parts.push(...part.rows.map((r) => r.id));
    before_ = part.next ?? undefined;
  } while (before_);
  assert.deepEqual(parts, all);
  await assert.rejects(list(api, { before: '1 OR 1=1' }), /next value/);

  // A line leaves a year after its last time.
  const count = () => store.one<{ n: number }>('SELECT count(*) n FROM activity')!.n;
  t.mock.timers.tick(365 * dayMs - 60000);
  api.activity.expire();
  assert.equal(count(), 6);
  minutes(2);
  api.activity.expire();
  assert.equal(count(), 0);
});
test('the page shows nothing of a conversation without a line', async (t) => {
  const { api, web, sessions, start, hooks, store, png } = await fixture(t);
  let { call, post } = await panel(await start());
  // What a request answers and how many lines it leaves, each one far from the ones before.
  const count = () => store.one<{ n: number }>('SELECT count(*) n FROM activity')!.n;
  const ask = async (op: string, args: object) => {
    store.run('UPDATE activity SET at=at-7200000,since=since-7200000');
    const before = count(),
      answer = await call(op, { account: 'studio', chat: 'room-3', ...args });
    return { ...answer, lines: count() - before };
  };
  const page = (args = {}) => ask('messages.page', args);
  const ticket = (args = {}) => ask('media.ticket', { message: 'm53', download: false, ...args });
  // Nobody opened this one, whatever the request says.
  assert.equal((await page({ known: 'x', reading: 'x' })).lines, 1);
  assert.equal((await ticket()).lines, 1);
  // From there on, the page asks for the rest by itself. It is no excuse to look at another one.
  const { mark, reading, rows } = await page();
  for (const at of [{ since: 0 }, { older: rows.at(-1).id }, { known: mark }])
    assert.equal((await page({ ...at, reading })).lines, 0);
  assert.equal((await ticket({ reading })).lines, 0);
  for (const other of [{ chat: 'room-1' }, { account: 'weekend' }])
    assert.equal((await page({ ...other, reading })).lines, 1);
  assert.equal((await ticket({ account: 'weekend', reading })).lines, 1);
  // An answer without messages opens nothing, also where there are some.
  const opens = async (args: object) => {
    const answer = await page(args);
    return [answer.rows?.length ?? 0, answer.reading, answer.lines];
  };
  const later = { since: 4e12 };
  assert.deepEqual(await opens(later), [0, undefined, 0]);
  assert.deepEqual(await opens({ ...later, known: (await page(later)).mark }), [0, undefined, 0]);
  const quiet = { id: 'quiet', name: 'Quiet Person' };
  hooks.studio!.contacts([quiet]);
  assert.deepEqual(await opens({ chat: 'quiet' }), [0, undefined, 0]);
  // After a restart, neither does the answer that nothing changed in a page that is still open.
  await web.control('web.stop', {});
  const url = await start();
  ({ call, post } = await panel(url));
  assert.deepEqual(await opens({ reading, known: mark }), [0, undefined, 0]);
  const news = { at: Date.now(), from: 'Maya', mine: false };
  await hooks.studio!.receive({ ...news, id: 'first', chat: quiet, text: 'Hello' });
  assert.equal((await page({ chat: 'quiet' })).lines, 1);
  await hooks.studio!.receive({
    ...{ ...news, id: 'doc', chat: { id: 'room-3', name: 'Maya Chen' }, text: '' },
    ...{ media: { name: 'contract.pdf', mime: 'application/pdf', size: png.length }, pointer: 'x' },
  });
  const next = await page({ reading, known: mark });
  assert.equal(next.lines, 1);
  assert.equal((await page({ reading: next.reading })).lines, 0);
  // What does not show there is a download.
  const a = store.account('studio');
  await sessions.m.fetchOne(a, sessions.client(a), () => true);
  const doc = { message: 'doc', reading: next.reading };
  const inside = await post('media.ticket', { ...doc, account: a.id, chat: 'room-3', download: false });
  assert.match((await inside.json()).error, /only opens as a download/);
  const { path: link, lines } = await ticket({ ...doc, download: true });
  assert.equal(lines, 1);
  assert.equal((await (await fetch(url + link)).arrayBuffer()).byteLength, png.length);
  assert.equal((await told(api))[0], 'person · page · Downloaded a file · Maya Chen');
});
test('what is refused before its last step has a line too', async (t) => {
  const { api, tmp, start } = await service(t);
  const { post } = await panel(await start());
  const room = { account: 'studio', chat: 'room-1' };
  const refused = async (op: string, args: object) => assert.equal((await post(op, args)).status, 400);
  await refused('pair.begin', { account: 'studio' });
  await refused('messages.send', { ...room, account: 'former', text: 'Hello', key: 'hello' });
  // An account that a profile never had is only something that somebody typed.
  const profile = { accounts: ['zanzibar'], chats: {}, permissions: ['read'], revision: '' };
  await refused('profiles.save', { ...profile, name: 'laptop' });
  setProfile('laptop', { accounts: ['*'], chats: {}, permissions: ['read'] });
  const env = { ...process.env, SSH_ORIGINAL_COMMAND: 'chatmirror web stop' };
  await assert.rejects(promisify(execFile)(cmd, ['gateway', 'laptop'], { env }), /Only the local owner/);
  const file = path.join(tmp, 'notes.txt');
  fs.writeFileSync(file, 'notes');
  await assert.rejects(uploadFile(rpc('laptop'), 'studio', file), /Permission denied/);
  await assert.rejects(rpc('owner')('messages.list', { ...room, account: 'STUDIO' }));
  const lines = [
    'ai · command · Did not read a conversation · Account not found.',
    'ai · SSH laptop · Did not send a message · studio · Permission denied.',
    'ai · SSH laptop · Did not turn off the web page · Only the local owner can control the web interface.',
    'person · page · Did not save an access profile · One of these accounts is no longer here. Reopen settings.',
    'person · page · Did not send a message · Account not found.',
    'person · page · Did not sign in to an account · studio · Account already connected.',
  ];
  assert.deepEqual(await told(api), lines);
  // Whoever lost an answer in the middle of a file goes on, and the message leaves after all.
  const piece = { account: 'studio', name: 'notes.txt', size: 5, data: Buffer.from('no').toString('base64') };
  const { upload } = (await rpc('owner')('attachments.upload', piece)) as { upload: string };
  await assert.rejects(rpc('owner')('attachments.upload', { ...piece, upload }), /next offset is 2/);
  // After a restart, the page sends the whole file again.
  api.messenger.files.reap(true);
  const file_ = { ...piece, upload, offset: 2 },
    message = { ...room, upload, key: 'file' };
  for (const [op, args] of Object.entries({ 'attachments.upload': file_, 'messages.send': message }))
    assert.match((await (await post(op, args)).json()).error, /Upload unavailable/);
  assert.deepEqual(await told(api), lines);
  // A program may stop there.
  for (const [op, args] of Object.entries({ 'attachments.upload': file_, 'messages.send': message }))
    await assert.rejects(rpc('owner')(op, args), /Upload unavailable/);
  assert.deepEqual(await told(api), [
    'ai · command · Did not send a message · Alex Kim · Upload unavailable.',
    'ai · command · Did not send a message · studio · Upload unavailable.',
    ...lines,
  ]);
});
test('nothing that somebody wrote, searched or typed enters the log', async (t) => {
  const { api, start, store } = await service(t);
  const { call, post } = await panel(await start());
  const secret = 'zanzibar';
  const ai = rpc('owner');
  const room = { account: 'studio', chat: 'room-1' };
  const data = Buffer.from('content').toString('base64');
  const { upload } = await call('attachments.upload', {
    ...{ account: 'studio', name: secret + '.txt', size: 7, data },
  });
  await call('messages.send', { ...room, text: secret, key: secret, upload });
  await call('messages.reply', { ...room, message: 'm0', text: secret, key: secret + 2 });
  for (const emoji of ['🔥', 'none']) await call('messages.react', { ...room, message: 'm0', emoji });
  await call('messages.search', { account: 'studio', text: secret });
  const typed = [
    ai('messages.list', { account: secret, chat: 'room-1' }),
    ai('messages.list', { account: 'studio', chat: secret, [secret]: secret }),
    ai('messages.send', { account: 'studio', target: '@' + secret, text: 'refused', key: 'x' }),
    ai('accounts.add', { account: secret + ' and more', provider: 'telegram' }),
    ai(secret, {}),
    rpc(secret)('messages.list', room),
  ];
  for (const answer of typed) await assert.rejects(answer);
  const mail = await new ImapServer().listen(t);
  await call('accounts.add', { account: 'mail', provider: 'email', days: 0 });
  const job = await call('pair.begin', { account: 'mail', ...mail.login, password: secret });
  await until(async () => (await call('pair.poll', job)).state === 'error');
  const profile = { accounts: ['*'], chats: {}, permissions: ['read'], revision: '' };
  assert.equal((await post('profiles.save', { ...profile, name: secret + '!' })).status, 400);
  assert.doesNotMatch(stored(api), /zanzibar|🔥/i);
  assert.ok(!stored(api).includes(mail.login.user) && !stored(api).includes(mail.login.server));
  assert.deepEqual(await told(api, { only: 'actions' }), [
    'person · page · Did not save an access profile · Invalid remote profile name.',
    'person · page · Did not sign in to an account · mail · The server refused this user or password.',
    'person · page · Added an account · mail · Email',
    'ai · command · Did not add an account · Use 1–48 letters, digits, underscores or hyphens. Start with a letter or digit.',
    'ai · command · Did not send a message · studio · This person does not accept messages.',
    'person · page · Removed a reaction · Alex Kim',
    'person · page · Reacted to a message · Alex Kim',
    'person · page · Replied to a message · Alex Kim',
    'person · page · Sent a message · Alex Kim',
  ]);
  assert.ok(store.one("SELECT 1 FROM messages WHERE json_extract(data,'$.text')=?", secret));
});
test('what a page does about accounts, programs and itself has its line', async (t) => {
  const { api, start } = await fixture(t);
  const { call } = await panel(await start());
  await call('accounts.add', { account: 'phone', provider: 'whatsapp' });
  const canceled = await call('pair.begin', { account: 'phone' });
  await call('pair.cancel', canceled);
  await call('accounts.add', { account: 'chat', provider: 'telegram' });
  const login = { phone: '+12025550100', apiId: 123, apiHash: 'a'.repeat(32) };
  const job = await call('pair.begin', { account: 'chat', ...login });
  for (const value of ['first', 'second']) {
    const { nonce } = await call('pair.poll', job);
    await call('pair.answer', { ...job, nonce, value });
  }
  await until(async () => (await call('pair.poll', job)).state === 'connected');
  await call('sync.pause', { account: 'chat' });
  await call('sync.resume', { account: 'chat' });
  await call('accounts.configure', { account: 'chat', quota: 1024 ** 3 });
  const profile = { name: 'laptop', accounts: ['*'], chats: {}, permissions: ['read', 'send'], revision: '' };
  await call('profiles.save', profile);
  await call('profiles.drop', (await call('profiles.list'))[0]);
  await call('web.stop');
  assert.deepEqual(await told(api), [
    'person · page · Turned off the web page',
    'person · page · Deleted an access profile · laptop',
    'person · page · Saved an access profile · laptop: read, send',
    'person · page · Set the space limit of an account · chat · 1 GB',
    'person · page · Resumed synchronization · chat',
    'person · page · Paused synchronization · chat',
    'person · page · Signed in to an account · chat',
    'person · page · Added an account · chat · Telegram',
    'person · page · Did not sign in to an account · phone · Canceled.',
    'person · page · Added an account · phone · WhatsApp',
  ]);
});
test('only the owner reads the log, and no profile gets it with its rights', async (t) => {
  const { api } = await service(t);
  setProfile('manager', { accounts: ['*'], chats: {}, permissions: [...everything] });
  await assert.rejects(rpc('manager')('activity.list', {}), /Local owner only/);
  await assert.rejects(rpc('manager')('web.stop', {}), /Only the local owner/);
  const chats = { studio: ['room-1'] };
  setProfile('reader', { accounts: ['studio'], chats, permissions: ['read'] });
  const reader = rpc('reader');
  await assert.rejects(reader('activity.list', {}), /Permission denied/);
  // The owner also sees what a program tried to reach.
  await assert.rejects(
    reader('messages.list', { account: 'studio', chat: 'room-3' }),
    /outside this profile/,
  );
  await assert.rejects(reader('messages.send', { account: 'studio', chat: 'room-1', text: 'x', key: 'x' }));
  assert.deepEqual(await told(api), [
    'ai · SSH reader · Did not send a message · Alex Kim · Permission denied.',
    'ai · SSH reader · Did not read a conversation · Maya Chen · Conversation is outside this profile.',
    'ai · SSH manager · Did not turn off the web page · Only the local owner can control the web interface.',
  ]);
});
test('the log is no news for an open page and never holds back what was asked for', async (t) => {
  const { api, start, store, sent } = await service(t);
  const { call } = await panel(await start());
  const room = { account: 'studio', chat: 'room-1' };
  const { change } = await call('overview');
  for (const chat of ['room-0', 'room-1', 'room-2']) await rpc('owner')('messages.list', { ...room, chat });
  await call('messages.page', room);
  api.activity.expire();
  assert.equal((await told(api)).length, 4);
  assert.equal((await call('overview')).change, change);
  await call('messages.send', { ...room, text: 'hello', key: 'hello' });
  assert.notEqual((await call('overview')).change, change);

  const errors = t.mock.method(console, 'error', () => {});
  store.db.exec('ALTER TABLE activity RENAME TO lost');
  const read = (await rpc('owner')('messages.list', room)) as unknown[];
  assert.equal(read.length, 2);
  await call('messages.send', { ...room, text: 'anyway', key: 'anyway' });
  assert.equal(sent.at(-1)!.text, 'anyway');
  assert.equal(errors.mock.callCount(), 2);
  assert.match(errors.mock.calls[0].arguments[0], /activity log missed something/);
});
test('the menu, the commands and an offline consolidation of a real service share one log', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-log-'));
  process.env.CHATMIRROR_HOME = path.join(tmp, 'state');
  process.env.HOME = tmp;
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const port = await unused();
  // Change the port of the page, save a profile and the space to leave free, and try to sign in without a number.
  const answers = [
    ...['y', '1', 'demo', '', '', '', '12', 'n'],
    ...['w', 'p', port, ''],
    ...['p', 'laptop', '*', 'read', 'y'],
    ...['c', 'demo', 's', '', '500'],
    'q',
  ];
  const write = (program: string, args: string[], lines: unknown[]) =>
    execFileSync(program, args, { input: lines.join('\n') + '\n', encoding: 'utf8' });
  // A person has a terminal. Whoever only writes into the menu is a program.
  write(
    'script',
    process.platform === 'darwin' ? ['-q', '/dev/null', cmd] : ['-qec', cmd, '/dev/null'],
    answers,
  );
  write(cmd, [], ['c', 'demo', 's', '', '400', 'q']);
  const offline = spawnSync(cmd, ['chats', 'consolidate', '--account', 'demo', '--confirmation', 'none']);
  assert.notEqual(offline.status, 0);
  const child = spawn(cmd, ['--headless'], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(async () => {
    child.kill();
    await once(child, 'exit');
  });
  await once(child.stdout, 'data');
  const cli = (...args: string[]) => JSON.parse(execFileSync(cmd, args, { encoding: 'utf8' }));
  cli('web', 'start');
  const { rows, next } = cli('activity', 'list', '--limit', '20') as Listed;
  assert.equal(next, null);
  assert.deepEqual(rows.map(say), [
    'ai · command · Turned on the web page · Port ' + port,
    'ai · command · Did not join split conversations · demo · ' + offlineReason(offline.stderr),
    'ai · command · Set the space limit of an account · demo · No limit',
    'ai · command · Set the space to leave free · 400 MB',
    'person · terminal · Set the space limit of an account · demo · No limit',
    'person · terminal · Set the space to leave free · 500 MB',
    'person · terminal · Saved an access profile · laptop: read',
    'person · terminal · Changed the port of the web page · Port ' + port,
    'person · terminal · Did not sign in to an account · demo · Enter an international phone number.',
    'person · terminal · Added an account · demo · WhatsApp',
  ]);
  assert.deepEqual(cli('activity', 'list', '--who', 'ai', '--only', 'actions', '--limit', '1').rows, [
    rows[0],
  ]);
});
const offlineReason = (stderr: Buffer) => JSON.parse(stderr.toString()).error as string;
