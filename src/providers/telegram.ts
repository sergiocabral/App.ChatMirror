import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  FileLocation,
  InputMedia,
  getMarkedPeerId,
  MessageReactions,
  MtPeerNotFoundError,
  networkMiddlewares,
  PeersIndex,
  TelegramClient,
  tl,
  type Peer,
  type Message as TgMessage,
  type SentCode,
  type TelegramClientOptions,
} from '@mtcute/node';
import { atomic } from '../core/disk.ts';
import { sameEmoji } from '../modules/reactions.ts';
import {
  check,
  clean,
  dayMs,
  inTime,
  Gone,
  Later,
  LoginRequired,
  Refused,
  type Reaction,
  type ReactionChange,
  PublicError,
  type Chat,
  type Client,
  type FileInput,
  type Hooks,
  type Message,
  type Outgoing,
  type Pair,
  type Sent,
} from '../core/model.ts';

function contact(p: Peer): Chat {
  return {
    id: String(p.id),
    name: p.displayName || String(p.id),
    kind: p.type === 'user' ? 'user' : p.chatType,
    phone: p.type === 'user' ? p.phoneNumber || undefined : undefined,
  };
}
const temporary = (m: TgMessage) =>
  !!m.ttlPeriod ||
  m.isContentProtected ||
  (m.chat.type === 'chat' && m.chat.hasContentProtection) ||
  !!('media' in m.raw && m.raw.media && 'ttlSeconds' in m.raw.media && m.raw.media.ttlSeconds);
