import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { atomic, home, free, hash } from '../core/disk.ts';
import { check, PublicError, safeError, Uncertain, type Account, type Message } from '../core/model.ts';
import { access, profiles, dropProfile, setProfile, rights } from '../core/access.ts';
import type { Api } from '../interfaces/api.ts';
import type { Door } from '../modules/activity.ts';
import { canonical } from '../modules/addresses.ts';
import { entries, news, preview, type Entry } from '../modules/browse.ts';
import pkg from '../../package.json' with { type: 'json' };
import { Pairings } from './pairing.ts';
import { Media } from './media.ts';

// The page knows an account by this key, because its name may change and even go to another account.
const keyOf = ({ id, provider, identity }: Account) => (identity ? hash(provider + identity) : id);
const port = z.number().int().min(1024).max(65535);
const request = z.strictObject({ op: z.string(), args: z.record(z.string(), z.unknown()) });
const id = z.string().min(1).max(256);
const time = z.number().int().min(0);
const stretch = z.strictObject({
  account: id,
  chat: id,
  older: id.optional(),
  newer: id.optional(),
  around: id.optional(),
  since: time.optional(),
  until: time.optional(),
  known: z.string().max(64).optional(),
  reading: z.string().max(64).optional(),
});
const list = z.strictObject({ account: id, chats: z.array(id).max(10000) });
const visits = z.strictObject({ account: id, since: z.record(id, time) });
const profile = z.strictObject({
  name: z.string(),
  revision: z.string(),
  accounts: z.array(z.string()).min(1),
  chats: z.record(z.string(), z.array(z.string().min(1)).min(1)),
  permissions: z.array(z.enum(rights)).min(1),
});
// Whoever asks from here counts as a person in the activity log.
const door: Door = { via: 'page' };
// New RPC operations stay private until deliberately exposed here.
const allowed = new Set([
  'activity.list',
  'accounts.add',
  'accounts.configure',
  'accounts.rename',
  'accounts.remove',
  'chats.browse',
  'chats.usage',
  'chats.keep',
  'chats.reactions',
  'messages.search',
  'messages.send',
  'messages.reply',
  'messages.react',
  'messages.status',
  'messages.delete',
  'attachments.upload',
  'attachments.retry',
  'attachments.release',
  'sync.pause',
  'sync.resume',
  'sync.history',
  'cleanup.preview',
  'cleanup.confirm',
]);
// These also answer under the version, so that no cache on the way mixes the files of two versions.
const files = new Map([
  ['/', 'text/html'],
  ['/style.css', 'text/css'],
  ['/app.js', 'text/javascript'],
  ['/ui.js', 'text/javascript'],
  ['/admin.js', 'text/javascript'],
  ['/chat.js', 'text/javascript'],
  ['/accounts.js', 'text/javascript'],
  ['/activity.js', 'text/javascript'],
  ['/feed.js', 'text/javascript'],
  ['/keeping.js', 'text/javascript'],
  ['/outbox.js', 'text/javascript'],
  ['/profiles.js', 'text/javascript'],
  ['/react.js', 'text/javascript'],
  ['/visits.js', 'text/javascript'],
]);
const versioned = '/' + pkg.version + '/';

