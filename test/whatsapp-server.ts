import { createCipheriv, createDecipheriv, createHash, hkdfSync } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import {
  addTransactionCapability,
  Curve,
  decodeBinaryNode,
  DEFAULT_CONNECTION_CONFIG,
  encodeBigEndian,
  encodeBinaryNode,
  encodeWAMessage,
  encryptedStream,
  generateSignalPubKey,
  NOISE_MODE,
  NOISE_WA_HEADER,
  proto,
  signedKeyPair,
  useSqliteAuthState,
  type BaileysEventMap,
  type BinaryNode,
  type MediaType,
  type WAMessage,
  type WASocket,
} from '@whiskeysockets/baileys';
import { privateDir, sessionDir } from '../src/core/disk.ts';
import { dayMs } from '../src/core/model.ts';
import { Sessions } from '../src/core/sessions.ts';
import { Store } from '../src/core/store.ts';
import { WhatsApp } from '../src/providers/whatsapp.ts';
import { until } from './until.ts';

// A synthetic WhatsApp server on this machine, with invented people. The real library and the real adapter
// talk to it. Like the real one, it repeats a message on every connection until the client confirms it.
const packages = createRequire(createRequire(import.meta.url).resolve('@whiskeysockets/baileys'));
const { WebSocketServer } = packages('ws');
const none = Buffer.alloc(0),
  host = 's.whatsapp.net';
const sha = (data: Uint8Array) => createHash('sha256').update(data).digest();
const nonce = (n: number) => {
  const iv = Buffer.alloc(12);
  iv.writeUInt32BE(n, 8);
  return iv;
};
function seal(data: Uint8Array, key: Buffer, n: number, extra: Buffer) {
  const cipher = createCipheriv('aes-256-gcm', key, nonce(n)).setAAD(extra);
  return Buffer.concat([cipher.update(data), cipher.final(), cipher.getAuthTag()]);
}
function unseal(data: Uint8Array, key: Buffer, n: number, extra: Buffer) {
  const cipher = createDecipheriv('aes-256-gcm', key, nonce(n)).setAAD(extra);
  cipher.setAuthTag(data.subarray(-16));
  return Buffer.concat([cipher.update(data.subarray(0, -16)), cipher.final()]);
}
const [root, middle, own] = [1, 2, 3].map(() => Curve.generateKeyPair());
const details = (serial: number, issuerSerial: number, key: Uint8Array) =>
  proto.CertChain.NoiseCertificate.Details.encode({ serial, issuerSerial, key }).finish();
const [first, second] = [details(8, 7, middle.public), details(9, 8, own.public)];
const certificate = proto.CertChain.encode({
  intermediate: { details: first, signature: Curve.sign(root.private, first) },
  leaf: { details: second, signature: Curve.sign(middle.private, second) },
}).finish();

const inside = (node?: BinaryNode) => (Array.isArray(node?.content) ? node.content : []);
const child = (node: BinaryNode | undefined, tag: string) => inside(node).find((c) => c.tag === tag);
const make = (tag: string, attrs: BinaryNode['attrs'] = {}, content?: BinaryNode['content']) => ({
  tag,
  attrs,
  content,
});
export const now = (at = Date.now()) => Math.floor(at / 1000);

export const me = { name: 'Demo', phone: '12025550100', lid: '900000000100', device: 7 };
export const people = [
  { name: 'Ana', phone: '12025550123', lid: '900000000123' },
  { name: 'Bruno', phone: '12025550124', lid: '900000000124' },
  { name: 'Clara', phone: '12025550125', lid: '900000000125' },
];
// The server knows this one, and the account does not.
export const stranger = { name: 'Dora', phone: '12025550126', lid: '900000000126' };
// What the library throws when the phone answers without the file.
export const refusal = (reason: string, statusCode: number) =>
  Object.assign(Error('Media re-upload failed by device (' + reason + ')'), { output: { statusCode } });
