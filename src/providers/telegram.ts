import fs from 'node:fs';
import path from 'node:path';
import {
  FileLocation,
  InputMedia,
  getMarkedPeerId,
  MessageReactions,
  TelegramClient,
  type tl,
  type PeersIndex,
  type Peer,
  type Message as TgMessage,
} from '@mtcute/node';
import { atomic } from '../core/disk.ts';
import {
  check,
  clean,
  type Reaction,
  type ReactionChange,
  PublicError,
  type Chat,
  type Client,
  type Hooks,
  type Message,
  type Outgoing,
  type Pair,
} from '../core/model.ts';

function contact(p: Peer): Chat {
  return {
    id: String(p.id),
    name: p.displayName || String(p.id),
    kind: p.type === 'user' ? 'user' : p.chatType,
    phone: p.type === 'user' ? p.phoneNumber || undefined : undefined,
  };
}
export function telegramMessage(m: TgMessage): Message | undefined {
  const data = m.media;
  if (
    m.ttlPeriod ||
    m.isContentProtected ||
    ('media' in m.raw && m.raw.media && 'ttlSeconds' in m.raw.media && m.raw.media.ttlSeconds)
  )
    return;
  const photo = data?.type === 'photo';
  const attachment =
    data instanceof FileLocation
      ? {
          name:
            ('fileName' in data && typeof data.fileName === 'string' && data.fileName) ||
            String(m.id) + (photo ? '.jpg' : '.bin'),
          mime:
            'mimeType' in data && typeof data.mimeType === 'string'
              ? data.mimeType
              : photo
                ? 'image/jpeg'
                : 'application/octet-stream',
          size: data.fileSize,
        }
      : undefined;
  return {
    chat: contact(m.chat),
    from: m.sender.displayName || String(m.sender.id),
    mine: m.isOutgoing,
    id: String(m.id),
    at: m.date.getTime(),
    text: m.text || (!attachment ? `[${data?.type || 'service message'}]` : ''),
    edited: m.editDate?.getTime(),
    media: attachment,
    replyTo: m.replyToMessage?.id ? String(m.replyToMessage.id) : undefined,
  };
}

function emojiKey(value: tl.TypeReaction) {
  switch (value._) {
    case 'reactionEmoji':
      return clean(value.emoticon).trim().slice(0, 128);
    case 'reactionPaid':
      return 'paid:⭐';
    case 'reactionCustomEmoji':
      return 'custom:' + value.documentId.toString();
    case 'reactionEmpty':
      return '';
  }
}

// The server may provide only counts or a subset of visible reactors. Never
// generate individual removal events by diffing two short lists of peers.
export function telegramReactions(data: MessageReactions, me?: number): ReactionChange | undefined {
  if (data.raw.reactionsAsTags) return;
  const counts = new Map<string, Reaction>();
  for (const entry of data.reactions) {
    const emoji = emojiKey(entry.raw.reaction);
    if (!emoji || !Number.isSafeInteger(entry.count) || entry.count < 1) continue;
    const group: Reaction = { emoji, count: entry.count, actors: [] };
    if (entry.order != null && !entry.isPaid) group.actors.push({ id: 'me' });
    counts.set(emoji, group);
  }
  const identify = (emoji: string, peer: tl.TypePeer, mine?: boolean, date?: number) => {
    const group = counts.get(emoji);
    if (!group) return;
    const number = getMarkedPeerId(peer);
    const id = mine || me === number ? 'me' : String(number);
    if (!data.usersVisible && id !== 'me') return;
    const existing = group.actors.find((a) => a.id === id);
    const at = date && date > 0 && Number.isSafeInteger(date) && date <= 8.64e12 ? date * 1000 : undefined;
    if (existing) {
      if (at) existing.at = at;
      return;
    }
    if (group.actors.length >= group.count) return;
    let name: string | undefined;
    if (id !== 'me' && data._peers.has(peer)) {
      const p = data._peers.get(peer);
      if (p._ === 'user') name = [p.firstName, p.lastName].filter(Boolean).join(' ');
      else if ('title' in p) name = p.title;
    }
    group.actors.push({ id, at, name: name ? clean(name).slice(0, 256) : undefined });
  };
  for (const r of data.raw.recentReactions ?? []) identify(emojiKey(r.reaction), r.peerId, r.my, r.date);
  for (const r of data.raw.topReactors ?? [])
    if (!r.anonymous && r.peerId) identify('paid:⭐', r.peerId, r.my);
  const reactions = [...counts.values()].sort((a, b) => a.emoji.localeCompare(b.emoji));
  for (const g of reactions) g.actors.sort((a, b) => a.id.localeCompare(b.id));
  return { type: 'snapshot', observedAt: Date.now(), partial: data.raw.min || undefined, reactions };
}

