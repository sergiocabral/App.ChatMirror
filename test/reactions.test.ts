import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { useSqliteAuthState, type proto, type WAMessage, type WAMessageKey } from '@whiskeysockets/baileys';
import { html, Long, Message, MessageReactions, PeersIndex, type tl } from '@mtcute/node';
import { whatsappArrivals, whatsappMessage, whatsappReaction } from '../src/providers/whatsapp.ts';
import { Telegram, telegramReactions } from '../src/providers/telegram.ts';
import { sessionDir } from '../src/core/disk.ts';
import { Store } from '../src/core/store.ts';
import { Sessions } from '../src/core/sessions.ts';
import { Cleanup } from '../src/modules/cleanup.ts';
import { record } from '../src/modules/mirror.ts';
import { applyReaction, asEmoji, sameEmoji, usual } from '../src/modules/reactions.ts';
import { parsePage, render } from '../src/modules/transcript.ts';
import {
  dayMs,
  isoDay,
  type Client,
  type Hooks,
  type Provider,
  type ReactionChange,
  type RecordData,
} from '../src/core/model.ts';

test('an emoji is one symbol, with its color, however it was typed', () => {
  // A text without the mark for the color, as some keyboards and Telegram write it.
  for (const [typed, emoji] of [
    ['👍', '👍'],
    [' ❤ ', '❤️'],
    ['❤️', '❤️'],
    ['❤‍🔥', '❤️‍🔥'],
    ['🤷‍♂', '🤷‍♂️'],
    ['☝🏽', '☝🏽'],
    ['👩🏽‍💻', '👩🏽‍💻'],
    ['🇧🇷', '🇧🇷'],
    ['1️⃣', '1️⃣'],
  ])
    assert.equal(asEmoji(typed), emoji);
  for (const other of ['', ' ', 'ok', '1', '#', '👍👍', '👍 👍', 'none', ':)', '\u200d'])
    assert.equal(asEmoji(other), undefined, JSON.stringify(other));
  assert.ok(sameEmoji('❤', '❤️'));
  assert.ok(!sameEmoji('👍', '👍🏽'));
  assert.equal(new Set(usual).size, usual.length);
  assert.deepEqual(usual.map(asEmoji), usual);
});

