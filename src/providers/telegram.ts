import fs from 'node:fs';
import path from 'node:path';
import { FileLocation, InputMedia, TelegramClient, type Peer, type Message as TgMessage } from '@mtcute/node';
import { atomic } from '../core/disk.ts';
import {
  check,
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

export class Telegram implements Client {
  dir: string;
  hooks: Hooks;
  tg!: TelegramClient;
  closed = false;
  abort = new AbortController();
  constructor(dir: string, hooks: Hooks) {
    this.dir = dir;
    this.hooks = hooks;
  }
  async accept(m: TgMessage, history = false) {
    try {
      const data = telegramMessage(m);
      if (data && !this.closed) await this.hooks.receive(data, history);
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
    const question = (text: string) => {
      check(pair, 'Reconnect in the local menu.');
      return pair.ask(text, true);
    };
    const me = await tg.start({
      phone: () => pair?.phone || question('Phone number: '),
      code: () => question('Telegram login code: '),
      password: () => question('Telegram two-step password: '),
      abortSignal: this.abort.signal,
    });
    if (this.closed) return;
    this.hooks.ready(String(me.id));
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
