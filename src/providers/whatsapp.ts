import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pino } from 'pino';
import qr from 'qrcode-terminal';
import {
  makeWASocket,
  useSqliteAuthState,
  DisconnectReason,
  downloadMediaMessage,
  generateMessageIDV2,
  getHistoryMsg,
  PROCESSABLE_HISTORY_TYPES,
  proto,
  jidNormalizedUser,
  Browsers,
  type BaileysEventMap,
  type BinaryNode,
  type UserFacingSocketConfig,
  type WAMediaUploadFunction,
  type WAMessage,
  type AnyMessageContent,
  type MiscMessageGenerationOptions,
  type WAMessageKey,
  type WASocket,
} from '@whiskeysockets/baileys';
import { atomic } from '../core/disk.ts';
import type { Arrival, Author } from '../modules/arrivals.ts';
import {
  check,
  clean,
  dayMs,
  inTime,
  Gone,
  Later,
  NoAnswer,
  PublicError,
  Refused,
  Uncertain,
  type Chat,
  type Client,
  type Hooks,
  type Message,
  type Outgoing,
  type Pair,
  type Sent,
} from '../core/model.ts';
import { messageBody, messageContext, messageFile, messageText, silent } from './whatsapp-text.ts';

export const whatsappBrowser = (fullHistory: boolean, byNumber: boolean) =>
  byNumber || !fullHistory ? Browsers.ubuntu('Chrome') : Browsers.macOS('Desktop');