export const telegramMessage = (m: TgMessage) => (temporary(m) ? undefined : describe(m));
function describe(m: TgMessage): Message {
  const data = m.media;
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
    // Telegram also dates changes that nobody sees as an edit, such as a reaction.
    edited: m.hideEditMark ? undefined : m.editDate?.getTime(),
    changed: m.editDate?.getTime(),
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

// Seconds that Telegram asks to wait.
const delay = (e: tl.RpcError) => ('seconds' in e ? Number(e.seconds) : 0);
const duration = (seconds: number) =>
  seconds < 90
    ? `${seconds} seconds`
    : seconds < 5400
      ? `${Math.ceil(seconds / 60)} minutes`
      : `${Math.ceil(seconds / 3600)} hours`;
const refusals: Record<string, string> = {
  API_ID_INVALID: 'Telegram did not recognize this API ID and hash.',
  PHONE_NUMBER_INVALID: 'Telegram did not recognize this phone number.',
  PHONE_NUMBER_UNOCCUPIED: 'No Telegram account uses this phone number.',
  PHONE_NUMBER_BANNED: 'Telegram blocked this phone number.',
  USER_IS_BLOCKED: 'This person blocked you.',
  YOU_BLOCKED_USER: 'You blocked this person.',
  INPUT_USER_DEACTIVATED: 'This Telegram account was deleted.',
  PEER_FLOOD: 'Telegram limited your messages to people outside your contacts.',
  PRIVACY_PREMIUM_REQUIRED: 'This person only accepts messages from Telegram Premium.',
  MESSAGE_TOO_LONG: 'The message is too long for Telegram.',
  MEDIA_CAPTION_TOO_LONG: 'The text is too long for a message with a file.',
  REACTION_INVALID: 'This chat does not take this reaction.',
  REACTIONS_TOO_MANY: 'This message already has too many different reactions.',
  PREMIUM_ACCOUNT_REQUIRED: 'Only Telegram Premium can do this.',
  MESSAGE_ID_INVALID: 'Telegram no longer has this message.',
  MSG_ID_INVALID: 'Telegram no longer has this message.',
};
// The library sent the same message again, after a connection that was lost.
const duplicate = 'RANDOM_ID_DUPLICATE';
// Only what Telegram answered. A lost connection says nothing about the message or the login.
export function telegramRefusal(e: unknown, act = 'write') {
  if (!tl.RpcError.is(e) || ![400, 403, 406, 420].includes(e.code) || e.text === duplicate) return;
  if (delay(e)) return `Telegram asks to wait ${duration(delay(e))} before trying again.`;
  if (e.code === 403 && !refusals[e.text]) return `Telegram does not let you ${act} in this chat.`;
  return refusals[e.text] ?? `Telegram refused this request: ${e.text}.`;
}
// For a message, the library may also say this after it was sent.
const reactionRefusal = (e: unknown) =>
  e instanceof MtPeerNotFoundError
    ? 'This Telegram login does not know this chat.'
    : telegramRefusal(e, 'react');
// The library gives nothing at all for a message without reactions.
const unmarked = (id: number, chat: number) =>
  new MessageReactions(id, chat, { _: 'messageReactions', results: [] }, new PeersIndex());
// A wait asked during a download holds every other one too.
function postpone(e: unknown): never {
  throw tl.RpcError.is(e) && delay(e) ? new Later(delay(e) * 1000) : e;
}
const ended = (code: number, text: string) =>
  (code === 401 && text !== 'SESSION_PASSWORD_NEEDED') || text === 'AUTH_KEY_DUPLICATED';

export function telegramPrompts(pair?: Pair, expired = () => false) {
  const question = (text: string) => {
    if (!pair) throw new LoginRequired();
    return pair.ask(text, true);
  };
  return {
    phone: () => pair?.phone || question('Phone number: '),
    code: () => question('One-time login code sent by Telegram: '),
    password: () => question('Two-step verification password set in Telegram (no authenticator code): '),
    codeSentCallback: (sent: Pick<SentCode, 'type'>) => {
      check(sent.type !== 'email_required', 'Telegram asks for a login email first. Add it on your phone.');
      const place = sent.type === 'app' ? 'Look in the Telegram app on your phone.' : `Sent by ${sent.type}.`;
      pair?.show(place.replaceAll('_', ' '));
    },
    invalidCodeCallback: (type: 'code' | 'password') => {
      // The library would ask for the same code again.
      check(!expired(), 'This login code expired. Connect again to receive a new one.');
      pair?.show(`Telegram did not accept this ${type}. Try again.`);
    },
  };
}
export class Telegram implements Client {
  dir: string;
  hooks: Hooks;
  tg!: TelegramClient;
  // Where to connect, for a simulated server.
  options: Partial<TelegramClientOptions> = {};
  // Every wait counts in these. Tests make them shorter.
  second = 1000;
  closed = false;
  me?: number;
  private premium = false;
  // The standard reactions, as Telegram writes them.
  private standard: string[] = [];
  // A history page requested before a live update may arrive afterwards.
  liveDuringHistory?: Set<string>;
  abort = new AbortController();
  timer?: NodeJS.Timeout;
  private confirming = false;
  private expired = false;
  // Since when there is no connection.
  private away?: number;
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
        // They left while nobody was connected.
        else if (history && this.hooks.get(data.chat.id, data.id)?.reactions?.length)
          this.snapshot(unmarked(m.id, m.chat.id), history);
      }
      return true;
    } catch (e) {
      if (e instanceof PublicError) throw e;
      this.hooks.gap('A Telegram message could not be imported.');
      return false;
    }
  }
  async start(pair?: Pair) {
    const file = path.join(this.dir, 'app.json');
    if (pair) check(pair.apiId && pair.apiHash, 'Telegram API credentials are required.');
    else if (!fs.existsSync(file)) throw new LoginRequired();
    const { apiId, apiHash }: Pair = pair ?? JSON.parse(fs.readFileSync(file, 'utf8'));
    const tg = (this.tg = new TelegramClient({
      apiId: apiId!,
      apiHash: apiHash!,
      storage: path.join(this.dir, 'telegram.session'),
      logLevel: 0,
      network: {
        middlewares: [
          async (call, next) => {
            const answer = (await next(call)) as { _?: string };
            // After a long interruption, Telegram leaves out part of what happened.
            if (/ifferenceTooLong$/.test(answer?._ ?? '')) this.hooks.gap();
            return answer;
          },
          networkMiddlewares.onRpcError((_, e) => {
            this.expired = e.errorMessage === 'PHONE_CODE_EXPIRED';
            if (ended(e.errorCode, e.errorMessage)) void this.confirm();
          }),
          ...networkMiddlewares.basic({ internalErrors: { exceptErrors: [duplicate] } }),
        ],
      },
      ...this.options,
    }));
    // The library recovers from most of these. Look at the history again to be sure.
    tg.onError.add(() => {
      if (!this.closed) this.hooks.gap();
    });
    let me;
    try {
      me = await tg.start({
        ...telegramPrompts(pair, () => this.expired),
        abortSignal: this.abort.signal,
      });
    } catch (e) {
      if (!pair && tl.RpcError.is(e) && ended(e.code, e.text)) throw new LoginRequired();
      const reason = pair && telegramRefusal(e);
      throw reason ? new PublicError(reason) : e;
    }
    if (this.closed) return;
    if (pair) atomic(file, JSON.stringify({ apiId, apiHash }));
    this.me = me.id;
    this.premium = me.isPremium;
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
      if (this.closed) return;
      const online = state === 'connected' || state === 'updating';
      this.away = online ? undefined : (this.away ?? Date.now());
      this.hooks.status(state === 'updating' ? 'connected' : state === 'offline' ? 'retrying' : state);
      if (state === 'connected') void this.confirm();
    });
    this.timer = setInterval(() => void this.confirm(), 5 * 60000).unref();
  }
  // Nothing announces that the login was ended on the phone. The connection drops, and after the next one
  // the library only stops receiving.
  private async confirm() {
    if (this.confirming || this.closed || !this.me) return;
    this.confirming = true;
    try {
      await this.tg.call({ _: 'users.getUsers', id: [{ _: 'inputUserSelf' }] });
    } catch (e) {
      if (!this.closed && tl.RpcError.is(e) && ended(e.code, e.text)) this.hooks.stopped(true);
    } finally {
      this.confirming = false;
    }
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
    // Wait as long as Telegram asks and go on from the same place.
    const tg = this.tg.withParams({
      floodSleepThreshold: dayMs,
      maxRetryCount: 100,
      abortSignal: this.abort.signal,
    });
    const done = new Set<number>();
    // A conversation may change places while the list is read. Finish when a new list has nothing else.
    for (;;) {
      const list = [];
      for await (const d of tg.iterDialogs({ archived: 'keep' })) if (!done.has(d.peer.id)) list.push(d);
      if (this.closed || !list.length) return;
      this.hooks.contacts(list.map((d) => contact(d.peer)));
      for (const d of list) {
        done.add(d.peer.id);
        const id = String(d.peer.id),
          started = Date.now();
        // Its past stays open, for the day when the person wants it again.
        if (!this.hooks.wanted(id)) continue;
        const past = this.hooks.past(id);
        // The last day comes again, with its edits and reactions.
        const known = past && past.since <= since;
        const from = known ? Math.max(since, past.until - dayMs) : since;
        try {
          let complete = true;
          if (!d.lastMessage || d.lastMessage.date.getTime() >= from)
            for await (const m of tg.iterHistory(d.peer.id, { chunkSize: 100 })) {
              if (this.closed) return;
              if (m.date.getTime() < from) break;
              if (!(await this.accept(m, true))) complete = false;
              if (!this.hooks.wanted(id)) break;
            }
          if (complete) this.hooks.covered(id, known ? past.since : since, started);
        } catch (e) {
          if (this.closed || e instanceof PublicError) throw e;
          // A chat that no longer accepts you has no history to give.
          if (!telegramRefusal(e))
            this.hooks.gap('History unavailable in one or more Telegram conversations.');
        }
      }
    }
  }
  async resolve(target: string) {
    check(
      /^@[a-zA-Z0-9_]{4,32}$/.test(target) || /^\+[1-9]\d{6,14}$/.test(target),
      'Use @username or an international phone number.',
    );
    await this.online();
    const tg = this.tg.withParams({ abortSignal: this.limit() });
    try {
      const p = await tg.getPeer(target.startsWith('+') ? await tg.resolvePhoneNumber(target) : target);
      return contact(p);
    } catch (e) {
      if (e instanceof MtPeerNotFoundError || (tl.RpcError.is(e) && e.code === 400))
        throw new PublicError('No Telegram account found with this name or number.');
      throw new PublicError(telegramRefusal(e) ?? 'Telegram did not answer. Nothing was sent.');
    }
  }
  private limit() {
    return AbortSignal.any([this.abort.signal, AbortSignal.timeout(60 * this.second)]);
  }
  // The library sends what it was given on its next connection, even after a cancel. Without one, it gets
  // nothing.
  private async online() {
    const end = Date.now() + 60 * this.second;
    while (this.away || this.closed) {
      if (this.closed || Date.now() > end) throw new Refused('No connection to Telegram. Nothing was sent.');
      await sleep(this.second / 2);
    }
  }
  private async upload(f: FileInput) {
    const photo = ['image/jpeg', 'image/png'].includes(f.mime);
    // A file alone delivers nothing, so it does not wait for ever either.
    const lost = new AbortController();
    const watch = setInterval(() => {
      if (this.away && Date.now() - this.away > 60 * this.second) lost.abort();
    }, this.second);
    const file = await this.tg
      .uploadFile({
        file: fs.createReadStream(f.path),
        fileName: f.name,
        fileMime: f.mime,
        fileSize: fs.statSync(f.path).size,
        requireExtension: photo,
        abortSignal: AbortSignal.any([this.abort.signal, lost.signal]),
      })
      .catch((e) => {
        throw new Refused(telegramRefusal(e) ?? 'The file did not reach Telegram. Nothing was sent.');
      })
      .finally(() => clearInterval(watch));
    return photo ? InputMedia.photo(file) : InputMedia.document(file, { fileName: f.name });
  }
  async send(o: Outgoing): Promise<Sent> {
    const peer = Number(o.chat.id),
      replyTo = o.reply && Number(o.reply.id),
      caption = o.text;
    let result: TgMessage | undefined;
    try {
      await this.online();
      const media = o.attachment && (await this.upload(o.attachment));
      await this.online();
      const abortSignal = this.limit();
      result = media
        ? await this.tg.sendMedia(peer, media, { replyTo, caption, abortSignal })
        : await this.tg.sendText(peer, o.text, { replyTo, abortSignal });
    } catch (e) {
      if (e instanceof Refused) throw e;
      const reason = telegramRefusal(e);
      if (reason) throw new Refused(reason);
      // Telegram has the message, and only its first answer was lost.
      if (!tl.RpcError.is(e, duplicate)) throw e;
      const recent = await this.tg.withParams({ abortSignal: this.limit() }).getHistory(peer, { limit: 20 });
      result = recent.find((m) => m.isOutgoing && m.text === o.text && !m.media === !o.attachment);
      if (!result) throw e;
    }
    return { ...describe(result), temporary: temporary(result) || undefined };
  }
  private async emojis(tg: TelegramClient) {
    if (!this.standard.length) {
      const all = await tg.call({ _: 'messages.getAvailableReactions', hash: 0 });
      if (all._ === 'messages.availableReactions')
        this.standard = all.reactions
          .filter((r) => !r.inactive && (!r.premium || this.premium))
          .map((r) => r.reaction);
    }
    return this.standard;
  }
  async reactions({ id }: Chat) {
    // There they are tags, which stay out of the archive.
    if (Number(id) === this.me) return [];
    await this.online();
    const tg = this.tg.withParams({ abortSignal: this.limit() });
    try {
      const all = await this.emojis(tg);
      if (Number(id) > 0) return all;
      const { full } = await tg.getFullChat(Number(id));
      // The library itself forgets the ones of a small group.
      const taken = 'availableReactions' in full ? full.availableReactions : undefined;
      if (taken?._ === 'chatReactionsAll') return all;
      if (taken?._ !== 'chatReactionsSome') return [];
      const some = taken.reactions.flatMap((r) => (r._ === 'reactionEmoji' ? r.emoticon : []));
      return all.filter((emoji) => some.includes(emoji));
    } catch (e) {
      throw new PublicError(reactionRefusal(e) ?? 'Telegram did not answer. Try again.');
    }
  }
  async react(m: Message, emoji: string | null) {
    const chat = Number(m.chat.id),
      id = Number(m.id);
    check(chat !== this.me, 'This chat takes no reactions from here.');
    await this.online();
    const tg = this.tg.withParams({ abortSignal: this.limit() });
    try {
      const known = emoji && (await this.emojis(tg)).find((other) => sameEmoji(other, emoji));
      if (emoji && !known) throw new Refused(refusals.REACTION_INVALID);
      const result = await tg.call({
        _: 'messages.sendReaction',
        peer: await tg.resolvePeer(chat),
        msgId: id,
        reaction: known ? [{ _: 'reactionEmoji', emoticon: known }] : [],
      });
      tg.handleClientUpdate(result);
    } catch (e) {
      // This one was already there.
      if (!tl.RpcError.is(e, 'MESSAGE_NOT_MODIFIED')) {
        const reason = reactionRefusal(e);
        throw reason ? new Refused(reason) : e;
      }
    }
    // With the ones of everybody else. The reaction is already there, even if nobody answers this.
    const [now] = await tg.getMessages(chat, id).catch(() => []);
    if (now) this.snapshot(now.reactions ?? unmarked(id, chat));
  }
  async download(m: Message) {
    const [source] = await this.tg.getMessages(Number(m.chat.id), Number(m.id)).catch(postpone);
    const media = source && telegramMessage(source)?.media && source.media;
    if (!(media instanceof FileLocation)) throw new Gone('Attachment unavailable.');
    const chunks = this.tg.downloadAsIterable(media);
    return (async function* () {
      try {
        yield* chunks;
      } catch (e) {
        postpone(e);
      }
    })();
  }
  async close(logout: boolean) {
    this.closed = true;
    clearInterval(this.timer);
    this.abort.abort();
    if (!this.tg) return;
    try {
      if (logout) await inTime(this.tg.logOut(), 10 * this.second);
    } finally {
      await this.tg.destroy();
    }
  }
}
