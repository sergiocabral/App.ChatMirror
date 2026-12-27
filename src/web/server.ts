import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { atomic, home, free, hash } from '../core/disk.ts';
import { check, PublicError, safeError, Uncertain } from '../core/model.ts';
import { access, profiles, dropProfile, setProfile, rights } from '../core/access.ts';
import type { Api } from '../interfaces/api.ts';
import { canonical } from '../modules/addresses.ts';
import pkg from '../../package.json' with { type: 'json' };
import { Pairings } from './pairing.ts';
import { Media } from './media.ts';

const port = z.number().int().min(1024).max(65535);
const request = z.strictObject({ op: z.string(), args: z.record(z.string(), z.unknown()) });
const profile = z.strictObject({
  name: z.string(),
  revision: z.string(),
  accounts: z.array(z.string()).min(1),
  chats: z.record(z.string(), z.array(z.string().min(1)).min(1)),
  permissions: z.array(z.enum(rights)).min(1),
});
// New RPC operations stay private until deliberately exposed here.
const allowed = new Set([
  'accounts.list',
  'accounts.add',
  'accounts.configure',
  'accounts.rename',
  'accounts.remove',
  'chats.browse',
  'messages.list',
  'messages.search',
  'messages.send',
  'messages.reply',
  'messages.status',
  'messages.delete',
  'attachments.upload',
  'sync.pause',
  'sync.resume',
  'sync.history',
  'cleanup.preview',
  'cleanup.confirm',
]);
const files = new Map([
  ['/', 'text/html'],
  ['/style.css', 'text/css'],
  ['/app.js', 'text/javascript'],
  ['/ui.js', 'text/javascript'],
  ['/admin.js', 'text/javascript'],
  ['/chat.js', 'text/javascript'],
  ['/outbox.js', 'text/javascript'],
]);

function send(res: http.ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

class Panel {
  api: Api;
  stopped = false;
  // An open page takes the token of a restarted service, unless the version changed.
  token = pkg.version + ' ' + randomUUID();
  pairing = new Pairings();
  media = new Media();
  constructor(api: Api) {
    this.api = api;
  }
  async invoke(op: string, args: Record<string, unknown>) {
    const sessions = this.api.sessions,
      store = sessions.s;
    check(
      !sessions.closing && !sessions.maintenance && !store.one('SELECT id FROM maintenance'),
      'Service unavailable during maintenance.',
    );
    // WhatsApp may tell the current address of a conversation while it is open.
    if (typeof args.account === 'string' && typeof args.chat === 'string')
      args = { ...args, chat: canonical(store, store.account(args.account), args.chat) };
    if (allowed.has(op)) {
      const result = await this.api.call('owner', op, args);
      // Paths stay out of the page, except the one that a person has to bring back.
      if (op === 'accounts.list')
        return (result as { root: string; status: string }[]).map(({ root, ...item }) =>
          item.status === 'folder missing' ? { ...item, folder: root } : item,
        );
      if (op === 'accounts.rename') {
        const { root, oldRoot, ...preview } = result as Record<string, unknown>;
        return preview;
      }
      return result;
    }
    switch (op) {
      case 'messages.position': {
        const { account, chat, message } = z
          .strictObject({ account: z.string(), chat: z.string(), message: z.string() })
          .parse(args);
        const a = store.account(account);
        sessions.m.message(a, chat, message);
        return sessions.m.position(a, chat, message);
      }
      case 'recipient.find': {
        const { account, target } = z.strictObject({ account: z.string(), target: z.string() }).parse(args);
        return this.api.messenger.find(store.account(account), target);
      }
      case 'web.status':
        return { ...this.api.web!.status(), reserve: store.settings.reserveBytes, free: free(home()) };
      case 'web.stop':
        return this.api.call('owner', 'web.stop', {});
      case 'pair.begin':
        return this.pairing.start(sessions, args);
      case 'pair.poll':
      case 'pair.answer':
      case 'pair.cancel':
        return this.pairing.apply(op, args);
      case 'media.ticket':
        return this.media.issue(sessions, args);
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
        const existing = profiles().includes(name);
        check(
          (existing ? hash(JSON.stringify(access(name))) : '') === revision,
          'Profile changed. Reopen settings.',
        );
        if (op === 'profiles.drop') {
          check(existing, 'Unknown profile.');
          dropProfile(name);
        } else {
          const ids = store.accounts().map((a) => a.id);
          check(
            data.accounts.every((a) => a === '*' || ids.includes(a)),
            'Review account aliases.',
          );
          check(
            Object.keys(data.chats).every(
              (a) => ids.includes(a) && (data.accounts.includes('*') || data.accounts.includes(a)),
            ),
            'Review chat restrictions.',
          );
          setProfile(name, data);
        }
        return {};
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
      if (req.method === 'GET' && files.has(url)) {
        const body = fs.readFileSync(
          path.join(import.meta.dirname, 'public', url === '/' ? 'index.html' : url.slice(1)),
          'utf8',
        );
        res.setHeader('Content-Type', files.get(url) + '; charset=utf-8');
        res.end(url === '/' ? body.replace('WEB_TOKEN', this.token) : body);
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