function send(res: http.ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

class Panel {
  api: Api;
  stopped = false;
  // An open page takes the token of a restarted service, unless the version changed.
  token = pkg.version + ' ' + randomUUID();
  born = Date.now();
  pairing = new Pairings();
  media = new Media();
  // The conversations that were opened here, each one with its line in the activity log.
  private readings = new Map<string, string>();
  constructor(api: Api) {
    this.api = api;
  }
  // What the page does without an operation of its own leaves a line too.
  private log<T>(op: string, args: Record<string, unknown>, act: () => T | Promise<T>) {
    return this.api.activity.record(door, 'owner', op, args, act);
  }
  // An open conversation asks for its news and its photos by itself, as a part of the reading that opened it.
  // Without one, this begins another.
  private async read<T extends object>(
    reading: unknown,
    account: unknown,
    chat: unknown,
    act: () => T,
  ): Promise<T & { reading?: string }> {
    const place = JSON.stringify([account, chat]);
    if (this.readings.get(String(reading)) === place) return act();
    const result: T & { rows?: unknown[] } = await this.log('messages.list', { account, chat }, act);
    // Nobody has read anything where nothing is saved.
    if (result.rows?.length === 0) return result;
    const begun = randomUUID();
    this.readings.set(begun, place);
    if (this.readings.size > 1000) this.readings.delete(this.readings.keys().next().value!);
    return { ...result, reading: begun };
  }
  async invoke(op: string, args: Record<string, unknown>) {
    const sessions = this.api.sessions,
      store = sessions.s;
    check(
      !sessions.closing && !sessions.maintenance && !store.one('SELECT id FROM maintenance'),
      'Service unavailable during maintenance.',
    );
    const named = (key: unknown) => store.accounts().find((a) => keyOf(a) === key)?.id ?? String(key);
    if ('account' in args) args = { ...args, account: named(args.account) };
    // WhatsApp may tell the current address of a conversation while it is open.
    const a = store.accounts().find(({ id }) => id === args.account);
    if (a && args.chat) {
      const current = (chat: unknown) => (typeof chat === 'string' ? canonical(store, a, chat) : chat);
      args = { ...args, chat: Array.isArray(args.chat) ? args.chat.map(current) : current(args.chat) };
    }
    if (allowed.has(op)) {
      const result = await this.api.call('owner', op, args, door);
      if (op === 'chats.browse') {
        const { total, rows } = result as { total: number; rows: Entry[] };
        const a = store.account(String(args.account));
        return { total, rows: rows.map((row) => ({ ...row, preview: preview(store, a, row.id) })) };
      }
      if (op === 'messages.search') {
        const names = new Map(entries(store, String(args.account)).map(({ entry }) => [entry.id, entry]));
        return (result as Message[]).map((m) => ({ ...m, in: names.get(m.chat.id) }));
      }
      if (op === 'accounts.rename') {
        const { root, oldRoot, ...preview } = result as Record<string, unknown>;
        return preview;
      }
      return result;
    }
    switch (op) {
      case 'overview':
        return {
          accounts: (
            (await this.api.call('owner', 'accounts.list', {})) as {
              id: string;
              root: string;
              status: string;
            }[]
          ).map(({ root, ...item }) => ({
            ...item,
            key: keyOf(store.account(item.id)),
            // Paths stay out of the page, except the one that a person has to bring back.
            ...(item.status === 'folder missing' && { folder: root }),
          })),
          // While it stays the same, nothing else on the page needs to be asked again.
          change:
            this.born +
            ' ' +
            (store.one<{ change: number }>('SELECT total_changes() AS change')!.change -
              this.api.activity.changes),
        };
      case 'chats.news': {
        const { account, since } = visits.parse(args);
        return news(store, store.account(account).id, since);
      }
      // The name of each of these chats, also of those that are no longer here.
      case 'chats.names': {
        const { account, chats } = list.parse(args);
        const names = new Map(entries(store, account, chats).map(({ entry }) => [entry.id, entry.label]));
        return chats.map((chat) => ({ id: chat, label: names.get(chat) ?? chat, gone: !names.has(chat) }));
      }
      case 'messages.page': {
        const { account, chat, reading, ...at } = stretch.parse(args);
        return this.read(reading, account, chat, () =>
          this.api.messenger.page(store.account(account), chat, at),
        );
      }
      case 'recipient.find': {
        const { account, target } = z.strictObject({ account: z.string(), target: z.string() }).parse(args);
        return this.api.messenger.find(store.account(account), target);
      }
      case 'web.status':
        return { ...this.api.web!.status(), reserve: store.settings.reserveBytes, free: free(home()) };
      case 'web.stop':
        return this.api.call('owner', 'web.stop', {}, door);
      case 'pair.begin':
        return this.log(op, args, () => this.pairing.start(this.api, args));
      case 'pair.poll':
      case 'pair.answer':
      case 'pair.cancel':
        return this.pairing.apply(op, args);
      case 'media.ticket': {
        const { reading, ...asked } = args;
        const issue = () => this.media.issue(sessions, asked);
        return asked.download === true
          ? this.log('attachments.download', asked, issue)
          : this.read(reading, asked.account, asked.chat, issue);
      }
      case 'profiles.list':
        return profiles()
          .sort()
          .map((name) => {
            const p = access(name);
            return { name, ...p, revision: hash(JSON.stringify(p)) };
          });
      case 'profiles.save':
      case 'profiles.drop': {
        const { name, revision, ...data } = profile.parse(args);
        data.accounts = data.accounts.map(named);
        data.chats = Object.fromEntries(Object.entries(data.chats).map(([a, chats]) => [named(a), chats]));
        return this.log(op, { name, permissions: data.permissions }, () => {
          const existing = profiles().includes(name);
          check(
            (existing ? hash(JSON.stringify(access(name))) : '') === revision,
            'Profile changed. Reopen settings.',
          );
          if (op === 'profiles.drop') {
            check(existing, 'Unknown profile.');
            dropProfile(name);
          } else {
            const ids = store.accounts().map((a) => a.id),
              names = (p: Pick<typeof data, 'accounts' | 'chats'>) => [
                ...p.accounts,
                ...Object.keys(p.chats),
              ];
            const gone = names(data).find((a) => a !== '*' && !ids.includes(a));
            // A name that the profile did not have is only what somebody typed.
            const had = !!gone && existing && names(access(name)).includes(gone);
            check(!had, 'There is no account ' + gone + '. Leave it out of this profile.');
            check(!gone, 'One of these accounts is no longer here. Reopen settings.');
            check(
              data.accounts.includes('*') || Object.keys(data.chats).every((a) => data.accounts.includes(a)),
              'Review chat restrictions.',
            );
            setProfile(name, data);
          }
          return {};
        });
      }
      default:
        throw new PublicError('Unknown operation.');
    }
  }
  async request(req: http.IncomingMessage, res: http.ServerResponse) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
    );
    const url = req.url || '',
      host = req.headers.host || '',
      origin = req.headers.origin;
    // The local end of a tunnel may have a different port. Do not trust proxy headers.
    if (
      this.stopped ||
      !/^(127\.0\.0\.1|localhost)(:\d{1,5})?$/.test(host) ||
      (origin !== undefined && origin !== 'http://' + host) ||
      ![undefined, 'same-origin', 'none'].includes(req.headers['sec-fetch-site'] as string | undefined)
    )
      return send(res, 403, { error: 'Use the local address.' });
    try {
      const file = url.startsWith(versioned) ? url.slice(versioned.length - 1) : url;
      if (req.method === 'GET' && files.has(file)) {
        const name = file === '/' ? 'index.html' : file.slice(1);
        const body = fs.readFileSync(path.join(import.meta.dirname, 'public', name), 'utf8');
        res.setHeader('Content-Type', files.get(file) + '; charset=utf-8');
        res.end(
          file === '/' ? body.replace('WEB_TOKEN', this.token).replaceAll('="/', '="' + versioned) : body,
        );
        return;
      }
      if (req.method === 'GET' && url.startsWith('/media/'))
        return await this.media.serve(this.api.sessions, req, res);
      if (req.method !== 'POST' || url !== '/api') return send(res, 404, { error: 'Not found.' });
      if (
        !origin ||
        req.headers['x-chatmirror'] !== this.token ||
        req.headers['content-type'] !== 'application/json'
      )
        return send(res, 403, { error: 'Session changed. Reload this page.' });
      const parts: Buffer[] = [];
      let total = 0;
      for await (const part of req) {
        total += part.length;
        if (total > 524288) {
          res.setHeader('Connection', 'close');
          return send(res, 413, { error: 'Request too large.' });
        }
        parts.push(part);
      }
      check(!this.stopped, 'Web interface stopped.');
      const { op, args } = request.parse(JSON.parse(Buffer.concat(parts).toString()));
      send(res, 200, await this.invoke(op, args));
    } catch (error) {
      if (res.headersSent || res.destroyed) {
        res.destroy();
        return;
      }
      send(res, 400, {
        error:
          error instanceof z.ZodError || error instanceof SyntaxError
            ? 'Check the supplied fields.'
            : safeError(error),
        uncertain: error instanceof Uncertain || undefined,
      });
    }
  }
}
type Listener = { panel: Panel; server: http.Server; port: number };
async function close(listener?: Listener) {
  if (!listener) return;
  listener.panel.stopped = true;
  listener.server.close();
  await listener.panel.pairing.close();
}