export function telegramPrompts(pair?: Pair) {
  const question = (text: string) => {
    check(pair, 'Reconnect in the local menu.');
    return pair.ask(text, true);
  };
  return {
    phone: () => pair?.phone || question('Phone number: '),
    code: () => question('One-time login code sent by Telegram: '),
    password: () => question('Two-step verification password set in Telegram (no authenticator code): '),
  };
}
export class Telegram implements Client {
  dir: string;
  hooks: Hooks;
  tg!: TelegramClient;
  closed = false;
  me?: number;
  // A history page requested before a live update may arrive afterwards.
  liveDuringHistory?: Set<string>;
  abort = new AbortController();
  constructor(dir: string, hooks: Hooks) {
    this.dir = dir;
    this.hooks = hooks;
  }
  snapshot(data: MessageReactions, history = false) {
    const key = data.chatId + '/' + data.messageId;
    if (this.closed || (history && this.liveDuringHistory?.has(key))) return;
    const change = telegramReactions(data, this.me);
    if (!change) return;
    if (!history) this.liveDuringHistory?.add(key);
    this.hooks.react(String(data.chatId), String(data.messageId), change);
  }
  updateReactions(update: tl.TypeUpdate, peers: PeersIndex) {
    if (this.closed || update._ !== 'updateMessageReactions') return;
    try {
      this.snapshot(
        new MessageReactions(update.msgId, getMarkedPeerId(update.peer), update.reactions, peers),
      );
    } catch {
      this.hooks.gap('A Telegram reaction update could not be imported.');
    }
  }
  async accept(m: TgMessage, history = false) {
    try {
      const data = telegramMessage(m);
      if (data && !this.closed) {
        await this.hooks.receive(data, history);
        if (m.reactions) this.snapshot(m.reactions, history);
      }
    } catch (e) {
      if (e instanceof PublicError) throw e;
      this.hooks.gap('A Telegram message could not be imported.');
    }
  }
  async start(pair?: Pair) {
    const api = path.join(this.dir, 'app.json');
    if (pair) {
      check(pair.apiId && pair.apiHash, 'Telegram API credentials are required.');
      atomic(api, JSON.stringify({ apiId: pair.apiId, apiHash: pair.apiHash }));
    }
    const { apiId, apiHash } = JSON.parse(fs.readFileSync(api, 'utf8'));
    const tg = (this.tg = new TelegramClient({
      apiId,
      apiHash,
      storage: path.join(this.dir, 'telegram.session'),
      logLevel: 0,
    }));
    tg.onError.add(() => {
      if (!this.closed) this.hooks.gap('Telegram connection or update error.');
    });
    const me = await tg.start({
      ...telegramPrompts(pair),
      abortSignal: this.abort.signal,
    });
    if (this.closed) return;
    this.me = me.id;
    this.hooks.ready(String(me.id));
    tg.onRawUpdate.add(({ update, peers }) => this.updateReactions(update, peers));
    const ingest = (m: TgMessage) => {
      void this.accept(m).catch(() => this.hooks.gap('Telegram update paused.'));
    };
    tg.onNewMessage.add(ingest);
    tg.onEditMessage.add(ingest);
    tg.onDeleteMessage.add((m) => {
      if (!this.closed)
        this.hooks.deleted(m.channelId == null ? undefined : String(m.channelId), m.messageIds.map(String));
    });
    tg.onConnectionState.add((state) => {
      if (!this.closed) this.hooks.status(String(state));
    });
  }
  async history(since: number) {
    this.liveDuringHistory = new Set();
    try {
      await this.importHistory(since);
    } finally {
      this.liveDuringHistory = undefined;
    }
  }
  private async importHistory(since: number) {
    for await (const d of this.tg.iterDialogs({ archived: 'keep' })) {
      if (this.closed) return;
      try {
        this.hooks.contacts([contact(d.peer)]);
        if (d.lastMessage && d.lastMessage.date.getTime() < since) continue;
        for await (const m of this.tg.iterHistory(d.peer.id, { chunkSize: 50 })) {
          if (this.closed) return;
          if (m.date.getTime() < since) break;
          await this.accept(m, true);
        }
      } catch (e) {
        if (e instanceof PublicError) throw e;
        if (!this.closed) this.hooks.gap('History unavailable in one or more Telegram conversations.');
      }
    }
  }
  async resolve(target: string) {
    check(
      /^@[a-zA-Z0-9_]{4,32}$/.test(target) || /^\+[1-9]\d{6,14}$/.test(target),
      'Use @username or an international phone number.',
    );
    const p = await this.tg.getPeer(
      target.startsWith('+') ? await this.tg.resolvePhoneNumber(target) : target,
    );
    return contact(p);
  }
  async send(o: Outgoing) {
    const peer = Number(o.chat.id),
      opts = { replyTo: o.reply ? Number(o.reply.id) : undefined };
    const f = o.attachment;
    let result: TgMessage;
    if (f) {
      const params = { fileName: f.name, fileMime: f.mime, fileSize: fs.statSync(f.path).size };
      const file = fs.createReadStream(f.path);
      const data = ['image/jpeg', 'image/png'].includes(f.mime)
        ? InputMedia.photo(file, params)
        : InputMedia.document(file, params);
      result = await this.tg.sendMedia(peer, data, { ...opts, caption: o.text });
    } else result = await this.tg.sendText(peer, o.text, opts);
    const m = telegramMessage(result);
    check(m, 'Message is not eligible for local archiving.');
    return m;
  }
  async download(m: Message) {
    const [source] = await this.tg.getMessages(Number(m.chat.id), Number(m.id));
    check(
      source && source.media instanceof FileLocation && telegramMessage(source)?.media,
      'Attachment unavailable.',
    );
    return this.tg.downloadAsNodeStream(source.media);
  }
  async close(logout: boolean) {
    this.closed = true;
    this.abort.abort();
    if (!this.tg) return;
    try {
      if (logout) await this.tg.logOut();
    } finally {
      await this.tg.destroy();
    }
  }
}