export const group = '120363000000000001@g.us';
// What the phone sends about one conversation, the newest first.
export const past = (prefix: string, count: number, at = Date.now() - dayMs, { lid, name } = people[0]) => ({
  chats: [{ id: lid + '@lid', name }],
  messages: Array.from({ length: count }, (_, i) => ({
    key: { id: prefix + (count - i), remoteJid: lid + '@lid', fromMe: false },
    messageTimestamp: now(at) - i,
    message: { conversation: 'Message ' + (count - i) },
  })),
});
type Link = { ws: any; node: (node: BinaryNode) => void };
type Page = Partial<BaileysEventMap['messaging-history.set']>;

export class WhatsAppServer {
  sockets = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  link?: Link;
  // Milliseconds of a round trip.
  delay = 0;
  queue: BinaryNode[] = [];
  confirmed: string[] = [];
  // What the phone knows about the past, asked by chat and message.
  asked: { chat: string; id: string }[] = [];
  phone: (chat: string, id: string) => Page | undefined | Promise<Page | undefined> = () => ({});
  // How long messages last in the group, in seconds, or the error that a stranger gets.
  group: { timer?: number; error?: string } = {};
  // The phone sends a file again, says that it no longer has it, or stays silent.
  askedFiles: string[] = [];
  file: (message: WAMessage) => Promise<WAMessage> = () => new Promise(() => {});
  // What WhatsApp keeps for a download, each download that began, and an answer other than the file.
  files = new Map<string, Buffer>();
  downloads: string[] = [];
  serveFile: (id: string) => Response | undefined | Promise<Response | undefined> = () => undefined;
  // An error code, an empty text for success or nothing at all.
  received: BinaryNode[] = [];
  // This device asked to leave the account.
  left = false;
  verdict: (node: BinaryNode) => string | undefined = () => '';
  options() {
    const { port } = this.sockets.address() as AddressInfo;
    return {
      waWebSocketUrl: 'ws://127.0.0.1:' + port,
      noiseCertificateRoot: { publicKey: root.public, serial: 7 },
      // A closed socket keeps these timers.
      defaultQueryTimeoutMs: 2000,
    };
  }
  constructor() {
    this.sockets.on('connection', (ws: any) => this.serve(ws));
  }
  async upload(id: string, data: Buffer, kind: MediaType) {
    const { encFilePath, ...keys } = await encryptedStream(data, kind);
    this.files.set(id, fs.readFileSync(encFilePath));
    fs.rmSync(encFilePath);
    return { ...keys, directPath: '/' + id, url: 'https://example.invalid/' + id };
  }
  async download(url: string) {
    const id = new URL(url).pathname.slice(1);
    this.downloads.push(id);
    return (await this.serveFile(id)) ?? new Response(new Uint8Array(this.files.get(id)!));
  }
  // The phone answers through the same event as in the library.
  attach(socket: WASocket) {
    socket.fetchMessageHistory = async (_count, key) => {
      const chat = key.remoteJid!,
        id = key.id!;
      this.asked.push({ chat, id });
      const request = 'request-' + this.asked.length;
      void Promise.resolve(this.phone(chat, id)).then((page) => {
        const answer = { syncType: 6, chats: [{ id: chat }], peerDataRequestSessionId: request, ...page };
        if (page) setTimeout(() => this.history(socket, answer), 5);
      });
      return request;
    };
    socket.updateMediaMessage = (message) => {
      this.askedFiles.push(message.key.id!);
      return this.file(message);
    };
  }
  history(socket: WASocket, page: Page) {
    socket.ev.emit('messaging-history.set', { messages: [], contacts: [], chats: [], syncType: 3, ...page });
  }
  private serve(ws: any) {
    let h = Buffer.from(NOISE_MODE),
      salt = h,
      key = h,
      n = 0,
      stage = 0,
      sent = 0,
      got = 0,
      buffer = none as Buffer,
      work = Promise.resolve();
    let keys: { in: Buffer; out: Buffer };
    const auth = (data: Uint8Array) => {
      h = sha(Buffer.concat([h, data]));
    };
    const mix = (data: Uint8Array) => {
      const next = Buffer.from(hkdfSync('sha256', data, salt, '', 64));
      [salt, key, n] = [next.subarray(0, 32), next.subarray(32), 0];
    };
    const shared = (priv: Uint8Array, pub: Uint8Array) => mix(Curve.sharedKey(priv, pub));
    const frame = (data: Uint8Array) => {
      const size = Buffer.alloc(3);
      size.writeUIntBE(data.length, 0, 3);
      ws.send(Buffer.concat([size, data]));
    };
    const later = (run: () => void) => {
      if (this.delay) setTimeout(run, this.delay / 2);
      else run();
    };
    const hello = Curve.generateKeyPair();
    const link: Link = {
      ws,
      node: (node) =>
        later(() => {
          if (ws.readyState === 1) frame(seal(encodeBinaryNode(node), keys.out, sent++, none));
        }),
    };
    this.link = link;
    const read = (body: Buffer) => {
      if (stage === 0) {
        const { clientHello } = proto.HandshakeMessage.decode(body);
        const theirs = clientHello!.ephemeral!;
        for (const data of [NOISE_WA_HEADER, theirs, hello.public]) auth(data);
        shared(hello.private, theirs);
        const fixed = seal(own.public, key, n++, h);
        auth(fixed);
        shared(own.private, theirs);
        const payload = seal(certificate, key, n++, h);
        auth(payload);
        const serverHello = { ephemeral: hello.public, static: fixed, payload };
        frame(proto.HandshakeMessage.encode({ serverHello }).finish());
        stage = 1;
      } else if (stage === 1) {
        const { clientFinish } = proto.HandshakeMessage.decode(body);
        const theirs = unseal(clientFinish!.static!, key, n++, h);
        auth(clientFinish!.static!);
        shared(hello.private, theirs);
        const split = Buffer.from(hkdfSync('sha256', none, salt, '', 64));
        keys = { in: split.subarray(0, 32), out: split.subarray(32) };
        stage = 2;
        link.node(make('success', { t: String(now()), lid: me.lid + '@lid', location: 'test' }));
      } else {
        const plain = unseal(body, keys.in, got++, none);
        work = work.then(async () => {
          const node = await decodeBinaryNode(plain);
          later(() => this.answer(link, node));
        });
      }
    };
    let skip = NOISE_WA_HEADER.length;
    ws.on('error', () => {});
    ws.on('message', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk.subarray(skip)]);
      skip = 0;
      while (buffer.length >= 3 && buffer.length >= buffer.readUIntBE(0, 3) + 3) {
        const size = buffer.readUIntBE(0, 3);
        const body = buffer.subarray(3, size + 3);
        buffer = buffer.subarray(size + 3);
        read(body);
      }
    });
  }
  private answer(link: Link, node: BinaryNode) {
    if (link !== this.link) return;
    const [part] = inside(node),
      { id, type, to } = node.attrs;
    if (node.tag === 'receipt' || node.tag === 'ack') {
      const ids = [id, ...(part?.tag === 'list' ? inside(part).map((item) => item.attrs.id) : [])];
      this.confirmed.push(...this.queue.map((s) => s.attrs.id).filter((other) => ids.includes(other)));
      this.queue = this.queue.filter((s) => !ids.includes(s.attrs.id));
    }
    if (node.tag === 'message') {
      this.received.push(node);
      const error = this.verdict(node);
      const attrs = { class: 'message', id, from: to, t: String(now()), ...(error && { error }) };
      if (error !== undefined) link.node(make('ack', attrs));
    }
    if (node.tag !== 'iq' || !id || type === 'result') return;
    const reply = (...content: BinaryNode[]) =>
      link.node(make('iq', { id, type: 'result', from: host }, content));
    if (part?.tag === 'remove-companion-device') this.left = true;
    if (part?.tag === 'count') return reply(make('count', { value: '500' }));
    if (part?.tag === 'digest') return reply(make('digest'));
    if (part?.tag === 'media_conn') return reply(make('media_conn', { auth: 'x', ttl: '3600' }));
    if (part?.tag === 'usync') return reply(this.devices(part));
    if (part?.tag === 'query' && to === group) {
      const { error, timer } = this.group;
      if (error)
        return link.node(make('iq', { id, type: 'error', from: to }, [make('error', { code: error })]));
      const members = [me, ...people].map(({ lid, phone }) =>
        make('participant', { jid: lid + '@lid', phone_number: phone + '@' + host }),
      );
      const attrs = { id: to, subject: 'Trip', addressing_mode: 'lid', creation: '1700000000' };
      const ephemeral = timer ? [make('ephemeral', { expiration: String(timer) })] : [];
      return reply(make('group', { ...attrs, s_t: '1700000000' }, [...members, ...ephemeral]));
    }
    if (part?.tag === 'key')
      return reply(
        make(
          'list',
          {},
          inside(part).map((user) => bundle(user.attrs.jid)),
        ),
      );
    if (part?.tag !== 'active') return reply();
    reply();
    // What waited for this device follows at once.
    const waiting = [...this.queue],
      total = String(waiting.length);
    if (waiting.length)
      link.node(make('ib', { from: host }, [make('offline_preview', { count: total, message: total })]));
    for (const stanza of waiting) link.node({ ...stanza, attrs: { ...stanza.attrs, offline: '0' } });
    link.node(make('ib', { from: host }, [make('offline', { count: total })]));
  }
  private devices(query: BinaryNode) {
    const wanted = inside(child(query, 'query')).map((c) => c.tag);
    const users = inside(child(query, 'list')).map((entry) => {
      const phone = child(entry, 'contact')?.content?.toString().replace('+', '');
      const jid = entry.attrs.jid || phone + '@' + host,
        user = jid.split(/[@:]/)[0];
      const person = [me, stranger, ...people].find((p) => p.phone === user || p.lid === user);
      const list = person ? [make('device', { id: '0' })] : [];
      if (person === me) list.push(make('device', { id: String(me.device), 'key-index': '1' }));
      const content = [
        wanted.includes('contact') && make('contact', { type: person ? 'in' : 'out' }),
        wanted.includes('devices') && make('devices', {}, [make('device-list', {}, list)]),
        wanted.includes('lid') && person && make('lid', { val: person.lid + '@lid' }),
      ];
      return make(
        'user',
        { jid },
        content.filter((c) => !!c),
      );
    });
    return make('usync', {}, [make('result'), make('list', {}, users)]);
  }
  // The linked device is away.
  hold(...stanzas: BinaryNode[]) {
    this.queue.push(...stanzas);
  }
  live(...stanzas: BinaryNode[]) {
    this.hold(...stanzas);
    for (const stanza of stanzas) this.link!.node(stanza);
  }
  close() {
    this.sockets.close();
    for (const ws of this.sockets.clients) ws.terminate();
  }
}
function bundle(jid: string) {
  const identity = Curve.generateKeyPair(),
    signed = signedKeyPair(identity, 1);
  const pair = (tag: string, id: number, key: Uint8Array, ...more: BinaryNode[]) =>
    make(tag, {}, [make('id', {}, encodeBigEndian(id, 3)), make('value', {}, key), ...more]);
  return make('user', { jid }, [
    make('registration', {}, encodeBigEndian(4321)),
    make('type', {}, Buffer.from([5])),
    make('identity', {}, identity.public),
    pair('skey', 1, signed.keyPair.public, make('signature', {}, signed.signature)),
    pair('key', 9, Curve.generateKeyPair().public),
  ]);
}