export class WebServer {
  private api: Api;
  private current?: Listener;
  private error?: string;
  private changing?: Promise<unknown>;
  private closing = false;
  constructor(api: Api) {
    this.api = api;
  }
  status() {
    const { web } = this.api.sessions.s.settings;
    return { ...web, running: !!this.current?.server.listening, host: '127.0.0.1', error: this.error };
  }
  async boot() {
    if (!this.status().enabled) return;
    try {
      await this.control('web.start', {});
    } catch (e) {
      console.error('Web interface unavailable. ' + safeError(e));
    }
  }
  async control(op: string, input: unknown) {
    if (op === 'web.status') return this.status();
    check(!this.closing && !this.changing, 'Web interface is changing. Check status.');
    const parsed = z.strictObject({ port: port.optional() }).safeParse(input);
    check(parsed.success, 'Use a port from 1024 to 65535.');
    check(['web.start', 'web.stop', 'web.port'].includes(op), 'Unknown web command.');
    const old = this.status();
    const enabled = op === 'web.port' ? old.enabled : op === 'web.start';
    const next = op === 'web.stop' ? old.port : (parsed.data.port ?? old.port);
    this.changing = this.change(enabled, next);
    try {
      await this.changing;
      this.error = undefined;
    } catch (error) {
      this.error = safeError(error);
      throw error;
    } finally {
      this.changing = undefined;
    }
    return this.status();
  }
  private async change(enabled: boolean, port: number) {
    const { settings } = this.api.sessions.s;
    const old = this.current;
    let next = enabled ? old : undefined;
    if (enabled && (!old || old.port !== port)) {
      const panel = new Panel(this.api);
      const server = http.createServer(
        { requestTimeout: 30000, headersTimeout: 10000 },
        (req, res) => void panel.request(req, res),
      );
      await new Promise<void>((resolve, reject) => {
        const fail = () =>
          reject(new PublicError('Cannot listen on 127.0.0.1:' + port + '. Check for a port conflict.'));
        server.once('error', fail);
        server.listen(port, '127.0.0.1', () => {
          server.off('error', fail);
          resolve();
        });
      });
      next = { panel, server, port };
    }
    try {
      if (settings.web.enabled !== enabled || settings.web.port !== port) {
        const web = { enabled, port };
        atomic(path.join(home(), 'settings.json'), JSON.stringify({ ...settings, web }, null, 2) + '\n');
        settings.web = web;
      }
    } catch (e) {
      if (next !== old) await close(next);
      throw e;
    }
    this.current = next;
    if (next !== old) await close(old);
  }
  async shutdown() {
    this.closing = true;
    await this.changing?.catch(() => {});
    await close(this.current);
    this.current = undefined;
  }
}