const onlyThere = 'too old, it may still open on the phone';
// After so many copies in a row that open nowhere else, the phone is left alone.
const enough = 10;
const statusOf = (error: unknown) =>
  (error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
// WhatsApp keeps files for some weeks. Then the address expires, and in the end the file is deleted.
const tooOld = (error: unknown) => [403, 404, 410].includes(statusOf(error)!);
// Why the phone does not send a file, by the name or the number of the reason.
function denied(error: Error) {
  const reason = /re-upload.*\((.*)\)/.exec(error.message)?.[1];
  if (!reason) return error;
  if (['NOT_FOUND', '2'].includes(reason)) return new Gone('no longer on the phone');
  return new PublicError('the phone could not send it (' + reason + ')');
}

export function pairingFailure(error: unknown) {
  const e = error as { message?: string; data?: number | string } | undefined;
  const code = Number(e?.data || statusOf(error));
  const why = String(e?.message || '');
  if (code === 429 || /rate.overlimit|too.many/i.test(why))
    return 'WhatsApp rate limit. Wait before requesting another code.';
  if (code === 400 || /bad.request/i.test(why))
    return 'WhatsApp declined the pairing request. Check the international number or use QR.';
  return (
    'WhatsApp pairing unavailable' +
    (Number.isInteger(code) && code >= 400 && code <= 599 ? ' (' + code + ')' : '') +
    '. Try QR or check connectivity.'
  );
}

const logger = pino({ level: 'silent' });
const direct = (jid: string) => jid.endsWith('@s.whatsapp.net');
function contact(id: string, name?: string | null): Chat {
  return {
    id,
    name: name || id,
    phone: direct(id) ? id.split('@')[0] : undefined,
    kind: id.endsWith('@g.us') ? 'group' : id.endsWith('@newsletter') ? 'channel' : 'user',
  };
}
const key = (m: Message): WAMessageKey => ({
  id: m.id,
  remoteJid: m.chat.id,
  fromMe: m.mine,
  participant: m.senderId,
});
// A reaction finds the messages of these by a number that is not kept here.
const numbered = /@(newsletter|broadcast)$/;
// A message from someone's broadcast list belongs to the conversation with that person.
const placed = (k: WAMessageKey): WAMessageKey =>
  k.participant && !k.fromMe && k.remoteJid?.endsWith('@broadcast') && k.remoteJid !== 'status@broadcast'
    ? { ...k, remoteJid: jidNormalizedUser(k.participant), participant: undefined }
    : k;
function content(raw: WAMessage) {
  const { key: k, message } = raw;
  if (!k?.id || !k.remoteJid || k.remoteJid === 'status@broadcast' || raw.isGroupStatus) return;
  if (raw.ephemeralDuration || raw.ephemeralStartTimestamp) return;
  return messageBody(message);
}

export function whatsappMessage(raw: WAMessage, temporary = false): Message | undefined {
  const b = content(raw),
    k = placed(raw.key);
  if (!b || !k.id || !k.remoteJid || silent.some((type) => b[type])) return;
  const { type, file } = messageFile(b) ?? {};
  const ctx = messageContext(b);
  if (!temporary && (ctx?.expiration || (file && 'viewOnce' in file && file.viewOnce))) return;
  const m: Message = {
    id: k.id,
    chat: contact(k.remoteJid),
    at: Number(raw.messageTimestamp) * 1000,
    mine: !!k.fromMe,
    from: k.fromMe ? 'Me' : raw.pushName || k.participant || k.remoteJid,
    senderId: k.participant || undefined,
    text: messageText(b) ?? '',
    replyTo: ctx?.stanzaId || undefined,
  };
  if (type && file) {
    const mime = file.mimetype || 'application/octet-stream';
    const fileName = 'fileName' in file && file.fileName;
    const name = fileName || `${k.id}.${mime.split('/')[1]?.split(';')[0] || 'bin'}`;
    m.media = { name, mime, size: Number(file.fileLength) || undefined };
    // Keep just the download material privately, excluding quoted messages, captions and thumbnails.
    const { url, directPath, mediaKey, fileSha256, fileEncSha256, fileLength } = file;
    m.pointer = Buffer.from(
      proto.WebMessageInfo.encode({
        key: raw.key,
        message: {
          [type]: { url, directPath, mediaKey, fileSha256, fileEncSha256, fileLength, mimetype: mime },
        },
      }).finish(),
    ).toString('base64');
  }
  if (!m.text && !m.media) {
    // Group keys often travel with the first message of a person, or alone.
    const keys = Object.keys(b).filter((k) => !/SenderKeyDistributionMessage$/i.test(k));
    if (keys.length < Object.keys(b).length && !keys.some((k) => k.endsWith('Message'))) return;
    m.text = '[' + (keys.find((k) => k.endsWith('Message')) || 'message') + ']';
  }
  return m;
}
// In the history, some phones name the author of a group message outside its key. The phone needs it there to
// find a file again.
const signed = (raw: WAMessage): WAMessage =>
  raw.participant && !raw.key?.participant
    ? { ...raw, key: { ...raw.key, participant: raw.participant } }
    : raw;
// The phone's history brings an edited message inside its last edit.
function edited(raw: WAMessage): Message | undefined {
  const change = (raw.message?.editedMessage?.message ?? raw.message)?.protocolMessage;
  if (change?.type !== proto.Message.ProtocolMessage.Type.MESSAGE_EDIT) return;
  const m = whatsappMessage({
    ...raw,
    key: { ...raw.key, id: change.key?.id || raw.key.id },
    message: change.editedMessage,
  });
  return m && { ...m, edited: Number(change.timestampMs) || m.at };
}

// Baileys uses the outer key for the original and reaction.key for the
// reactor. History may also contain a standalone envelope in the reverse shape.
export function whatsappReaction(
  react: Hooks['react'],
  target: WAMessageKey,
  reaction: proto.IReaction,
  name?: string | null,
  sentAt?: number,
) {
  const chat = target.remoteJid,
    k = reaction.key;
  if (!target.id || !chat || !k || chat.endsWith('@broadcast') || chat.endsWith('@newsletter')) return;
  const actor = k.fromMe ? 'me' : jidNormalizedUser(chat.endsWith('@g.us') ? k.participant || '' : chat);
  if (!actor) return;
  const at = Number(reaction.senderTimestampMs) || sentAt;
  const emoji = reaction.text ? clean(reaction.text).trim() : null;
  if (emoji === '' || (emoji && emoji.length > 128)) return;
  react(chat, target.id, {
    type: 'actor',
    emoji,
    eventId: k.id || undefined,
    observedAt: Date.now(),
    actor: {
      id: actor,
      name: !k.fromMe && name ? clean(name).slice(0, 256) : undefined,
      at: at && Number.isSafeInteger(at) && at > 0 && at <= 8.64e15 ? at : undefined,
    },
  });
}

function reactionArrivals(
  target: WAMessageKey,
  reaction: proto.IReaction,
  name?: string | null,
  at?: number,
) {
  const items: Arrival[] = [];
  const add: Hooks['react'] = (chat, id, change) => items.push({ type: 'reaction', chat, id, change });
  whatsappReaction(add, target, reaction, name, at);
  return items;
}
// Everything worth archiving in a message, in order.
export function whatsappArrivals(raw: WAMessage, history: boolean): Arrival[] {
  const reaction = content(raw)?.reactionMessage,
    k = placed(raw.key);
  if (reaction)
    return reactionArrivals(
      { id: reaction.key?.id, remoteJid: k.remoteJid },
      { ...reaction, key: raw.key },
      raw.pushName,
      Number(raw.messageTimestamp) * 1000,
    );
  const message = whatsappMessage(raw);
  if (!message) return [];
  return [
    { type: 'message', message, history },
    ...(raw.reactions ?? []).flatMap((reaction) => reactionArrivals(k, reaction)),
  ];
}
const author = ({ fromMe, participant, participantAlt }: WAMessageKey): Author => ({
  mine: !!fromMe,
  ids: [participant, participantAlt].filter((id) => !!id) as string[],
});
const deletion = ({ remoteJid, id }: WAMessageKey, by?: Author): Arrival[] =>
  remoteJid && id ? [{ type: 'deleted', chat: remoteJid, id, at: Date.now(), by }] : [];
type Named = { id?: string | null; name?: string | null; subject?: string | null; notify?: string | null };
const named = (list: Named[]): Arrival => ({
  type: 'contacts',
  chats: list.flatMap((c) => (c.id ? contact(c.id, c.name || c.subject) : [])),
});
const nicknames = (list: Named[]): Arrival => ({
  type: 'names',
  names: list.flatMap((c) => (c.id && c.notify ? [[c.id, c.notify] as [string, string]] : [])),
});
const refusal = (code?: string | null, what = 'message') =>
  code === '463'
    ? `WhatsApp refused this ${what}. This account may be limited from starting new conversations.`
    : `WhatsApp refused this ${what}${/^\d{3}$/.test(code ?? '') ? ' (' + code + ')' : ''}.`;

// Whoever left a group, or was removed from it, is told nothing about it.
const outside = (error: any) =>
  [401, 403, 404].includes(error?.data)
    ? new Refused('WhatsApp does not let you write in this group.')
    : undefined;

// What a linked device has to remember by itself: how long messages last in a chat and since when, both in
// seconds, and each part of the past that the phone announced and is not in the queue yet. An empty one is gone.
type Notes = { timers: Record<string, [last: number, since: number]>; parts: Record<string, string> };
type Timer = 'ephemeralExpiration' | 'ephemeralSettingTimestamp' | 'conversationTimestamp';
type Timed = Pick<proto.IConversation, Timer> & { id?: string | null };
type History = BaileysEventMap['messaging-history.set'];
// Seconds that the phone gets to answer.
const patience = { least: 20, most: 120 };
const { ON_DEMAND, RECENT, FULL } = proto.HistorySync.HistorySyncType;
const {
  COMPLETE_AND_NO_MORE_MESSAGE_REMAIN_ON_PRIMARY,
  COMPLETE_ON_DEMAND_SYNC_WITH_MORE_MSG_ON_PRIMARY_BUT_NO_ACCESS,
} = proto.Conversation.EndOfHistoryTransferType;
export class WhatsApp implements Client {
  hooks: Hooks;
  dir: string;
  socket?: WASocket;
  db?: Awaited<ReturnType<typeof useSqliteAuthState>>;
  closed = false;
  connected = false;
  all: boolean;
  // Where to connect, for a simulated server.
  options: Partial<UserFacingSocketConfig> = {};
  // Every wait counts in these. Tests make them shorter.
  second = 1000;
  abort = new AbortController();
  // The linked number. Events may still come after the login file is closed.
  private me = '';
  // The first login brings most of the past by itself, in parts.
  private first = false;
  private settling = 0;
  private lastPart = 0;
  // Parts of the past that the library is downloading, by when they were announced.
  private coming = new Map<string, number>();
  // Questions about the past. A phone that takes long to answer gets more time.
  private asked = new Map<string, { left: number; chat: string; at: number; probe: boolean }>();
  private patience = patience.least;
  // Whether somebody was waiting for this answer.
  private answered?: (page: History) => boolean;
  // Attachments that WhatsApp no longer has, each with its turn at the phone, when the phone was asked and an
  // answer that came late.
  private expired = new Map<
    string,
    { turn: number; asked: number; tries: number; late?: WAMessage | PublicError }
  >();
  private phoneAnswers = true;
  // How many copies in a row came from the phone locked for everyone else.
  private locked = 0;
  // The next free turn and the last one that was used.
  private phoneFree = 0;
  private phoneTurn = 0;
  constructor(dir: string, hooks: Hooks, all = false) {
    this.dir = dir;
    this.hooks = hooks;
    this.all = all;
  }
  private keep(items: Arrival[]) {
    if (this.me && items.length) this.hooks.arrive(this.me, items);
  }
  // What to archive from each event of the library.
  private takes: { [E in keyof BaileysEventMap]?: (data: BaileysEventMap[E]) => void } = {
    'messages.upsert': ({ messages, type }) => {
      messages.forEach((raw) => this.announce(raw));
      this.keep(messages.flatMap((raw) => whatsappArrivals(raw, type === 'append')));
    },
    'messages.update': (changes) => changes.forEach((change) => this.takeUpdate(change)),
    'messages.reaction': (changes) =>
      this.keep(changes.flatMap(({ key, reaction }) => reactionArrivals(placed(key), reaction))),
    // In a group, each person confirms a message.
    'message-receipt.update': (changes) => {
      for (const { key: k } of changes) if (k.fromMe && k.id) this.hooks.outcome(k.id);
    },
    'messages.delete': (data) => {
      if ('keys' in data) this.keep(data.keys.flatMap((k) => deletion(k)));
    },
    'messaging-history.set': (data) => this.takeHistory(data),
    'contacts.upsert': (contacts) => this.keep([named(contacts), nicknames(contacts)]),
    'chats.upsert': (chats) => {
      this.takeTimers(chats);
      this.keep([named(chats)]);
    },
    'chats.update': (chats) => this.takeTimers(chats),
    'groups.upsert': (groups) => this.keep([named(groups)]),
    'groups.update': (groups) => this.keep([named(groups.filter((group) => group.subject))]),
  };
  // An earlier connection may still end a download, so nobody keeps a copy in memory.
  private notes(change?: (notes: Notes) => void) {
    const file = path.join(this.dir, 'notes.json');
    let before = '';
    const notes: Notes = { timers: {}, parts: {} };
    try {
      before = fs.readFileSync(file, 'utf8');
      Object.assign(notes, JSON.parse(before));
    } catch {
      // There is none yet, or it is damaged. The account matters more.
    }
    change?.(notes);
    const after = JSON.stringify(notes);
    if (change && after !== before) atomic(file, after);
    return notes;
  }
  private takeTimers(chats: Timed[]) {
    // What the phone left out also reads as null, but only a field of its own means that they stay.
    const known = chats.filter(
      (c) => c.id && c.ephemeralExpiration !== undefined && Object.hasOwn(c, 'ephemeralExpiration'),
    );
    if (!known.length) return;
    this.notes(({ timers }) => {
      for (const c of known) {
        const since = Number(c.ephemeralSettingTimestamp || c.conversationTimestamp) || Date.now() / 1000;
        if (since >= (timers[c.id!]?.[1] ?? 0)) timers[c.id!] = [c.ephemeralExpiration || 0, since];
      }
    });
  }
  private async timer(chat: string) {
    const { signalRepository, groupMetadata } = this.socket!;
    if (chat.endsWith('@g.us')) return (await groupMetadata(chat)).ephemeralDuration;
    const { timers } = this.notes();
    if (!Object.keys(timers).length) return;
    const { lidMapping } = signalRepository;
    const other = await (chat.endsWith('@lid') ? lidMapping.getPNForLID(chat) : lidMapping.getLIDForPN(chat));
    // Each choice names only one address of the person. The newest counts.
    const [newest] = [timers[chat], timers[jidNormalizedUser(other ?? '')]]
      .filter((timer) => !!timer)
      .sort((a, b) => b[1] - a[1]);
    return newest?.[0] || undefined;
  }
  // The oldest part only matters to someone who wants everything.
  private wants(type: number) {
    return PROCESSABLE_HISTORY_TYPES.includes(type) && (this.all || type !== FULL);
  }
  // The library confirms a part of the past before it downloads it, and never asks for it again.
  private announce(raw: WAMessage) {
    const part = raw.key.fromMe && raw.message && getHistoryMsg(raw.message);
    if (!part || part.syncType === ON_DEMAND || !this.wants(part.syncType ?? 0)) return;
    const id = raw.key.id!;
    // The library hands this field over with the content, which tells one part from another.
    part.peerDataRequestSessionId = id;
    if (this.notes().parts[id]) return;
    const data = Buffer.from(proto.WebMessageInfo.encode(raw).finish()).toString('base64');
    this.notes(({ parts }) => {
      parts[id] = data;
    });
    this.lastPart = Date.now();
    this.coming.set(id, this.lastPart);
    this.hooks.gap();
  }
  // Go back to the parts that an interruption left behind.
  private async recover() {
    for (const [id, data] of Object.entries(this.notes().parts)) {
      if (!data) continue;
      this.abort.signal.throwIfAborted();
      const since = this.coming.get(id);
      if (!since || Date.now() - since > 120 * this.second)
        try {
          const raw = proto.WebMessageInfo.decode(Buffer.from(data, 'base64')) as WAMessage;
          await this.socket!.upsertMessage(raw, 'append');
        } catch (error) {
          if (tooOld(error)) this.notes(({ parts }) => (parts[id] = ''));
          else this.hooks.gap('Part of the history could not be downloaded.');
        }
      // The library may still be busy with this one.
      if (this.notes().parts[id]) this.hooks.gap();
    }
  }
  private takeHistory(data: History) {
    const { contacts, chats, syncType, peerDataRequestSessionId: request } = data;
    const messages = data.messages.map(signed);
    this.takeTimers(chats);
    const temporary = new Set(chats.filter((c) => c.ephemeralExpiration).map((c) => c.id));
    this.keep([
      named([...contacts, ...chats]),
      nicknames(contacts),
      // The newest comes first.
      ...messages.toReversed().flatMap((raw): Arrival[] => {
        const message = !temporary.has(raw.key?.remoteJid) && edited(raw);
        return message ? [{ type: 'message', message, history: true }] : whatsappArrivals(raw, true);
      }),
    ]);
    if (syncType !== ON_DEMAND) {
      this.lastPart = Date.now();
      if (request && this.notes().parts[request]) this.notes(({ parts }) => delete parts[request]);
      return;
    }
    const question = this.asked.get(request ?? '');
    const awaited = this.answered?.(data);
    if (!question) return;
    this.asked.delete(request!);
    const seconds = (2 * (Date.now() - question.left)) / this.second;
    this.patience = Math.min(Math.max(seconds, patience.least), patience.most);
    // Nobody waits anymore, and the conversation does not end where it seemed to.
    const first = Math.min(...messages.map((m) => Number(m.messageTimestamp) * 1000 || Infinity));
    if (!awaited && !question.probe && first < question.at) {
      this.hooks.covered(question.chat, first);
      this.hooks.gap();
    }
  }
  private takeUpdate({ key, update }: BaileysEventMap['messages.update'][number]) {
    const k = placed(key),
      by = author(key);
    if (!k.id || !k.remoteJid) return;
    const edit = messageBody(update.message?.editedMessage?.message);
    this.keep([
      ...(update.messageStubType === proto.WebMessageInfo.StubType.REVOKE ? deletion(k, by) : []),
      ...(update.reactions ?? []).flatMap((reaction) => reactionArrivals(k, reaction)),
      ...(edit
        ? [
            {
              type: 'edit' as const,
              chat: k.remoteJid,
              id: k.id,
              text: messageText(edit) ?? '',
              at: Number(update.messageTimestamp) * 1000 || Date.now(),
              by,
            },
          ]
        : []),
    ]);
    if (k.fromMe && update.status === proto.WebMessageInfo.Status.ERROR)
      this.hooks.outcome(k.id, refusal(update.messageStubParameters?.[0]));
    else if (k.fromMe && update.status) this.hooks.outcome(k.id);
  }
  async start(pair?: Pair) {
    this.db = await useSqliteAuthState({ dbPath: path.join(this.dir, 'auth.sqlite'), driver: 'node:sqlite' });
    if (this.closed) {
      this.db.close();
      return;
    }
    const auth = this.db;
    this.first = !auth.state.creds.accountSyncCounter;
    this.me = jidNormalizedUser(auth.state.creds.me?.id);
    const sock = (this.socket = makeWASocket({
      auth: auth.state,
      logger,
      markOnlineOnConnect: false,
      // The messenger saves what is sent from here once WhatsApp accepts it.
      emitOwnEvents: false,
      browser: whatsappBrowser(this.all, Boolean(pair?.phone || auth.state.creds.pairingCode)),
      syncFullHistory: this.all,
      // By itself, the library leaves out the oldest part.
      shouldSyncHistoryMessage: ({ syncType }) => this.wants(syncType ?? 0),
      getMessage: async (k) => {
        const m = this.hooks.get(k.remoteJid || '', k.id || '');
        return m?.text && !m.media ? { conversation: m.text } : undefined;
      },
      ...this.options,
    }));
    // The library confirms a message first and may then hold its event in memory for a long time, together
    // with later edits. Take every event as it is born.
    const { emit } = sock.ev;
    sock.ev.emit = (event, data) => {
      try {
        this.takes[event]?.(data);
      } catch {
        // Without a place to keep them, stop before WhatsApp delivers more.
        this.hooks.stopped(false, 'New messages could not be saved. Check the disk.');
      }
      return emit(event, data);
    };
    const current = () => !this.closed && sock === this.socket;
    sock.ev.on('creds.update', () => {
      if (this.db === auth)
        void auth.saveCreds().catch(() => {
          if (current()) this.hooks.gap('WhatsApp session save failed.');
        });
    });
    let pairing = false;
    sock.ev.on('connection.update', async (ev) => {
      if (!current()) return;
      try {
        if (ev.qr && !auth.state.creds.registered) {
          if (!pair) {
            this.hooks.stopped(true);
            return;
          }
          if (pair.phone) {
            if (!pairing) {
              pairing = true;
              try {
                const code = await sock.requestPairingCode(pair.phone.replace(/^\+/, ''));
                if (current()) pair.show('Pairing code: ' + code);
              } catch (error) {
                if (current()) this.hooks.stopped(true, pairingFailure(error));
              }
            }
          } else if (pair.qr) pair.qr(ev.qr);
          else
            qr.generate(ev.qr, { small: true }, (text) =>
              pair.show('Linked devices > Link a device\n' + text),
            );
        }
        if (ev.connection === 'open') {
          this.settling = this.lastPart = Date.now();
          this.connected = true;
          this.hooks.ready(jidNormalizedUser(sock.user!.id));
        }
        if (ev.connection === 'close') {
          const code = statusOf(ev.lastDisconnect?.error);
          this.connected = false;
          if (code === DisconnectReason.restartRequired) {
            await auth.saveCreds();
            auth.close();
            this.db = undefined;
            if (current()) await this.start(pair);
          } else if (code === DisconnectReason.connectionReplaced)
            this.hooks.stopped(
              false,
              'Another program is using this WhatsApp login. Close it or connect again.',
            );
          else if (code === 405)
            this.hooks.stopped(false, 'WhatsApp no longer accepts this version. Update ChatMirror.');
          else
            this.hooks.stopped(
              [
                DisconnectReason.loggedOut,
                DisconnectReason.forbidden,
                DisconnectReason.multideviceMismatch,
              ].includes(code!),
            );
        }
      } catch {
        if (current()) this.hooks.stopped(false);
      }
    });
    sock.ev.on('messaging-history.status', (s) => {
      if (!current() || s.syncType !== RECENT) return;
      if (s.status === 'complete') this.first = false;
      else this.hooks.gap('Phone history stalled. Keep the phone online and retry.');
    });
  }
  private pause(ms: number) {
    return sleep(ms, undefined, { signal: this.abort.signal });
  }
  // Ask for the messages before this one. Undefined if the phone does not answer.
  private async older(from: WAMessageKey, at: number, probe = false) {
    const { promise, resolve } = Promise.withResolvers<History>();
    const pages: History[] = [];
    const chat = from.remoteJid!;
    const same = (id: string) => {
      const question = this.asked.get(id);
      return question?.chat === chat && question.at === at;
    };
    // The answer to another question may come only now, and would look like the end of this chat.
    const answers = ({ peerDataRequestSessionId: id, chats, messages }: History) =>
      id
        ? same(id)
        : chats.some((c) => c.id === chat || c.lidJid === chat) &&
          (!messages.length || messages.some((m) => Number(m.messageTimestamp) * 1000 < at));
    const look = () => {
      const page = pages.find(answers);
      if (page) resolve(page);
      return !!page;
    };
    this.answered = (page) => {
      pages.push(page);
      return look();
    };
    try {
      await this.pause(this.second);
      check(this.connected, 'Account is offline.');
      const left = Date.now();
      this.asked.set(await this.socket!.fetchMessageHistory(50, from, at), { left, chat, at, probe });
      look();
      while (Date.now() < left + this.patience * this.second) {
        const page = await Promise.race([promise, this.pause(this.second)]);
        if (!page) continue;
        for (const id of this.asked.keys()) if (same(id)) this.asked.delete(id);
        return page;
      }
    } finally {
      this.answered = undefined;
    }
  }
  // Nothing from the phone may mean an empty past or a phone that is away. Something it surely has tells which.
  private async insist(from: WAMessageKey, at: number) {
    const page = await this.older(from, at);
    if (page) return page;
    const known = this.hooks.recent();
    if (!known || !(await this.older(key(known), known.at, true)))
      throw new PublicError(
        'Older messages are only on the phone, which did not answer. Keep it online, with WhatsApp open.',
      );
    return this.older(from, at);
  }
  async history(since: number) {
    const start = this.settling;
    while (Date.now() - this.lastPart < (this.first ? 120 : this.lastPart > start ? 20 : 2) * this.second)
      await this.pause(this.second / 2);
    this.first = false;
    await this.recover();
    // Names may have changed while nobody was listening.
    await this.socket!.groupFetchAllParticipating().catch(() => {});
    await this.hooks.archived();
    for (const oldest of this.hooks.anchors(since)) {
      if (oldest.chat.id.endsWith('@newsletter')) continue;
      let from = key(oldest),
        at = oldest.at;
      // The person may no longer want this past. It stays open, for the day when they do.
      while (at > since && this.hooks.wanted(oldest.chat.id)) {
        const page = await this.insist(from, at);
        const chat = page?.chats.find((c) => c.id === from.remoteJid) ?? page?.chats[0];
        const next = page?.messages
          .filter((m) => m.key?.id && Number(m.messageTimestamp) > 0)
          .sort((a, b) => Number(a.messageTimestamp) - Number(b.messageTimestamp))[0];
        const before = Number(next?.messageTimestamp) * 1000;
        const last = [
          COMPLETE_AND_NO_MORE_MESSAGE_REMAIN_ON_PRIMARY,
          COMPLETE_ON_DEMAND_SYNC_WITH_MORE_MSG_ON_PRIMARY_BUT_NO_ACCESS,
        ].includes(chat?.endOfHistoryTransferType as number);
        const end = !next || last || before > at || next.key.id === from.id;
        this.hooks.covered(oldest.chat.id, end ? 0 : before);
        if (end) break;
        from = { ...next.key, remoteJid: from.remoteJid };
        at = before;
      }
    }
    if (Object.values(this.notes().parts).includes(''))
      return 'A part of the history is no longer at WhatsApp. Only a new login asks for it again.';
  }
  async resolve(target: string) {
    check(/^\+[1-9]\d{6,14}$/.test(target), 'Use an international phone number.');
    const match = (await this.socket!.onWhatsApp(target.slice(1)))?.find((r) => r.exists);
    check(match, 'No registered WhatsApp user found.');
    return contact(match.jid);
  }
  // The library resolves before the server answers. If nobody answers in time, `late` hears it afterwards.
  private async leave(
    chat: string,
    content: AnyMessageContent,
    late: (raw: WAMessage, refused?: string) => void,
    options: MiscMessageGenerationOptions & { upload?: WAMediaUploadFunction } = {},
  ) {
    const socket = this.socket!,
      messageId = generateMessageIDV2(socket.user?.id);
    const { promise, resolve } = Promise.withResolvers<BinaryNode>();
    socket.ws.once('TAG:' + messageId, resolve);
    const raw = await socket.sendMessage(chat, content, { ...options, messageId }).catch((error) => {
      // A closed connection does not take the message at all.
      if (error?.output?.statusCode === DisconnectReason.connectionClosed)
        throw new Refused('No connection to WhatsApp. Nothing was sent.');
      throw (chat.endsWith('@g.us') && outside(error)) || error;
    });
    check(raw, 'Missing WhatsApp acknowledgement.');
    const refused = ({ attrs }: BinaryNode) =>
      attrs.error ? refusal(attrs.error, 'react' in content ? 'reaction' : 'message') : undefined;
    // A connection that ends says nothing about the message.
    const answer = await Promise.race([promise, this.pause(15 * this.second).catch(() => {})]);
    const reason = answer && refused(answer);
    if (reason) throw new Refused(reason);
    if (!answer) void promise.then((answer) => late(raw, refused(answer))).catch(() => {});
    return { raw, confirmed: !!answer };
  }
  async send(o: Outgoing): Promise<Sent> {
    const f = o.attachment,
      socket = this.socket!;
    let content: AnyMessageContent = { text: o.text };
    if (f) {
      const payload = { url: f.path };
      if (f.mime.startsWith('image/')) content = { image: payload, caption: o.text, mimetype: f.mime };
      else if (f.mime.startsWith('video/')) content = { video: payload, caption: o.text, mimetype: f.mime };
      else if (f.mime.startsWith('audio/') && !o.text) content = { audio: payload, mimetype: f.mime };
      else content = { document: payload, fileName: f.name, caption: o.text, mimetype: f.mime };
    }
    const quoted = o.reply
      ? { key: key(o.reply), message: { conversation: o.reply.text || o.reply.media?.name || '' } }
      : undefined;
    const ephemeralExpiration = await this.timer(o.chat.id).catch((error) => {
      throw outside(error) ?? new Refused('WhatsApp did not answer. Nothing was sent.');
    });
    // The message itself only leaves after its file.
    const upload: WAMediaUploadFunction = (...file) =>
      socket.waUploadToServer(...file).catch(() => {
        throw new Refused('The file did not reach WhatsApp. Nothing was sent.');
      });
    const { raw, confirmed } = await this.leave(
      o.chat.id,
      content,
      (raw, refused) => this.hooks.outcome(raw.key.id!, refused),
      { quoted, ephemeralExpiration, upload },
    );
    const sent: Sent = { ...whatsappMessage(raw, true)!, temporary: !!ephemeralExpiration || undefined };
    if (!confirmed) throw new Uncertain(sent);
    return sent;
  }
  async reactions({ id }: Chat) {
    return numbered.test(id) ? [] : undefined;
  }
  async react(m: Message, emoji: string | null) {
    const target = key(m);
    check(!numbered.test(m.chat.id), 'This chat takes no reactions from here.');
    // The others find a message of a group by its author.
    check(
      m.mine || m.senderId || !m.chat.id.endsWith('@g.us'),
      'The author of this message is not known yet, so WhatsApp would not find it.',
    );
    // The library does not tell what leaves from here.
    const accepted = ({ key, message }: WAMessage) =>
      whatsappReaction(this.hooks.react, target, { ...message!.reactionMessage, key });
    const { raw, confirmed } = await this.leave(
      m.chat.id,
      { react: { text: emoji ?? '', key: target } },
      (raw, refused) => {
        if (!refused) accepted(raw);
      },
    );
    if (!confirmed) throw new Uncertain();
    accepted(raw);
  }
  // WhatsApp keeps files for some weeks. After that only the phone can send one again, one at a time.
  private async renew(raw: WAMessage, tries: number): Promise<WAMessage> {
    const { id, remoteJid, fromMe, participant } = raw.key,
      now = Date.now(),
      minute = 60 * this.second,
      gap = 10 * this.second,
      waiting = 'waiting for the phone';
    // The phone finds a message of a group by its author.
    check(!remoteJid!.endsWith('@g.us') || fromMe || participant, 'its author is not known yet');
    const mine = this.expired.get(id!) ?? { turn: 0, asked: 0, tries };
    this.expired.set(id!, mine);
    mine.tries = tries;
    if (mine.late) {
      this.expired.delete(id!);
      if (mine.late instanceof PublicError) throw mine.late;
      return mine.late;
    }
    // It may still be sending this one.
    if (now - mine.asked < 10 * minute) throw new Later(minute, waiting);
    if (tries < 0) mine.turn = now;
    else if (now - mine.turn > gap / 2) {
      // Who misses a turn takes the next free one. Who was ignored before lets the others go first.
      if (tries && [...this.expired.values()].some((other) => !other.tries && other.turn > now))
        throw new Later(Math.max(this.phoneFree - now, 10 * minute), waiting);
      mine.turn = Math.max(now, this.phoneFree);
      this.phoneFree = mine.turn + gap;
    }
    const turn = Math.max(mine.turn, this.phoneTurn + gap);
    if (turn > now) throw new Later(turn - now, waiting);
    this.phoneTurn = turn;
    this.phoneFree = Math.max(this.phoneFree, turn + gap);
    mine.turn = 0;
    mine.asked = now;
    const answer = this.socket!.updateMediaMessage(raw).catch((error) => {
      throw denied(error);
    });
    // The phone answers after it sent the file, which may take longer than anyone waits here.
    const take = (late: WAMessage | PublicError) => {
      mine.late = late;
      this.phoneAnswers = true;
    };
    void answer.then(take, (error) => error instanceof PublicError && take(error));
    try {
      const fresh = await inTime(answer, 30 * this.second);
      this.expired.delete(id!);
      return fresh;
    } catch (error) {
      if (error instanceof PublicError || statusOf(error)) {
        this.expired.delete(id!);
        throw error;
      }
      // One silence is about the file. Another right after it is about the phone, and then the line stops for
      // ten minutes.
      if (!this.phoneAnswers) {
        const line = [...this.expired.values()].filter((other) => other.turn > Date.now());
        const next = Math.min(this.phoneFree, ...line.map((other) => other.turn));
        const delay = Math.max(Date.now() + 10 * minute - next, 0);
        for (const other of line) other.turn += delay;
        this.phoneFree += delay;
      }
      this.phoneAnswers = false;
      throw new NoAnswer('the phone did not answer', waiting);
    }
  }
  askAgain() {
    this.locked = 0;
  }
  async download(m: Message, tries = 0) {
    const saved = m.pointer && proto.WebMessageInfo.decode(Buffer.from(m.pointer, 'base64'));
    if (!saved || !saved.key) throw new Gone('unavailable');
    const raw = { ...saved, key: saved.key },
      id = raw.key.id!;
    const stream = (message: WAMessage) => downloadMediaMessage(message, 'stream', {});
    if (!this.expired.has(id))
      try {
        return await stream(raw);
      } catch (error) {
        // An address works for a month, and a file stays there for two weeks at least. Before that it only refuses
        // for a moment.
        const kept = statusOf(error) === 403 ? 28 : 14;
        if (!tooOld(error) || (tries >= 0 && Date.now() - m.at < kept * dayMs)) throw error;
      }
    // It would be the same with the next one, unless a person wants to know or the phone may be sending it.
    if (this.locked >= enough && tries >= 0 && !this.expired.get(id)?.asked) {
      this.expired.delete(id);
      this.phoneFree = 0;
      throw new Gone(onlyThere);
    }
    const copy = await stream(await this.renew(raw, tries)).catch((error) => {
      // It would be refused again, and each time the phone would send it once more. A file that is missing right
      // after that is a failure like any other.
      throw statusOf(error) === 403 ? new PublicError('unavailable (403)') : error;
    });
    return this.opened(copy, tries);
  }
  // Many phones encrypt the file again, with a key that they do not tell their linked devices.
  private async *opened(copy: AsyncIterable<Uint8Array>, tries: number) {
    try {
      yield* copy;
    } catch (error) {
      if ((error as Error).message !== 'Media MAC mismatch') throw error;
      // A person may ask for the same file many times. That says nothing about the others.
      throw new Gone(onlyThere, tries >= 0 && ++this.locked >= enough);
    }
    this.locked = 0;
  }
  async close(logout: boolean) {
    this.closed = true;
    this.abort.abort();
    const socket = this.socket;
    try {
      if (logout && socket) {
        await socket.logout();
        // The library does not wait for an answer. The connection ends once the server took the request, and
        // this process may end right after.
        for (let i = 0; i < 30 && !socket.ws.isClosed; i++) await sleep(this.second / 10);
        check(socket.ws.isClosed, 'WhatsApp did not answer.');
      }
    } finally {
      try {
        await socket?.end(undefined);
      } finally {
        this.db?.close();
        this.db = undefined;
      }
    }
  }
}
