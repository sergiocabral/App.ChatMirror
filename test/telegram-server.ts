import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net, { type AddressInfo, type Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { unzipSync } from 'node:zlib';
import { TelegramClient } from '@mtcute/node';
import {
  __tlWriterMap,
  createAesIgeForMessage,
  NodeCryptoProvider,
  TlBinaryReader,
  TlBinaryWriter,
  writeStringSession,
} from '@mtcute/node/utils.js';
import { privateDir, sessionDir } from '../src/core/disk.ts';
import { Sessions } from '../src/core/sessions.ts';
import { Store } from '../src/core/store.ts';
import { Telegram } from '../src/providers/telegram.ts';

// A synthetic Telegram data center on this machine, with invented people. It speaks enough MTProto for the
// real library and the real adapter to run unchanged.
const packages = createRequire(createRequire(import.meta.url).resolve('@mtcute/node'));
const Long = packages('long');
const crypto = new NodeCryptoProvider();
await crypto.initialize();
const writers = __tlWriterMap as Record<string, unknown>;
// Every method and type starts with its own number.
const names = new Map(
  Object.entries(writers).flatMap(([name, write]) => {
    const id = /w\.uint\((\d+)\)/.exec(String(write))?.[1];
    return id ? [[Number(id), name] as const] : [];
  }),
);
const encode = (value: object) => Buffer.from(TlBinaryWriter.serializeObject(writers as any, value as any));
const sha = (algorithm: string, ...parts: Uint8Array[]) => {
  const hash = createHash(algorithm);
  for (const part of parts) hash.update(part);
  return hash.digest();
};
const u32 = (n: number) => {
  const data = Buffer.alloc(4);
  data.writeUInt32LE(n);
  return data;
};
const seconds = (at = Date.now()) => Math.floor(at / 1000);
const user = (id: number, firstName: string, more = {}) => ({
  _: 'user',
  id,
  firstName,
  accessHash: Long.fromNumber(id),
  ...more,
});
export const me = 42;
const self = user(me, 'Rae', { self: true, phone: '12025550100' });
// Whoever writes in the groups.
const member = user(7, 'Ana');

type Conn = { socket: Socket; buffer: Buffer; tagged?: boolean; session?: Buffer };
type Failure = { code: number; text: string };
// The last field of a message has whatever else Telegram says about it.
type Item = { id: number; at: number; text: string; others?: string[]; mine?: string; more?: object };
type Person = {
  id: number;
  name: string;
  messages: Item[];
  group?: 'chat' | 'channel';
  protected?: boolean;
  // The reactions that a group takes. Without a list, every one.
  takes?: string[];
};
const peerOf = ({ id, group }: Person) =>
  group === 'channel'
    ? { _: 'peerChannel', channelId: id }
    : group
      ? { _: 'peerChat', chatId: id }
      : { _: 'peerUser', userId: id };
function entity({ id, name, group, protected: noforwards }: Person) {
  if (!group) return user(id, name);
  const room = { _: group, id, title: name, photo: { _: 'chatPhotoEmpty' }, date: 1700000000, noforwards };
  return group === 'chat'
    ? { ...room, participantsCount: 3, version: 1 }
    : { ...room, accessHash: Long.fromNumber(id), megagroup: true };
}
// Everyone that an answer mentions.
const around = (list: Person[]) => ({
  users: [self, member, ...list.filter((p) => !p.group).map(entity)],
  chats: list.filter((p) => p.group).map(entity),
});
// What everyone thinks of a message. Telegram leaves this out when nobody reacted.
function opinions({ others = [], mine }: Item) {
  const all = mine ? [...others, mine] : others;
  const results = [...new Set(all)].map((emoticon) => ({
    _: 'reactionCount',
    reaction: { _: 'reactionEmoji', emoticon },
    count: all.filter((other) => other === emoticon).length,
    chosenOrder: emoticon === mine ? 0 : undefined,
  }));
  return { _: 'messageReactions', results };
}
const record = (from: Person, { id, at, text, more, ...item }: Item) => ({
  _: 'message',
  id,
  fromId: from.group ? { _: 'peerUser', userId: member.id } : peerOf(from),
  peerId: peerOf(from),
  date: seconds(at),
  message: text,
  reactions: item.others?.length || item.mine ? opinions({ id, at, text, ...item }) : undefined,
  ...more,
});
const nothing = { _: 'documentEmpty', id: Long.fromNumber(1) };
const available = (reaction: string, more = {}) => ({
  _: 'availableReaction',
  reaction,
  title: reaction,
  staticIcon: nothing,
  appearAnimation: nothing,
  selectAnimation: nothing,
  activateAnimation: nothing,
  effectAnimation: nothing,
  ...more,
});

export class TelegramServer {
  listener = net.createServer((socket) => this.accept(socket));
  key = randomBytes(256);
  private id = sha('sha1', this.key).subarray(-8);
  private conns = new Set<Conn>();
  private welcomed = new Set<string>();
  // Updates that nobody was connected to receive.
  private waiting: Buffer[] = [];
  private last = 0n;
  private pts = 1000;
  private taken = new Set<string>();
  authorized = true;
  // The next message arrives here, and the connection breaks before the answer.
  lose = false;
  // So much happened in a channel that Telegram only gives the last messages.
  tooLong = false;
  people: Person[] = [];
  calls: string[] = [];
  sent: string[] = [];
  // An answer other than the usual one. The peer is known for a history or a message.
  fail: (method: string, peer?: number) => Failure | undefined = () => undefined;
  // Messages that Telegram deletes by itself after this time.
  ttl?: number;
  // Each reaction that arrived, by message. An answer may leave out the new state.
  reacted: [message: number, emoji?: string][] = [];
  brief = false;
  // The answers of this method wait here, maybe for ever.
  hold?: string;
  held: (() => void)[] = [];
  options() {
    const { port } = this.listener.address() as AddressInfo;
    const dc = { id: 2, ipAddress: '127.0.0.1', port };
    return { defaultDcs: { main: dc, media: dc } };
  }
  private accept(socket: Socket) {
    const conn: Conn = { socket, buffer: Buffer.alloc(0) };
    this.conns.add(conn);
    socket.on('close', () => this.conns.delete(conn));
    socket.on('error', () => {});
    socket.on('data', (data: Buffer) => {
      conn.buffer = Buffer.concat([conn.buffer, data]);
      this.read(conn);
    });
  }
  private read(conn: Conn) {
    if (!conn.tagged && conn.buffer.length >= 4) {
      conn.tagged = true;
      conn.buffer = conn.buffer.subarray(4);
    }
    while (conn.buffer.length >= 4 && conn.buffer.length >= 4 + conn.buffer.readUInt32LE(0)) {
      const size = conn.buffer.readUInt32LE(0),
        frame = conn.buffer.subarray(4, 4 + size);
      conn.buffer = conn.buffer.subarray(4 + size);
      const cipher = createAesIgeForMessage(crypto, this.key, frame.subarray(8, 24), true);
      const plain = Buffer.from(cipher.decrypt(frame.subarray(24)));
      conn.session = plain.subarray(8, 16);
      for (const update of this.waiting.splice(0)) this.send(conn, update, 3n);
      const id = Long.fromBytesLE([...plain.subarray(16, 24)], true);
      this.message(conn, id, plain.subarray(32, 32 + plain.readUInt32LE(28)));
    }
  }
  private message(conn: Conn, id: any, body: Uint8Array): void {
    const r = TlBinaryReader.manual(body);
    const type = r.uint();
    // Several messages together, or a compressed one.
    if (type === 0x73f1f8dc) {
      for (let i = r.uint(); i > 0; i--) {
        const inner = r.long(true);
        r.uint();
        this.message(conn, inner, Buffer.from(r.raw(r.uint())));
      }
      return;
    }
    if (type === 0x3072cfa1) return this.message(conn, id, unzipSync(r.bytes() as Uint8Array) as Uint8Array);
    const session = conn.session!.toString('hex');
    if (!this.welcomed.has(session)) {
      this.welcomed.add(session);
      const [uniqueId, serverSalt] = [Long.fromNumber(this.welcomed.size), Long.fromNumber(7)];
      this.send(conn, encode({ _: 'mt_new_session_created', firstMsgId: id, uniqueId, serverSalt }), 3n);
    }
    if (type === 0xf3427b8c || type === 0x7abe77ec)
      return this.send(conn, encode({ _: 'mt_pong', msgId: id, pingId: r.long() }));
    // Acknowledgements, salts and closed sessions need no answer here.
    if ([0x62d6b459, 0xb921bd04, 0xe7512126, 0x58e4a740, 0xda69fb52].includes(type)) return;
    let name = names.get(type)!;
    while (/^(invokeWithLayer|initConnection|invokeWithoutUpdates|invokeAfterMsg)$/.test(name)) {
      if (name === 'invokeWithLayer') r.int();
      if (name === 'invokeAfterMsg') r.long();
      if (name === 'initConnection') {
        r.uint();
        r.int();
        for (let i = 0; i < 6; i++) r.string();
      }
      name = names.get(r.uint())!;
    }
    const answer = this.answer(name, r);
    const result =
      'code' in answer
        ? encode({ _: 'mt_rpc_error', errorCode: answer.code, errorMessage: answer.text })
        : answer;
    const reply = () =>
      this.send(conn, Buffer.concat([u32(0xf35c6d01), Buffer.from(id.toBytesLE()), result]));
    if (name === this.hold) this.held.push(reply);
    else reply();
  }
  private peer(r: TlBinaryReader) {
    const type = names.get(r.uint());
    if (type === 'inputPeerSelf') return me;
    const id = Number(r.long().toString());
    if (type !== 'inputPeerChat') r.long();
    return id;
  }
  private answer(name: string, r: TlBinaryReader): Buffer | Failure {
    if (!this.authorized && !/^(help|auth)\./.test(name)) return { code: 401, text: 'AUTH_KEY_UNREGISTERED' };
    let peer: number | undefined;
    if (name === 'messages.getHistory' || name.startsWith('channels.get')) peer = this.peer(r);
    if (name === 'messages.getFullChat') peer = Number(r.long().toString());
    let reaction: string | undefined, message: number | undefined;
    if (name === 'messages.sendReaction') {
      const flags = r.uint();
      peer = this.peer(r);
      message = r.int();
      // A list with one reaction.
      if (flags & 1) for (let i = 0; i < 3; i++) r.uint();
      if (flags & 1) reaction = r.string();
    }
    if (name === 'messages.sendMessage') {
      const flags = r.uint();
      peer = this.peer(r);
      if (flags & 1) throw Error('Replies are not simulated.');
      const text = r.string(),
        number = r.long().toString();
      if (this.taken.has(number)) return { code: 400, text: 'RANDOM_ID_DUPLICATE' };
      this.taken.add(number);
      this.sent.push(text);
    }
    this.calls.push(name + (peer ? ' ' + peer : ''));
    const failure = this.fail(name, peer);
    if (failure) return failure;
    switch (name) {
      case 'users.getUsers':
        return Buffer.concat([u32(0x1cb5c415), u32(1), encode(self)]);
      case 'updates.getState':
        return encode({ _: 'updates.state', pts: this.pts, qts: 1, date: seconds(), seq: 1, unreadCount: 0 });
      case 'updates.getDifference':
        return encode({ _: 'updates.differenceEmpty', date: seconds(), seq: 1 });
      case 'auth.sendCode': {
        const type = { _: 'auth.sentCodeTypeApp', length: 5 };
        return encode({ _: 'auth.sentCode', type, phoneCodeHash: 'hash' });
      }
      case 'auth.signIn':
        this.authorized = true;
        return encode({ _: 'auth.authorization', user: self });
      case 'auth.logOut':
        this.authorized = false;
        return encode({ _: 'auth.loggedOut' });
      case 'messages.getPinnedDialogs':
      case 'messages.getDialogs': {
        // The first page has everyone.
        if (r.uint() & 2) r.int();
        const list = name === 'messages.getDialogs' && !r.int() ? this.people : [];
        const counts = { readInboxMaxId: 0, readOutboxMaxId: 0, unreadCount: 0, unreadMentionsCount: 0 };
        const dialogs = list.map((p) => ({
          _: 'dialog',
          peer: peerOf(p),
          topMessage: p.messages[0]?.id ?? 0,
          ...counts,
          unreadReactionsCount: 0,
          unreadPollVotesCount: 0,
          notifySettings: { _: 'peerNotifySettings' },
          pts: p.group === 'channel' ? 1 : undefined,
        }));
        const messages = list.flatMap((p) => p.messages.slice(0, 1).map((m) => record(p, m)));
        const state = { _: 'updates.state', pts: this.pts, qts: 1, date: seconds(), seq: 1, unreadCount: 0 };
        return encode({
          _: name === 'messages.getDialogs' ? 'messages.dialogs' : 'messages.peerDialogs',
          dialogs,
          messages,
          state,
          topics: [],
          ...around(list),
        });
      }
      case 'messages.getHistory': {
        const before = r.int();
        const person = this.people.find((p) => p.id === peer)!;
        const messages = person.messages.filter((m) => !before || m.id < before).slice(0, 100);
        return encode({
          _: 'messages.messages',
          messages: messages.map((m) => record(person, m)),
          topics: [],
          ...around([person]),
        });
      }
      case 'messages.getAvailableReactions': {
        const free = ['❤', '👍', '👎', '🔥', '😁', '🤣', '🕊', '❤‍🔥'].map((emoji) => available(emoji));
        const reactions = [...free, available('😎', { premium: true }), available('👻', { inactive: true })];
        return encode({ _: 'messages.availableReactions', hash: 1, reactions });
      }
      case 'channels.getFullChannel':
      case 'messages.getFullChat': {
        const room = this.people.find((p) => p.id === peer)!;
        const reactions = room.takes?.map((emoticon) => ({ _: 'reactionEmoji', emoticon }));
        const full = {
          _: room.group === 'chat' ? 'chatFull' : 'channelFull',
          id: room.id,
          about: '',
          participants: { _: 'chatParticipantsForbidden', chatId: room.id },
          chatPhoto: { _: 'photoEmpty', id: Long.fromNumber(1) },
          notifySettings: { _: 'peerNotifySettings' },
          botInfo: [],
          pts: 1,
          readInboxMaxId: 0,
          readOutboxMaxId: 0,
          unreadCount: 0,
          availableReactions: !reactions
            ? { _: 'chatReactionsAll' }
            : reactions.length
              ? { _: 'chatReactionsSome', reactions }
              : undefined,
        };
        return encode({ _: 'messages.chatFull', fullChat: full, ...around([room]) });
      }
      case 'messages.sendReaction': {
        const person = this.people.find((p) => p.id === peer)!,
          item = person.messages.find((m) => m.id === message);
        if (!item) return { code: 400, text: 'MESSAGE_ID_INVALID' };
        if (person.takes && reaction && !person.takes.includes(reaction))
          return { code: 400, text: 'REACTION_INVALID' };
        this.reacted.push([item.id, reaction]);
        if (item.mine === reaction) return { code: 400, text: 'MESSAGE_NOT_MODIFIED' };
        item.mine = reaction;
        const now = {
          _: 'updateMessageReactions',
          peer: peerOf(person),
          msgId: item.id,
          reactions: opinions(item),
        };
        // It also counts as an edit, with a number like any other.
        const edit = { _: 'updateEditMessage', pts: ++this.pts, ptsCount: 1, message: record(person, item) };
        const updates = this.brief ? [edit] : [now, edit];
        return encode({ _: 'updates', date: seconds(), seq: 0, updates, ...around([person]) });
      }
      case 'channels.getMessages':
      case 'messages.getMessages': {
        // A list with one message.
        for (let i = 0; i < 3; i++) r.uint();
        const id = r.int(),
          person = this.people.find((p) => p.messages.some((m) => m.id === id));
        const messages = person?.messages.filter((m) => m.id === id).map((m) => record(person, m)) ?? [];
        return encode({ _: 'messages.messages', messages, topics: [], ...around(person ? [person] : []) });
      }
      case 'updates.getChannelDifference': {
        const channel = this.people.find((p) => p.group === 'channel')!;
        const pts = 1000 + channel.messages.length;
        if (!this.tooLong)
          return encode({ _: 'updates.channelDifferenceEmpty', final: true, pts, timeout: 30 });
        const peer = peerOf(channel),
          counts = { readInboxMaxId: 0, readOutboxMaxId: 0, unreadCount: 0, unreadMentionsCount: 0 };
        return encode({
          _: 'updates.channelDifferenceTooLong',
          final: true,
          timeout: 30,
          dialog: {
            _: 'dialog',
            peer,
            pts,
            topMessage: channel.messages[0].id,
            ...counts,
            unreadReactionsCount: 0,
            unreadPollVotesCount: 0,
            notifySettings: { _: 'peerNotifySettings' },
          },
          messages: channel.messages.slice(0, 2).map((m) => record(channel, m)),
          ...around([channel]),
        });
      }
      case 'messages.sendMessage': {
        const id = 9000 + this.sent.length,
          pts = ++this.pts;
        if (this.lose) {
          this.lose = false;
          const item = { id, at: Date.now(), text: this.sent.at(-1)!, more: { out: true } };
          this.people.find((p) => p.id === peer)!.messages.unshift(item);
          // The next connection starts a new session, so the library sends everything again.
          this.welcomed = new Set(['another']);
          this.drop();
        }
        const sent = { _: 'updateShortSentMessage', out: true, id, pts, ptsCount: 1, date: seconds() };
        return encode({ ...sent, ttlPeriod: this.ttl });
      }
      // The library asks this way about a channel that it never saw.
      case 'channels.getChannels':
        return { code: 400, text: 'CHANNEL_INVALID' };
      default:
        return { code: 400, text: 'NOT_SIMULATED' };
    }
  }
  // A person changes a message.
  change(person: Person, item: Item) {
    const message = record(person, item);
    this.announce(person, { _: 'updateEditMessage', pts: ++this.pts, ptsCount: 1, message });
  }
  // Somebody else reacts. In a group, everybody is told the same, so nothing there says what is the own one.
  opine(person: Person, item: Item, emoji: string) {
    (item.others ??= []).push(emoji);
    const { results } = opinions(item);
    const alike = results.map((r) => ({ ...r, chosenOrder: undefined }));
    this.announce(person, {
      ...{ _: 'updateMessageReactions', peer: peerOf(person), msgId: item.id },
      reactions: { _: 'messageReactions', min: true, results: alike },
    });
  }
  // A person writes to this account.
  push(person: Person, id: number, text: string) {
    const message = record(person, { id, at: Date.now(), text });
    this.announce(person, { _: 'updateNewMessage', pts: ++this.pts, ptsCount: 1, message });
  }
  // Many people wrote in a channel while nobody was connected.
  crowd(channel: Person) {
    this.tooLong = true;
    this.announce(channel, { _: 'updateChannelTooLong', channelId: channel.id, pts: 1 });
  }
  private announce(person: Person, update: object) {
    const data = encode({ _: 'updates', date: seconds(), seq: 0, updates: [update], ...around([person]) });
    const live = [...this.conns].filter((conn) => conn.session);
    if (!live.length) this.waiting.push(data);
    for (const conn of live) this.send(conn, data, 3n);
  }
  drop() {
    for (const { socket } of this.conns) socket.destroy();
  }
  private send(conn: Conn, body: Buffer, kind = 1n) {
    let id = (((BigInt(Date.now()) << 32n) / 1000n) & ~3n) | kind;
    if (id <= this.last) id = ((this.last & ~3n) + 4n) | kind;
    this.last = id;
    const head = Buffer.alloc(32);
    conn.session!.copy(head, 8);
    head.writeBigUInt64LE(id, 16);
    head.writeUInt32LE(1, 24);
    head.writeUInt32LE(body.length, 28);
    const plain = Buffer.concat([head, body, randomBytes(12 + ((16 - ((44 + body.length) % 16)) % 16))]);
    const messageKey = sha('sha256', this.key.subarray(96, 128), plain).subarray(8, 24);
    const cipher = createAesIgeForMessage(crypto, this.key, messageKey, false);
    const frame = Buffer.concat([this.id, messageKey, cipher.encrypt(plain)]);
    if (!conn.socket.destroyed) conn.socket.write(Buffer.concat([u32(frame.length), frame]));
  }
  // No network until the returned function is called.
  async away() {
    const { port } = this.listener.address() as AddressInfo;
    this.close();
    return async () => {
      this.listener = net.createServer((socket) => this.accept(socket)).listen(port, '127.0.0.1');
      await once(this.listener, 'listening');
    };
  }
  close() {
    this.drop();
    this.listener.close();
  }
}

// An account that is already signed in.
export async function telegram(t: TestContext) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-telegram-'));
  process.env.CHATMIRROR_HOME = path.join(tmp, 'state');
  const server = new TelegramServer();
  server.listener.listen(0, '127.0.0.1');
  await once(server.listener, 'listening');
  const store = new Store();
  store.settings.mirror = path.join(tmp, 'mirror');
  store.add('demo', 'telegram', undefined, 30, 0);
  const app = { apiId: 1, apiHash: '0'.repeat(32) };
  // The library keeps the key that both sides agreed on.
  const signIn = async (dir: string) => {
    const seed = new TelegramClient({ ...app, storage: path.join(dir, 'telegram.session'), logLevel: 0 });
    const primaryDcs = server.options().defaultDcs;
    const session = { version: 3, self: null, primaryDcs, authKey: server.key };
    await seed.importSession(writeStringSession(session as any));
    await seed.destroy();
  };
  const dir = privateDir(sessionDir('demo'));
  fs.writeFileSync(path.join(dir, 'app.json'), JSON.stringify(app));
  await signIn(dir);
  const options = server.options();
  const sessions = new Sessions(store, async (_a, folder, hooks) => {
    if (!fs.readdirSync(folder).length) await signIn(folder);
    const client = new Telegram(folder, hooks);
    client.options = options;
    client.second = 20;
    return client;
  });
  t.after(async () => {
    await sessions.shutdown();
    store.close();
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  return {
    tmp,
    app,
    server,
    store,
    sessions,
    account: () => store.account('demo'),
    status: () => sessions.status(store.account('demo')),
    saved: () =>
      store
        .all<{ data: string }>("SELECT data FROM messages WHERE account='demo' ORDER BY rowid")
        .map((r) => JSON.parse(r.data).text as string),
  };
}
