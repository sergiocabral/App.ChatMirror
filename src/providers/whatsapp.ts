import path from 'node:path';
import { pino } from 'pino';
import qr from 'qrcode-terminal';
import {
  makeWASocket,
  useSqliteAuthState,
  DisconnectReason,
  downloadMediaMessage,
  proto,
  jidNormalizedUser,
  Browsers,
  type WAMessage,
  type AnyMessageContent,
  type WAMessageKey,
  type WASocket,
} from '@whiskeysockets/baileys';
import {
  check,
  clean,
  wait,
  type Chat,
  type Client,
  type Hooks,
  type Message,
  type Outgoing,
  type Pair,
} from '../core/model.ts';

export const whatsappBrowser = (fullHistory: boolean, byNumber: boolean) =>
  byNumber || !fullHistory ? Browsers.ubuntu('Chrome') : Browsers.macOS('Desktop');

export function pairingFailure(error: unknown) {
  const e = error as { message?: string; data?: number | string; output?: { statusCode?: number } };
  const code = Number(e?.data || e?.output?.statusCode);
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
const bodyText = (m: proto.IMessage) =>
  m.conversation ??
  m.extendedTextMessage?.text ??
  m.imageMessage?.caption ??
  m.videoMessage?.caption ??
  m.documentMessage?.caption ??
  '';
function content(raw: WAMessage) {
  const k = raw.key,
    original = raw.message;
  if (!k?.id || !k.remoteJid || k.remoteJid === 'status@broadcast' || raw.isGroupStatus || !original) return;
  // Only unwrap normal containers. The general-purpose normalizer also unwraps restricted messages.
  let b = original;
  for (let i = 0; i < 5; i++) {
    if (
      b.ephemeralMessage ||
      b.viewOnceMessage ||
      b.viewOnceMessageV2 ||
      b.viewOnceMessageV2Extension ||
      b.protocolMessage ||
      b.editedMessage ||
      b.groupStatusMessage ||
      b.groupStatusMessageV2
    )
      return;
    const wrapped =
      b.documentWithCaptionMessage ||
      b.associatedChildMessage ||
      b.audioStickerMessage ||
      b.pollCreationOptionImageMessage;
    if (!wrapped) break;
    if (!wrapped.message || i === 4) return;
    b = wrapped.message;
  }
  return b;
}

export function whatsappMessage(raw: WAMessage): Message | undefined {
  const b = content(raw),
    k = raw.key;
  if (!b || !k.id || !k.remoteJid || b.reactionMessage || b.encReactionMessage) return;
  const file = b.imageMessage || b.audioMessage || b.videoMessage || b.documentMessage || b.stickerMessage;
  const ctx = (file || b.extendedTextMessage)?.contextInfo;
  if (ctx?.expiration || (file && 'viewOnce' in file && file.viewOnce)) return;
  const m: Message = {
    id: k.id,
    chat: contact(k.remoteJid),
    at: Number(raw.messageTimestamp) * 1000,
    mine: !!k.fromMe,
    from: k.fromMe ? 'Me' : raw.pushName || k.participant || k.remoteJid,
    senderId: k.participant || undefined,
    text: bodyText(b),
    replyTo: ctx?.stanzaId || undefined,
  };
  if (file) {
    const type = b.imageMessage
      ? 'imageMessage'
      : b.videoMessage
        ? 'videoMessage'
        : b.audioMessage
          ? 'audioMessage'
          : b.stickerMessage
            ? 'stickerMessage'
            : 'documentMessage';
    const mime = file.mimetype || 'application/octet-stream';
    const name = b.documentMessage?.fileName || `${k.id}.${mime.split('/')[1]?.split(';')[0] || 'bin'}`;
    m.media = { name, mime, size: Number(file.fileLength) || undefined };
    // Keep just the download material privately, excluding quoted messages, captions and thumbnails.
    const { url, directPath, mediaKey, fileSha256, fileEncSha256, fileLength } = file;
    m.pointer = Buffer.from(
      proto.WebMessageInfo.encode({
        key: k,
        message: {
          [type]: { url, directPath, mediaKey, fileSha256, fileEncSha256, fileLength, mimetype: mime },
        },
      }).finish(),
    ).toString('base64');
  }
  if (!m.text && !m.media) {
    if (b.senderKeyDistributionMessage) return;
    m.text = '[' + (Object.keys(b).find((k) => k.endsWith('Message')) || 'message') + ']';
  }
  return m;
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

export class WhatsApp implements Client {
  hooks: Hooks;
  dir: string;
  socket?: WASocket;
  db?: Awaited<ReturnType<typeof useSqliteAuthState>>;
  closed = false;
  connected = false;
  all: boolean;
  tail = Promise.resolve();
  earliest = new Map<string, number>();
  constructor(dir: string, hooks: Hooks, all = false) {
    this.dir = dir;
    this.hooks = hooks;
    this.all = all;
  }
  // Direct messages sent to a phone address can receive reactions via LID
  // and vice versa. Verify both directions in this account's local Baileys
  // mapping. Never search for a message ID across unrelated conversations.
  private async alternate(chat: string) {
    const keys = this.db?.state.keys;
    const match = /^(\d+)@(lid|s\.whatsapp\.net)$/.exec(chat);
    if (!keys || !match) return;
    const reverse = match[2] === 'lid';
    const key = match[1] + (reverse ? '_reverse' : '');
    const other = (await keys.get('lid-mapping', [key]))[key];
    if (typeof other !== 'string' || !/^\d+$/.test(other)) return;
    const opposite = other + (reverse ? '' : '_reverse');
    if ((await keys.get('lid-mapping', [opposite]))[opposite] !== match[1]) return;
    return other + (reverse ? '@s.whatsapp.net' : '@lid');
  }
  async receiveReaction(
    target: WAMessageKey,
    reaction: proto.IReaction,
    name?: string | null,
    sentAt?: number,
  ) {
    const { remoteJid, id } = target;
    if (!remoteJid || !id || this.closed) return;
    const alternate = this.db ? await this.alternate(remoteJid) : undefined;
    if (!this.closed && alternate) this.hooks.linked?.(remoteJid, alternate);
    if (!this.closed)
      whatsappReaction(
        (chat, id, change) => this.hooks.react(chat, id, change, alternate),
        target,
        reaction,
        name,
        sentAt,
      );
  }
  async accept(raw: WAMessage, history: boolean) {
    const standalone = content(raw)?.reactionMessage;
    if (standalone) {
      if (standalone.key?.id)
        await this.receiveReaction(
          { id: standalone.key.id, remoteJid: raw.key.remoteJid },
          { ...standalone, key: raw.key },
          raw.pushName,
          Number(raw.messageTimestamp) * 1000,
        );
      return;
    }
    const m = whatsappMessage(raw);
    if (!m) return;
    if (this.hooks.linked && this.db) {
      const other = await this.alternate(m.chat.id);
      if (other) this.hooks.linked(m.chat.id, other);
    }
    if (history && m.at > 0)
      this.earliest.set(m.chat.id, Math.min(m.at, this.earliest.get(m.chat.id) ?? Infinity));
    await this.hooks.receive(m, history);
    for (const reaction of raw.reactions ?? []) await this.receiveReaction(raw.key, reaction);
  }
  async start(pair?: Pair) {
    this.db = await useSqliteAuthState({ dbPath: path.join(this.dir, 'auth.sqlite'), driver: 'node:sqlite' });
    if (this.closed) {
      this.db.close();
      return;
    }
    const auth = this.db;
    const sock = (this.socket = makeWASocket({
      auth: auth.state,
      logger,
      markOnlineOnConnect: false,
      browser: whatsappBrowser(this.all, Boolean(pair?.phone || auth.state.creds.pairingCode)),
      syncFullHistory: this.all,
      getMessage: async (k) => {
        const m = this.hooks.get(k.remoteJid || '', k.id || '');
        return m?.text ? { conversation: m.text } : undefined;
      },
    }));
    const current = () => !this.closed && sock === this.socket;
    sock.ev.on('creds.update', () => {
      if (current()) void auth.saveCreds().catch(() => this.hooks.gap('WhatsApp session save failed.'));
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
          this.hooks.ready(jidNormalizedUser(sock.user!.id));
          this.connected = true;
        }
        if (ev.connection === 'close') {
          const code = (ev.lastDisconnect?.error as { output?: { statusCode: number } })?.output?.statusCode;
          this.connected = false;
          if (code === DisconnectReason.restartRequired) {
            await auth.saveCreds();
            auth.close();
            this.db = undefined;
            if (current()) await this.start(pair);
          } else this.hooks.stopped([401, 403, 411, 440, 500].includes(code || 0));
        }
      } catch {
        if (current()) this.hooks.stopped(true);
      }
    });
    const consume = (messages: WAMessage[], history: boolean) => {
      this.tail = this.tail
        .then(async () => {
          for (const raw of messages) {
            if (!current()) break;
            await this.accept(raw, history);
          }
        })
        .catch(() => {
          if (current()) this.hooks.gap('WhatsApp import interrupted. Resume to reconcile.');
        });
    };
    sock.ev.on('messaging-history.set', ({ messages, contacts, chats }) => {
      if (!current()) return;
      this.hooks.contacts([
        ...contacts.map((c) => contact(c.id, c.name || c.notify)),
        ...chats.filter((c) => c.id).map((c) => contact(c.id!, c.name)),
      ]);
      consume(messages, true);
    });
    sock.ev.on('messaging-history.status', (s) => {
      if (current() && s.status === 'paused')
        this.hooks.gap('Phone history stalled. Retry when the phone is online.');
    });
    sock.ev.on('contacts.upsert', (contacts) => {
      if (current()) this.hooks.contacts(contacts.map((c) => contact(c.id, c.name || c.notify)));
    });
    sock.ev.on('chats.upsert', (chats) => {
      if (current()) this.hooks.contacts(chats.filter((c) => c.id).map((c) => contact(c.id!, c.name)));
    });
    sock.ev.on('messages.upsert', (e) => {
      if (current()) consume(e.messages, e.type === 'append');
    });
    const consumeReactions = (updates: { key: WAMessageKey; reaction: proto.IReaction }[]) => {
      if (!current()) return;
      this.tail = this.tail
        .then(async () => {
          for (const { key, reaction } of updates) {
            if (!current()) break;
            await this.receiveReaction(key, reaction);
          }
        })
        .catch(() => {
          if (current()) this.hooks.gap('WhatsApp reaction update interrupted.');
        });
    };
    sock.ev.on('messages.reaction', consumeReactions);
    sock.ev.on('messages.update', (updates) => {
      if (!current()) return;
      for (const { key: k, update } of updates) {
        if (!k.id || !k.remoteJid) continue;
        if (update.messageStubType === proto.WebMessageInfo.StubType.REVOKE)
          this.hooks.deleted(k.remoteJid, [k.id]);
        if (update.reactions?.length)
          consumeReactions(update.reactions.map((reaction) => ({ key: k, reaction })));
        const edit = update.message?.editedMessage?.message;
        if (edit)
          this.hooks.edit(
            k.remoteJid,
            k.id,
            bodyText(edit),
            Number(update.messageTimestamp) * 1000 || Date.now(),
          );
      }
    });
    sock.ev.on('messages.delete', (ev) => {
      if (current() && 'keys' in ev)
        for (const k of ev.keys) if (k.remoteJid && k.id) this.hooks.deleted(k.remoteJid, [k.id]);
    });
  }
  async history(since: number) {
    if (!this.connected) return;
    // Give the initial phone sync time to deliver anchors. Never claim completeness after an empty page.
    await wait(2000);
    if (this.closed) return;
    await this.tail;
    const socket = this.socket!;
    const anchors = this.hooks.anchors().filter((m) => m.at > since && !m.chat.id.endsWith('@newsletter'));
    for (const anchor of anchors) {
      const reached = () => (this.earliest.get(anchor.chat.id) ?? Infinity) <= since;
      let start = anchor;
      while (!this.closed && this.connected && start.at > since && !reached()) {
        try {
          await socket.fetchMessageHistory(50, key(start), start.at);
          let older: Message | undefined;
          for (let i = 0; i < 10 && !this.closed; i++) {
            await wait(500);
            await this.tail;
            if (reached()) break;
            older = this.hooks.anchors(start.chat.id).find((m) => m.at < start.at);
            if (older) break;
          }
          if (!older) {
            if (!this.closed && !reached()) this.hooks.gap('Older phone history unavailable or incomplete.');
            break;
          }
          start = older;
        } catch {
          this.hooks.gap('WhatsApp could not provide older history.');
          break;
        }
      }
    }
  }
  async resolve(target: string) {
    check(/^\+[1-9]\d{6,14}$/.test(target), 'Use an international phone number.');
    const match = (await this.socket!.onWhatsApp(target.slice(1)))?.find((r) => r.exists);
    check(match, 'No registered WhatsApp user found.');
    const other = await this.alternate(match.jid);
    if (other) this.hooks.linked?.(match.jid, other);
    return contact(match.jid);
  }
  async send(o: Outgoing) {
    const f = o.attachment;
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
    const raw = await this.socket!.sendMessage(o.chat.id, content, { quoted });
    const m = raw && whatsappMessage(raw);
    check(m, 'Missing WhatsApp acknowledgement.');
    return m;
  }
  async download(m: Message) {
    check(m.pointer, 'Attachment key unavailable.');
    const raw = proto.WebMessageInfo.decode(Buffer.from(m.pointer, 'base64'));
    check(raw.key, 'Missing media key.');
    return downloadMediaMessage(
      { ...raw, key: raw.key },
      'stream',
      {},
      { logger, reuploadRequest: this.socket!.updateMediaMessage },
    );
  }
  async close(logout: boolean) {
    this.closed = true;
    const socket = this.socket;
    try {
      if (logout) await socket?.logout();
    } finally {
      try {
        await socket?.end(undefined);
      } finally {
        await this.tail;
        this.db?.close();
        this.db = undefined;
      }
    }
  }
}