const at = Date.now() - dayMs * 3;
async function setup(t: TestContext, provider: Provider = 'whatsapp') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-reactions-'));
  process.env.CHATMIRROR_HOME = path.join(root, 'private');
  const store = new Store();
  let hooks!: Hooks;
  const unused = async (): Promise<never> => {
    throw new Error('offline');
  };
  const sessions = new Sessions(store, async (_, __, h) => {
    hooks = h;
    return {
      async start() {
        h.ready('fixture');
      },
      async close() {},
      async history() {},
      send: unused,
      resolve: unused,
      download: unused,
    } satisfies Client;
  });
  t.after(async () => {
    await sessions.shutdown();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  await sessions.connect(store.add('demo', provider, path.join(root, 'mirror'), 30, 0));
  const a = store.account('demo'),
    m = sessions.m;
  const row = (chat: string, id: string) => m.row(a, chat, id)!;
  const page = (chat: string) => path.join(m.dir(a, chat), isoDay(at) + '.md');
  const wa = {
    async accept(raw: WAMessage, history: boolean) {
      hooks.arrive('fixture', whatsappArrivals(raw, history));
      await hooks.archived();
    },
    async receiveReaction(target: WAMessageKey, reaction: proto.IReaction) {
      whatsappReaction(
        (chat, id, change) => hooks.arrive('fixture', [{ type: 'reaction', chat, id, change }]),
        target,
        reaction,
      );
      await hooks.archived();
    },
  };
  return { a, m, hooks, wa, row, page, store, sessions };
}

const chat = '456@g.us';
const target = { remoteJid: chat, id: 'original', fromMe: true };
const original = {
  key: target,
  messageTimestamp: Math.floor(at / 1000),
  message: { conversation: 'On the original day' },
};
function envelope(n: number, text: string) {
  return {
    key: { id: 'r' + n, remoteJid: chat, participant: '123:1@s.whatsapp.net' },
    messageTimestamp: Math.floor(at / 1000) + n,
    pushName: 'Rae',
    message: { reactionMessage: { key: target, text, senderTimestampMs: at + dayMs + n } },
  };
}

test('WhatsApp envelopes, socket updates and history converge on one message across UTC days', async (t) => {
  const { hooks, wa, row, store, m, a, page } = await setup(t);
  const first = envelope(1, '👍');
  const second = envelope(2, '❤️');
  const third = envelope(3, '');
  // A socket event can precede the original message and its raw envelope.
  whatsappReaction(hooks.react, target, { ...second.message.reactionMessage, key: second.key });
  assert.equal(store.usage(a.id).messages, 0);
  await wa.accept({ ...original, reactions: [{ ...first.message.reactionMessage, key: first.key }] }, true);
  await wa.accept(first, true);
  await wa.accept(second, false);
  const cached = () => record(row(chat, target.id));
  const before = row(chat, target.id).revision;
  await wa.accept(first, true);
  assert.equal(row(chat, target.id).revision, before);
  assert.equal(cached().reactionHistory?.length, 2);
  assert.deepEqual(cached().reactions, [
    { emoji: '❤️', count: 1, actors: [{ id: '123@s.whatsapp.net', name: 'Rae', at: at + dayMs + 2 }] },
  ]);
  assert.equal(cached().edited, undefined);
  assert.equal(cached().versions.length, 0);
  assert.equal(cached().at, Math.floor(at / 1000) * 1000);
  const own = {
    key: { id: 'mine', fromMe: true, remoteJid: chat },
    text: '❤️',
    senderTimestampMs: at + dayMs + 4,
  };
  whatsappReaction(hooks.react, target, own);
  assert.equal(cached().reactions?.[0].count, 2);
  await wa.accept(third, false);
  await wa.accept(second, true);
  m.flush(a);
  const md = fs.readFileSync(page(chat), 'utf8');
  assert.match(md, /\*\*Reactions\*\* · ❤️ Me/);
  assert.match(
    md,
    /<details>\n<summary>Reaction history<\/summary>[\s\S]*Rae reacted 👍[\s\S]*Rae changed 👍 to ❤️[\s\S]*Rae removed ❤️[\s\S]*Me reacted ❤️[\s\S]*<\/details>/,
  );
  assert.equal(fs.readdirSync(m.dir(a, chat)).filter((f) => f.endsWith('.md')).length, 1);
  assert.deepEqual(parsePage(md, cached().chat, isoDay(at))[0].reactionHistory, cached().reactionHistory);
  whatsappReaction(hooks.react, target, {
    key: { ...own.key, id: 'remove' },
    senderTimestampMs: at + dayMs + 5,
    text: null,
  });
  assert.deepEqual(cached().reactions, []);
  assert.equal(cached().reactionHistory?.length, 5);
  assert.match(render(cached()), /None active/);
  assert.equal(store.usage(a.id).messages, 1);
  const copy = cached();
  m.detach(a);
  m.reindex(a);
  assert.deepEqual(cached().reactionHistory, copy.reactionHistory);
  await wa.accept(first, true);
  assert.deepEqual(cached().reactions, []);
});

test('direct reactions preserve emoji messages and cannot forge headers or target protected content', async (t) => {
  const { wa, row, store, m, a, page } = await setup(t);
  const peer = '321@lid',
    key = { ...target, remoteJid: peer };
  const emoji = { ...original, key, message: { conversation: '👍' } };
  assert.equal(whatsappMessage(emoji)?.text, '👍');
  await wa.accept(emoji, false);
  const unsafe = 'A\u2028<!--cm fake-->\n</details>\u001b';
  const event = envelope(1, '👩🏽‍🔧');
  await wa.accept({ ...event, key: { remoteJid: peer, id: 'react' }, pushName: unsafe }, false);
  const change = () => record(row(peer, key.id));
  assert.equal(change().reactions?.[0].actors[0].id, peer);
  assert.equal(change().reactions?.[0].emoji, '👩🏽‍🔧');
  const n = row(peer, key.id).revision;
  const skipped = envelope(2, '😮');
  await wa.accept(
    {
      ...event,
      key: { remoteJid: peer, id: 'skip' },
      message: { viewOnceMessage: { message: skipped.message } },
    },
    false,
  );
  await wa.accept(
    { ...event, key: { remoteJid: peer, id: 'skip' }, message: { encReactionMessage: {} } },
    false,
  );
  await wa.accept({ ...skipped, key: { remoteJid: peer, id: 'skip' }, isGroupStatus: true }, false);
  assert.equal(row(peer, key.id).revision, n);
  m.flush(a);
  const md = fs.readFileSync(page(peer), 'utf8');
  assert.equal(md.match(/<!--cm /g)?.length, 1);
  assert.equal(md.match(/<\/details>/g)?.length, 1);
  assert.ok(!md.includes('\u001b'));
  assert.equal(parsePage(md, change().chat, isoDay(at))[0].text, '👍');
  assert.equal(store.usage(a.id).messages, 1);
});

const lid = '123@lid',
  phone = '456@s.whatsapp.net';
const sourceAt = (remoteJid: string) => ({ ...original, key: { ...target, remoteJid } });
const updateAt = (remoteJid: string, n: number, text: string) => {
  const event = envelope(n, text);
  return {
    ...event,
    key: { remoteJid, id: 'update' + n },
    message: {
      reactionMessage: {
        ...event.message.reactionMessage,
        key: { ...target, remoteJid },
      },
    },
  };
};
async function mapped(t: TestContext, legacy = false) {
  const fixture = await setup(t);
  // A pre-upgrade account must retain its exact routing until the owner migrates it.
  if (legacy) fixture.store.run('DELETE FROM unified');
  const db = await useSqliteAuthState({
    dbPath: path.join(sessionDir('demo'), 'auth.sqlite'),
    driver: 'node:sqlite',
  });
  t.after(() => db.close());
  await db.state.keys.set({ 'lid-mapping': { '123_reverse': '456', '456': '123' } });
  const read = (chat: string) => record(fixture.row(chat, target.id));
  return { ...fixture, db, read };
}

test('WhatsApp reactions and removals use the original direct chat across phone and LID addresses', async (t) => {
  const { wa, read, store, a, m, page } = await mapped(t, true);
  await wa.accept(sourceAt(phone), false);
  const first = updateAt(lid, 1, '👍');
  await wa.accept(first, false);
  await wa.receiveReaction(
    { ...target, remoteJid: lid },
    { ...first.message.reactionMessage, key: first.key },
  );
  assert.equal(read(phone).reactionHistory?.length, 1);
  assert.equal(read(phone).reactions?.[0].actors[0].id, phone);
  assert.ok(!m.row(a, lid, target.id));
  m.flush(a);
  assert.match(fs.readFileSync(page(phone), 'utf8'), /Reactions\*\* · 👍 Rae/);
  await wa.accept(updateAt(phone, 2, '❤️'), false);
  await wa.accept(updateAt(lid, 3, ''), false);
  assert.equal(read(phone).reactionHistory?.length, 3);
  assert.deepEqual(read(phone).reactions, []);
  assert.match(render(read(phone)), /Rae removed ❤️/);
  await wa.receiveReaction(
    { ...target, remoteJid: lid },
    { key: { id: 'mine', remoteJid: lid, fromMe: true }, text: '👍' },
  );
  assert.equal(read(phone).reactions?.[0].actors[0].id, 'me');
  assert.equal(store.usage(a.id).messages, 1);
});

test('the same emoji counts together, also from a phone that leaves out its color', () => {
  const m = { id: '1', chat: { id: chat, name: 'Trip' }, at, from: 'Ana', mine: false, text: 'Hi' };
  const data: RecordData = { ...m, versions: [] };
  for (const [i, emoji] of ['❤️', '❤', '👍'].entries())
    applyReaction(data, { type: 'actor', actor: { id: 'p' + i, at: at + i }, emoji, observedAt: at + i });
  assert.deepEqual(
    data.reactions!.map((r) => [r.emoji, r.count]),
    [
      ['❤️', 2],
      ['👍', 1],
    ],
  );
});

test('one reaction in a group counts once, whichever address the past gives to the person', () => {
  const m = { id: '1', chat: { id: chat, name: 'Trip' }, at, from: 'Ana', mine: false, text: 'Hi' };
  const data: RecordData = { ...m, versions: [] };
  const reacts = (id: string, eventId: string, name?: string): ReactionChange => ({
    type: 'actor',
    actor: { id, name, at },
    emoji: '👍',
    eventId,
    observedAt: at,
  });
  assert.ok(applyReaction(data, reacts(lid, 'one')));
  // It is the same one, but only the same address tells the name.
  assert.ok(!applyReaction(data, reacts(phone, 'one', 'Rae')));
  assert.deepEqual(data.reactions![0].actors, [{ id: lid, name: undefined, at }]);
  assert.ok(applyReaction(data, reacts(lid, 'one', 'Rae')));
  assert.ok(!applyReaction(data, reacts(lid, 'one', 'Another')));
  const [thumbs] = data.reactions!;
  assert.deepEqual([thumbs.count, thumbs.actors], [1, [{ id: lid, name: 'Rae', at }]]);
  assert.ok(applyReaction(data, reacts('789@lid', 'two')));
  // Another member may repeat the ID of a reaction, and only gets one of their own.
  assert.ok(applyReaction(data, reacts('654@lid', 'two', 'Bruno')));
  assert.deepEqual(
    data.reactions![0].actors.map((a) => a.name),
    ['Rae', undefined, 'Bruno'],
  );
});

test('queued phone reactions wait for their linked LID and never attach to an unrelated chat', async (t) => {
  const { wa, read } = await mapped(t);
  await wa.accept(updateAt(phone, 1, '👍'), false);
  await wa.accept(sourceAt('789@lid'), false);
  await wa.accept(sourceAt(chat), false);
  assert.ok(!read('789@lid').reactionHistory);
  assert.ok(!read(chat).reactionHistory);
  await wa.accept(sourceAt(lid), true);
  assert.equal(read(lid).reactions?.[0].actors[0].id, lid);
  await wa.accept(updateAt(lid, 2, ''), false);
  assert.deepEqual(read(lid).reactions, []);
});

test('ignore conflicting WhatsApp alias data and prefer exact matches', async (t) => {
  const { wa, read, db } = await mapped(t, true);
  await wa.accept(sourceAt(phone), false);
  await db.state.keys.set({ 'lid-mapping': { '456': '789' } });
  const event = updateAt(lid, 1, '👍');
  await wa.accept({ ...event, key: { ...event.key, remoteJidAlt: phone } }, false);
  assert.ok(!read(phone).reactionHistory);
  await wa.accept(sourceAt(lid), false);
  assert.equal(read(lid).reactions?.[0].emoji, '👍');
  await db.state.keys.set({ 'lid-mapping': { '456': '123' } });
  await wa.accept(updateAt(lid, 2, '❤️'), false);
  assert.equal(read(lid).reactions?.[0].emoji, '❤️');
  assert.ok(!read(phone).reactionHistory);
});

const who: tl.RawPeerUser = { _: 'peerUser', userId: 5 };
const peers = PeersIndex.from({ users: [{ _: 'user', id: 5, firstName: 'Rae' }] });
const heart: tl.RawReactionEmoji = { _: 'reactionEmoji', emoticon: '❤️' };
const reactions: tl.RawMessageReactions = {
  _: 'messageReactions',
  canSeeList: true,
  results: [{ _: 'reactionCount', reaction: heart, count: 2, chosenOrder: 0 }],
  recentReactions: [
    { _: 'messagePeerReaction', peerId: who, date: Math.floor(at / 1000) + 1, reaction: heart },
  ],
};
test('Telegram updates and imports share a snapshot without guessing missing identities', async (t) => {
  const { hooks, m, a, row } = await setup(t, 'telegram');
  const tg = new Telegram('', hooks);
  const message = new Message(
    {
      _: 'message',
      id: 7,
      peerId: who,
      fromId: who,
      date: Math.floor(at / 1000),
      message: 'Example',
      out: false,
      reactions,
    },
    peers,
  );
  await tg.accept(message, true);
  const cached = () => record(row('5', '7'));
  const update = (value: tl.RawMessageReactions) =>
    tg.updateReactions({ _: 'updateMessageReactions', peer: who, msgId: 7, reactions: value }, peers);
  update(reactions);
  assert.equal(cached().reactionHistory?.length, 1);
  assert.deepEqual(
    cached().reactions?.[0].actors.map((u) => u.name || u.id),
    ['Rae', 'me'],
  );
  assert.match(render(cached()), /Rae ❤️ at /);
  const anonymous = {
    ...reactions,
    min: true,
    canSeeList: false,
    results: [{ ...reactions.results[0], count: 7, chosenOrder: undefined }],
  };
  tg.liveDuringHistory = new Set();
  update(anonymous);
  await tg.accept(message, true);
  // Such a state is alike for everybody. The own reaction is still there.
  assert.deepEqual(cached().reactions, [{ emoji: '❤️', count: 7, actors: [{ id: 'me' }] }]);
  assert.match(render(cached()), /partial.*❤️ × 7/);
  update({ ...reactions, reactionsAsTags: true });
  assert.equal(cached().reactionHistory?.length, 2);
  update({ _: 'messageReactions', min: true, results: [] });
  assert.match(render(cached()), /partial.*None reported/);
  update({ _: 'messageReactions', results: [] });
  update({ _: 'messageReactions', results: [] });
  assert.deepEqual(cached().reactions, []);
  assert.equal(cached().reactionHistory?.length, 4);
  assert.equal(m.store.usage(a.id).messages, 1);
  assert.match(render(cached()), /Observed .*None active/);
});

test('Telegram custom, paid and anonymous reactions preserve totals without disclosing anonymous peers', () => {
  const data = new MessageReactions(
    2,
    5,
    {
      _: 'messageReactions',
      canSeeList: true,
      results: [
        {
          _: 'reactionCount',
          reaction: { _: 'reactionCustomEmoji', documentId: Long.fromString('9007199254740993') },
          count: 2,
        },
        { _: 'reactionCount', reaction: { _: 'reactionPaid' }, count: 73 },
      ],
      topReactors: [{ _: 'messageReactor', peerId: who, count: 73, anonymous: true }],
    },
    peers,
  );
  const change = telegramReactions(data);
  assert.ok(change?.type === 'snapshot');
  assert.deepEqual(change.reactions.map((r) => r.emoji).sort(), ['custom:9007199254740993', 'paid:⭐']);
  assert.ok(change.reactions.every((r) => r.actors.length === 0));
  assert.equal(change.reactions.find((r) => r.emoji === 'paid:⭐')?.count, 73);
});

const reaction: ReactionChange = { type: 'actor', actor: { id: 'me' }, emoji: '❤️', observedAt: at + dayMs };
test('unchanged v1.0 text page round-trips byte for byte', () => {
  const old =
    '## 16:00:00 UTC — Example\n<!--cm W3siaWQiOiJzYW1wbGUiLCJhdCI6MTcxNDQ5MjgwMDAwMCwiZnJvbSI6IkV4YW1wbGUiLCJtaW5lIjpmYWxzZX0sW10sWzFdXQ==-->\n\n    Old message\n\n';
  const [m] = parsePage(old, { id: 'demo-chat', name: 'Demo' }, '2024-04-30');
  assert.equal(render(m), old);
  assert.ok(!('reactions' in m) && !('reactionHistory' in m));
});

for (const part of ['text', 'media', 'all'] as const)
  test('reaction retention under ' + part + ' cleanup and replay', async (t) => {
    const { hooks, row, a, m, store, page } = await setup(t);
    const source = {
      ...whatsappMessage(original)!,
      media: { name: 'note.txt', mime: 'text/plain' },
      pointer: 'private',
    };
    await hooks.receive(source);
    const cleanup = new Cleanup(m);
    const preview = () => cleanup.preview('operator', a, { part, before: at + dayMs }).confirmation!;
    const old = preview();
    hooks.react(chat, source.id, reaction);
    assert.throws(() => cleanup.confirm('operator', a, old), /changed/);
    assert.equal(row(chat, source.id).pointer, 'private');
    assert.equal(row(chat, source.id).download, 'pending');
    hooks.edit(chat, source.id, 'New text', at + dayMs);
    const message = () => record(row(chat, source.id));
    assert.equal(message().reactionHistory?.length, 1);
    m.flush(a);
    const markdown = () => fs.readFileSync(page(chat), 'utf8');
    assert.ok(!markdown().includes('private'));
    assert.match(markdown(), /Attachment · note.txt[\s\S]+Reactions/);
    await cleanup.confirm('operator', a, preview());
    await hooks.receive(source, true);
    hooks.react(chat, source.id, reaction);
    m.flush(a);
    if (part === 'all') {
      assert.equal(store.usage(a.id).messages, 0);
      assert.ok(!fs.existsSync(page(chat)));
    } else if (part === 'text') {
      assert.ok(message().trimmed);
      assert.equal(message().reactionHistory, undefined);
      assert.equal(message().reactions, undefined);
      assert.ok(!markdown().includes('Reactions'));
    } else {
      assert.ok(message().media?.removed);
      assert.equal(message().reactionHistory?.length, 1);
      assert.match(markdown(), /Reactions/);
    }
  });

test('restart, quota, paused sessions and late events preserve message boundaries', async (t) => {
  const { a, m, hooks, row, store, sessions, page } = await setup(t);
  await hooks.receive(whatsappMessage(original)!);
  m.flush(a);
  const before = fs.readFileSync(page(chat), 'utf8');
  hooks.react(chat, target.id, reaction);
  m.flush({ ...a, quota: Buffer.byteLength(before) });
  assert.equal(store.account(a.id).paused, 2);
  assert.equal(fs.readFileSync(page(chat), 'utf8'), before);
  await sessions.stop(a, false);
  hooks.react(chat, target.id, { ...reaction, emoji: null });
  assert.equal(record(row(chat, target.id)).reactionHistory?.length, 1);
  const reloaded = new Store();
  try {
    const next = new Sessions(reloaded);
    next.m.flush(a);
    assert.match(fs.readFileSync(page(chat), 'utf8'), /Reactions/);
    assert.deepEqual(record(next.m.row(a, chat, target.id)!).reactionHistory, [reaction]);
  } finally {
    reloaded.close();
  }
});

test('reindex refuses corrupted reaction timestamps before rewriting a day', async (t) => {
  const { hooks, row } = await setup(t);
  await hooks.receive(whatsappMessage(original)!);
  hooks.react(chat, target.id, reaction);
  const m = record(row(chat, target.id));
  const damaged = render(m).replace(/<!--cm (\S+)-->/, (_, token) => {
    const metadata = JSON.parse(Buffer.from(token, 'base64').toString());
    metadata[0].reactionHistory[0].observedAt = 1e20;
    return '<!--cm ' + Buffer.from(JSON.stringify(metadata)).toString('base64') + '-->';
  });
  assert.throws(() => parsePage(damaged, m.chat, isoDay(m.at)), /Invalid mirror record/);
});

test('Telegram HTML parser still handles entities and formatting with the scoped dependency override', () => {
  const parsed = html('<b>Example</b> &amp; text');
  assert.equal(parsed.text, 'Example & text');
  assert.equal(parsed.entities?.[0]._, 'messageEntityBold');
});

test('a fresh WhatsApp account discovers both directions before routing messages and reactions', async (t) => {
  const { wa, read, m, a, page, store, db } = await mapped(t);
  await wa.accept(sourceAt(phone), false);
  await wa.accept(sourceAt(lid), true);
  await wa.accept(updateAt(phone, 1, '👍'), false);
  await wa.accept(updateAt(lid, 2, '❤️'), false);
  assert.equal(read(lid).reactionHistory?.length, 2);
  assert.equal(read(lid).reactions?.[0].actors[0].id, lid);
  assert.equal(store.usage(a.id).messages, 1);
  m.flush(a);
  assert.ok(fs.existsSync(page(lid)));
  assert.equal(store.one('SELECT 1 FROM chats WHERE chat=?', phone), undefined);
  await db.state.keys.set({ 'lid-mapping': { '456': '789', '789_reverse': '456' } });
  // The number now belongs to someone else. The old conversation stays and the new one is archived too.
  const later = { ...target, remoteJid: phone, id: 'later' };
  await wa.accept({ ...original, key: later }, false);
  assert.ok(m.row(a, '789@lid', 'later'));
  assert.equal(read(lid).id, target.id);
  assert.equal(store.usage(a.id).messages, 2);
});
