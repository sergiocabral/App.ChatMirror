import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import type { TestContext } from 'node:test';
import { Store } from '../src/core/store.ts';
import { Sessions } from '../src/core/sessions.ts';
import { Api } from '../src/interfaces/api.ts';
import { Email } from '../src/providers/email.ts';
import { WebServer } from '../src/web/server.ts';
import { check, Refused, type Factory, type Hooks, type Outgoing } from '../src/core/model.ts';

export async function reserve() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw Error('No port');
  return { port: addr.port, server };
}
export async function unused() {
  const { server, port } = await reserve();
  server.close();
  await once(server, 'close');
  return port;
}

// What a page does, without a browser.
export async function panel(base: string) {
  const home = await fetch(base);
  assert.match(home.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
  assert.equal(home.headers.get('cache-control'), 'no-store');
  const token = (await home.text()).match(/name="chatmirror" content="([^"]+)"/)?.[1];
  assert.ok(token);
  const headers = { 'X-ChatMirror': token, 'content-type': 'application/json', origin: base };
  const post = (op: string, args: unknown = {}, override: Record<string, string> = {}) =>
    fetch(base + '/api', {
      method: 'POST',
      headers: { ...headers, ...override },
      body: JSON.stringify({ op, args }),
    });
  const call = async (op: string, args: unknown = {}) => {
    const res = await post(op, args);
    const body = (await res.json()) as any;
    assert.equal(res.status, 200, op + ' ' + body.error);
    return body;
  };
  return { token, post, call };
}
export async function fixture(t: TestContext) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-web-'));
  const prior = process.env.CHATMIRROR_HOME;
  process.env.CHATMIRROR_HOME = path.join(tmp, 'state');
  const store = new Store();
  store.settings.mirror = path.join(tmp, 'mirror');
  const sent: (Outgoing & { account: string; content?: Buffer })[] = [];
  const hooks: Record<string, Hooks> = {};
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  );
  const factory: Factory = async (a, dir, h) => {
    hooks[a.id] = h;
    if (a.provider === 'email') return new Email(dir, h);
    return {
      async start(pair) {
        if (pair && a.provider === 'telegram') {
          await pair.ask('Login code');
          pair.show('Telegram did not accept this code. Try again.');
          await pair.ask('Two-step verification', true);
        } else if (pair) {
          if (pair.phone) pair.show('ABCD-EFGH');
          else pair.qr?.('synthetic challenge');
          return;
        }
        h.ready(a.identity || a.id + '-fake');
      },
      async history() {},
      async close() {},
      async resolve(target) {
        check(/^(@|\+[1-9])/.test(target), 'Use an international phone number.');
        if (target === '+12025550100') return { id: 'room-2', name: 'Sam Rivera' };
        return { id: target, name: 'New contact' };
      },
      async download() {
        return Readable.from([png]);
      },
      async reactions({ id }) {
        if (a.provider === 'telegram') return id === 'room-0' ? ['🔥', '👍'] : ['👍', '👎', '❤', '🔥'];
        return id === 'room-2' ? [] : undefined;
      },
      async react(m, emoji) {
        if (emoji === '💩') throw new Refused('This chat does not take this reaction.');
        const now = Date.now();
        h.react(m.chat.id, m.id, { type: 'actor', actor: { id: 'me', at: now }, emoji, observedAt: now });
      },
      async send(data) {
        const { path } = data.attachment ?? {};
        sent.push({ ...data, account: a.id, content: path ? fs.readFileSync(path) : undefined });
        if (data.text === 'uncertain') throw Error('Lost provider connection');
        if (data.text === 'refused') throw new Refused('This person does not accept messages.');
        return {
          // Some providers only tell the address of a new person after the first message.
          chat: data.chat.id === '+12025550150' ? { id: 'room-nina', name: 'Nina Park' } : data.chat,
          temporary: data.text === 'temporary',
          id: 'sent-' + sent.length,
          from: 'Me',
          text: data.text,
          mine: true,
          at: Date.now(),
          replyTo: data.reply?.id,
        };
      },
    };
  };
  const sessions = new Sessions(store, factory);
  const api = new Api(sessions);
  const web = (api.web = new WebServer(api));
  t.after(async () => {
    await web.shutdown();
    await sessions.shutdown();
    store.close();
    if (prior === undefined) delete process.env.CHATMIRROR_HOME;
    else process.env.CHATMIRROR_HOME = prior;
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const at = Date.now() - 2 * 86400000 - 600000;
  for (const id of ['studio', 'personal', 'weekend', 'work']) {
    const a = store.add(
      id,
      ['studio', 'weekend'].includes(id) ? 'whatsapp' : 'telegram',
      undefined,
      30,
      id === 'work' ? 104857600 : 0,
    );
    await sessions.connect(a);
    const h = hooks[id]!;
    for (const [i, name] of ['Project team', 'Alex Kim', 'Sam Rivera', 'Maya Chen'].entries()) {
      const chat = { name, id: 'room-' + i, kind: i ? 'direct' : 'group' };
      for (let n = 0; n < (i === 3 ? 55 : 1); n++) {
        const mine = n % 3 === 1;
        const text =
          n === 0
            ? 'Archive needle'
            : n === 50
              ? '<img src=x onerror=alert(1)>'
              : n === 51
                ? 'How about Thursday morning?'
                : n === 52
                  ? 'That works for me. Could you bring the sketches?'
                  : n === 53
                    ? 'Of course. Here’s the preview.'
                    : n === 54
                      ? 'See you at 10!'
                      : 'Notes for the workshop · ' + n;
        const media = n === 53 ? { name: 'preview.png', mime: 'image/png', size: png.length } : undefined;
        await h.receive({
          id: 'm' + n,
          chat,
          text,
          mine,
          from: mine ? 'Me' : name,
          at: at + 1000 * i + n * 10000,
          media,
          pointer: media ? 'fake' : undefined,
        });
      }
    }
    h.react('room-3', 'm52', { type: 'actor', actor: { id: 'Maya' }, emoji: '👍', observedAt: at + 523000 });
    h.edit('room-3', 'm54', 'See you at 10 tomorrow!', Date.now());
    await sessions.m.fetchOne(a, sessions.client(a), () => true);
  }
  await new Promise<void>((resolve) => setImmediate(resolve));
  const start = async () => {
    const port = await unused();
    await web.control('web.start', { port });
    return 'http://127.0.0.1:' + port;
  };
  return { tmp, store, web, api, sessions, sent, hooks, png, start };
}