const quiet: any = { level: 'silent' };
for (const level of ['trace', 'debug', 'info', 'warn', 'error']) quiet[level] = () => {};
quiet.child = () => quiet;
const signal = ({ creds, keys }: any) =>
  DEFAULT_CONNECTION_CONFIG.makeSignalRepository(
    { creds, keys: addTransactionCapability(keys, quiet, { maxCommitRetries: 10, delayBetweenTriesMs: 50 }) },
    quiet,
    async () => [],
  );

// An account that is already linked and already talked to everyone.
export async function whatsapp(t: TestContext, { days = 30 } = {}) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cm-whatsapp-')));
  process.env.CHATMIRROR_HOME = path.join(tmp, 'state');
  const server = new WhatsAppServer();
  await once(server.sockets, 'listening');
  t.mock.method(globalThis, 'fetch', (url: string) => server.download(url));
  const store = new Store();
  store.settings.mirror = path.join(tmp, 'mirror');
  store.add('demo', 'whatsapp', undefined, days, 0);
  const device = `${me.phone}:${me.device}@${host}`;
  const auth = await useSqliteAuthState({
    dbPath: path.join(privateDir(sessionDir('demo')), 'auth.sqlite'),
    driver: 'node:sqlite',
  });
  const { creds } = auth.state;
  Object.assign(creds, {
    me: { id: device, lid: `${me.lid}:${me.device}@lid`, name: 'Demo' },
    account: {
      details: Buffer.from([1]),
      accountSignature: Buffer.alloc(64),
      accountSignatureKey: Buffer.alloc(32),
      deviceSignature: Buffer.alloc(64),
    },
    registered: true,
    accountSyncCounter: 1,
  });
  const mine = signal(auth.state),
    senders = new Map<string, ReturnType<typeof signal>>();
  const plain = (conversation: string) => encodeWAMessage({ conversation });
  for (const person of [...people, me, stranger]) {
    const { phone, lid } = person,
      jid = lid + '@lid';
    if (person !== stranger) await mine.lidMapping.storeLIDPNMappings([{ lid: jid, pn: phone + '@' + host }]);
    const theirs = await useSqliteAuthState({ dbPath: path.join(tmp, lid), driver: 'node:sqlite' });
    const sender = signal(theirs.state);
    const { keyPair, keyId, signature } = creds.signedPreKey;
    await sender.injectE2ESession({
      jid: device,
      session: {
        registrationId: creds.registrationId,
        identityKey: generateSignalPubKey(creds.signedIdentityKey.public),
        signedPreKey: { keyId, publicKey: generateSignalPubKey(keyPair.public), signature },
      } as any,
    });
    await mine.decryptMessage({ jid, ...(await sender.encryptMessage({ jid: device, data: plain('hi') })) });
    await sender.decryptMessage({
      jid: device,
      ...(await mine.encryptMessage({ jid, data: plain('hi') })),
    });
    senders.set(lid, sender);
  }
  await auth.saveCreds();
  auth.close();
  const clients: WhatsApp[] = [];
  const open = (from = store) =>
    new Sessions(from, async (a, dir, hooks) => {
      const client = new WhatsApp(dir, hooks, a.days === 0);
      clients.push(client);
      client.options = server.options();
      client.second = 40;
      const start = client.start.bind(client);
      client.start = async (pair) => {
        await start(pair);
        if (client.socket) server.attach(client.socket);
      };
      return client;
    });
  const sessions = open();
  t.after(async () => {
    await sessions.shutdown();
    store.close();
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const stanza = async (
    { lid, phone, name }: (typeof people)[number],
    id: string,
    message: proto.IMessage,
    at = now(),
    more: BinaryNode['attrs'] = {},
  ): Promise<BinaryNode> => {
    const { type, ciphertext } = await senders
      .get(lid)!
      .encryptMessage({ jid: device, data: encodeWAMessage(message) });
    const from = lid + '@lid',
      attrs = { from, id, t: String(at), type: 'text', notify: name };
    return make('message', { ...attrs, addressing_mode: 'lid', sender_pn: phone + '@' + host, ...more }, [
      make('enc', { v: '2', type }, ciphertext),
    ]);
  };
  return {
    tmp,
    server,
    store,
    sessions,
    clients,
    open,
    stanza,
    account: () => store.account('demo'),
    text: (person: (typeof people)[number], id: string, conversation: string, at?: number) =>
      stanza(person, id, { conversation }, at),
    saved: () =>
      store
        .all<{ data: string }>("SELECT data FROM messages WHERE account='demo' ORDER BY rowid")
        .map((r) => JSON.parse(r.data)),
    // Nothing is waiting, on either side.
    quiet: () =>
      until(
        () => !server.queue.length && !store.one('SELECT 1 FROM arrivals LIMIT 1'),
        'the messages to be archived',
      ),
  };
}
