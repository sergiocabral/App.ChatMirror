import fs from 'node:fs';
import {
  check,
  dayMs,
  PublicError,
  safeError,
  type Account,
  type Client,
  type Factory,
  type Hooks,
  type ReactionChange,
  type Pair,
} from './model.ts';
import { privateDir, sessionDir } from './disk.ts';
import { observe, canonical } from '../modules/addresses.ts';
import { compare } from '../modules/inbox.ts';
import { Mirror, record, type Row } from '../modules/mirror.ts';
import type { Store } from './store.ts';

const factory: Factory = async (a, d, h) => {
  switch (a.provider) {
    case 'telegram':
      return new (await import('../providers/telegram.ts')).Telegram(d, h);
    case 'email':
      return new (await import('../providers/email.ts')).Email(d, h);
    case 'whatsapp':
      return new (await import('../providers/whatsapp.ts')).WhatsApp(d, h, a.days === 0);
  }
};

class TemporaryDisconnect extends PublicError {}

type Running = {
  client?: Client;
  status: string;
  ready: boolean;
  busy: boolean;
  history?: Promise<void>;
  count: number;
  stopping?: boolean;
  reject?: (e: Error) => void;
};

export class Sessions {
  s: Store;
  m: Mirror;
  clients = new Map<string, Running>();
  retry = new Map<string, NodeJS.Timeout>();
  attempts = new Map<string, number>();
  states = new Map<string, string>();
  factory: Factory;
  timer?: NodeJS.Timeout;
  closing = false;
  maintenance?: Promise<void>;
  stopping = new Set<string>();
  private restart(id: string) {
    if (this.closing || this.s.one('SELECT id FROM maintenance')) return false;
    const a = this.s.account(id);
    if (a.active !== 1 || a.paused) return false;
    this.states.delete(id);
    void this.connect(a).catch(() => {
      // An early local failure (e.g. session permissions) may precede provider retry handling.
      if (!this.closing && !this.clients.has(id) && !this.states.has(id))
        this.states.set(id, 'reconnect failed');
    });
    return true;
  }
  private async drain(a: Account) {
    this.states.set(a.id, 'disconnecting');
    const stopped = this.stop(a, false, { drain: true });
    let timer: NodeJS.Timeout | undefined;
    try {
      const result = await Promise.race([
        stopped,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), 30000);
        }),
      ]);
      if (result === undefined) {
        // A late close can only restart the original account. Never run a delayed rename.
        void stopped.then((ok) => {
          if (ok) this.restart(a.id);
        });
        throw new PublicError('Close timed out. Alias unchanged. Wait for disconnect or restart ChatMirror.');
      }
      check(result, 'Could not close the provider safely. Alias unchanged. Restart ChatMirror.');
    } finally {
      clearTimeout(timer);
    }
  }
  async exclusive(a: Account, apply: (flush: boolean) => string) {
    const entry = this.clients.get(a.id);
    check(!this.closing && !this.maintenance && !this.stopping.has(a.id), 'Account is stopping.');
    check(!entry || entry.ready, 'Wait for pairing or connection to finish.');
    check(!entry?.busy, 'Wait for attachment transfers to finish.');
    const done = Promise.withResolvers<void>();
    this.maintenance = done.promise;
    const hadRetry = this.retry.has(a.id);
    const previous = this.states.get(a.id);
    let current = a.id;
    let reconnect = false;
    try {
      if (entry) await this.drain(a);
      else await this.stop(a, false); // Cancel a scheduled reconnect before touching its paths.
      reconnect = !!entry || hadRetry;
      check(!this.closing, 'ChatMirror is stopping.');
      current = apply(!!entry && !a.paused);
      this.states.delete(a.id);
      this.attempts.delete(a.id);
      if (!reconnect && previous) this.states.set(current, previous);
    } finally {
      this.maintenance = undefined;
      done.resolve();
      if (reconnect) reconnect = this.restart(current);
    }
    return reconnect;
  }
  constructor(store: Store, create: Factory = factory) {
    this.s = store;
    this.m = new Mirror(store);
    this.factory = create;
  }
  boot() {
    this.timer = setInterval(() => this.tick(), 500);
    for (const a of this.s.accounts()) if (a.active === 1 && !a.paused) void this.connect(a).catch(() => {});
  }
  status(a: Account) {
    return {
      id: a.id,
      provider: a.provider,
      status: a.paused
        ? 'paused'
        : this.clients.get(a.id)?.status ||
          this.states.get(a.id) ||
          (a.active === -1 ? 'files only' : 'offline'),
      days: a.days,
      quota: a.quota,
      since: a.since ? new Date(a.since).toISOString() : 'all',
      last: a.last ? new Date(a.last).toISOString() : null,
      issue: a.gap,
      syncing: !!this.clients.get(a.id)?.history,
      ...this.s.usage(a.id),
    };
  }
  tick() {
    if (this.maintenance || this.s.one('SELECT id FROM maintenance')) return;
    for (const a of this.s.accounts()) {
      if (a.active < 0 || !a.identity) continue;
      const entry = this.clients.get(a.id);
      if (a.paused) {
        if (entry) void this.stop(a, false);
        continue;
      }
      try {
        this.m.flush(a);
        if (!entry?.client || !entry.ready || entry.busy || this.s.account(a.id).paused) continue;
        entry.busy = true;
        void this.m
          .fetchOne(a, entry.client, () => this.live(a, entry) && !this.s.account(a.id).paused)
          .catch(() => {
            if (this.live(a, entry)) this.m.gap(a, 'Attachment transfer failed. Check storage and resume.');
          })
          .finally(() => {
            entry.busy = false;
          });
      } catch {
        this.m.gap(a, 'Cannot update mirror. Check path and permissions.');
      }
    }
  }
  live(a: Account, r: Running) {
    return !this.closing && this.clients.get(a.id) === r && !r.stopping;
  }
  client(a: Account) {
    const r = this.clients.get(a.id);
    check(r?.ready && r.client && !r.stopping && !a.paused, 'Account is offline or paused.');
    return r.client;
  }
  async stop(a: Account, logout: boolean, { drain = false } = {}) {
    clearTimeout(this.retry.get(a.id));
    this.retry.delete(a.id);
    const r = this.clients.get(a.id);
    if (!r) return false;
    this.stopping.add(a.id);
    r.stopping = true;
    this.clients.delete(a.id);
    r.reject?.(new PublicError('Session closed.'));
    let closed = false;
    try {
      await r.client?.close(logout);
      if (drain) await r.history;
      closed = !!r.client;
      return closed;
    } catch {
      return false;
    } finally {
      if (drain && !closed) this.states.set(a.id, 'restart required');
      else this.stopping.delete(a.id);
    }
  }
  async remove(a: Account, files: boolean) {
    check(a.active !== -1, 'Archive already detached.');
    if (a.identity) this.m.flush(a, -1, true);
    this.s.run('UPDATE accounts SET active=0,paused=0 WHERE id=?', a.id);
    const loggedOut = await this.stop(a, true);
    fs.rmSync(sessionDir(a.id), { recursive: true, force: true });
    this.states.delete(a.id);
    if (files && a.identity) this.m.detach(a);
    if (!a.identity) this.s.run('DELETE FROM accounts WHERE id=?', a.id);
    return {
      id: a.id,
      retained: files ? 'files' : 'offline',
      loggedOut,
      // An email login leaves nothing behind at the provider.
      notice:
        loggedOut || a.provider === 'email'
          ? undefined
          : 'Local credentials removed. Check the linked device in the provider.',
    };
  }
  async pause(a: Account) {
    check(a.active === 1, 'Account is offline.');
    this.s.run('UPDATE accounts SET paused=1 WHERE id=?', a.id);
    await this.stop(a, false);
  }
  async resume(a: Account, days?: number) {
    check(a.active === 1, 'Reconnect in the local menu.');
    const r = this.clients.get(a.id);
    check(!r || (r.ready && !r.history), 'Account is still connecting or importing.');
    const since =
      days === undefined ? a.since : days === 0 ? 0 : Math.min(a.since, Date.now() - days * dayMs);
    this.s.run(
      "UPDATE accounts SET paused=0,gap='',last=0,since=?,days=? WHERE id=?",
      since,
      days === undefined ? a.days : since === 0 ? 0 : Math.max(a.days, days),
      a.id,
    );
    this.s.run("UPDATE messages SET download='pending' WHERE account=? AND download='failed'", a.id);
    const fresh = this.s.account(a.id);
    if (r) this.sync(fresh, r, since);
    else void this.connect(fresh).catch(() => {});
  }
  sync(a: Account, r: Running, since: number) {
    if (!r.client || r.history || !this.live(a, r)) return;
    r.history = r.client
      .history(since)
      .then(() => {
        if (this.live(a, r) && !this.s.account(a.id).paused)
          this.s.run('UPDATE accounts SET last=? WHERE id=?', Date.now(), a.id);
      })
      .catch(() => {
        if (this.live(a, r) && !this.s.account(a.id).paused)
          this.m.gap(a, 'History incomplete. Use sync resume to retry.');
      })
      .finally(() => {
        r.history = undefined;
      });
  }
  async connect(account: Account, pair?: Pair) {
    let a = account;
    check(!this.maintenance || !pair, 'Maintenance in progress.');
    check(!this.stopping.has(a.id), 'Account is stopping. Check account status.');
    check(this.s.account(a.id).root === a.root, 'Account changed. Select it again.');
    check(!this.clients.has(a.id) && !this.closing, 'Account already connected or connecting.');
    clearTimeout(this.retry.get(a.id));
    this.retry.delete(a.id);
    const dir = privateDir(sessionDir(a.id));
    const r: Running = { status: 'connecting', ready: false, busy: false, count: 0 };
    this.clients.set(a.id, r);
    const live = () => this.live(a, r);
    const active = () => live() && r.ready && !this.s.account(a.id).paused;
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    // A socket can fail before start() settles.
    void promise.catch(() => {});
    r.reject = reject;
    const timeout = setTimeout(
      () => reject(new TemporaryDisconnect('Pairing or connection timed out.')),
      pair ? 300000 : 90000,
    );
    // A provider can deliver a reaction before the original in another
    // history batch. Never create standalone rows or persist unknown targets.
    type PendingReaction = { chat: string; alternate?: string; change: ReactionChange };
    const pending = new Map<string, PendingReaction[]>();
    // Use the original address for a direct-chat actor, including when a
    // later removal arrives under the other verified address.
    const deliver = (chat: string, id: string, event: PendingReaction) => {
      const { change } = event;
      const local =
        chat !== event.chat && change.type === 'actor' && change.actor.id === event.chat
          ? { ...change, actor: { ...change.actor, id: chat } }
          : change;
      return this.m.react(a, chat, id, local);
    };
    let queued = 0,
      writes = 0;
    const roomForUpdate = () => {
      if (++writes % 32 !== 1 || this.m.canWrite(this.s.account(a.id), 0)) return true;
      this.m.low(a);
      return false;
    };
    const hooks: Hooks = {
      ready: (identity) => {
        if (!live()) return;
        try {
          check(
            identity && (!a.identity || identity === a.identity),
            'Identity differs from the saved account.',
          );
          const conflict = this.s.one<{ id: string }>(
            'SELECT id FROM accounts WHERE provider=? AND identity=? AND id<>?',
            a.provider,
            identity,
            a.id,
          );
          check(!conflict, 'Already registered. Use reconnect on the original alias.');
          a = { ...a, identity };
          this.m.verify(a);
          if (a.active === -1) this.m.reindex(a);
          this.s.run('UPDATE accounts SET identity=?,active=1,paused=0 WHERE id=?', identity, a.id);
          a = this.s.account(a.id);
          r.status = 'connected';
          r.ready = true;
          this.attempts.delete(a.id);
          this.states.delete(a.id);
          resolve();
        } catch (e) {
          reject(e);
          throw e;
        }
      },
      status: (status) => {
        if (live()) r.status = status;
      },
      gap: (text) => {
        if (live()) this.m.gap(a, text);
      },
      stopped: (loggedOut, reason) => {
        if (!live()) return;
        if (!r.ready) {
          reject(
            loggedOut
              ? new PublicError(reason || 'Reconnect in the local menu.')
              : new TemporaryDisconnect('Connection failed.'),
          );
          return;
        }
        void this.stop(a, false).then(() => this.disconnected(a, loggedOut));
      },
      linked: (one, other) => {
        if (active()) observe(this.s, a, one, other);
      },
      contacts: (chats) => {
        if (active())
          this.s.tx(() => {
            for (const c of chats) if (c.id) this.m.contact(a, c);
          });
      },
      receive: async (m, history) => {
        if (!active()) throw new PublicError('Sync paused.');
        const fresh = this.s.account(a.id);
        if (!roomForUpdate()) throw new PublicError('Insufficient space.');
        this.m.ingest(fresh, m, history);
        const updates = pending.get(m.id);
        if (updates) {
          const remaining = updates.filter((event) => {
            if (
              canonical(this.s, a, event.chat) !== canonical(this.s, a, m.chat.id) &&
              event.alternate !== m.chat.id
            )
              return true;
            deliver(m.chat.id, m.id, event);
            return false;
          });
          queued -= updates.length - remaining.length;
          if (remaining.length) pending.set(m.id, remaining);
          else pending.delete(m.id);
        }
        if (++r.count % 64 === 0) {
          this.m.flush(fresh, 4);
          await new Promise<void>((ok) => setImmediate(ok));
        }
      },
      react: (chat, id, change, alternate) => {
        if (!active() || !chat || !id || !roomForUpdate()) return;
        const event = { chat, alternate, change };
        if (deliver(chat, id, event) || (alternate && deliver(alternate, id, event))) return;
        if (queued >= 2048) {
          const first = pending.keys().next().value!;
          queued -= pending.get(first)!.length;
          pending.delete(first);
        }
        const updates = pending.get(id) ?? [];
        updates.push(event);
        pending.set(id, updates);
        queued++;
      },
      get: (chat, id) => {
        if (!active()) return;
        const row = this.m.row(a, chat, id);
        return row ? record(row) : undefined;
      },
      inbox: (ids) => (active() ? compare(this.m, a, ids) : ids),
      cleaned: (chat, at, files) =>
        active() && this.m.cut(a, chat, 'text', at) && (!files || this.m.cut(a, chat, 'media', at)),
      anchors: (chat) => {
        if (!active()) return [];
        const rows = chat
          ? this.s.all<Row>(
              'SELECT data FROM messages WHERE account=? AND chat=? ORDER BY at LIMIT 1',
              a.id,
              canonical(this.s, a, chat),
            )
          : this.s.all<Row>('SELECT data,min(at) FROM messages WHERE account=? GROUP BY chat', a.id);
        return rows.map(record);
      },
      deleted: (chat, ids) => {
        if (active()) this.m.deleted(a, chat, ids);
      },
      edit: (chat, id, text, at) => {
        if (active()) this.m.edit(a, chat, id, text, at);
      },
    };
    try {
      r.client = await this.factory(a, dir, hooks);
      if (!live()) {
        await r.client.close(false);
        return;
      }
      void r.client.start(pair).catch(reject);
      await promise;
      if (live())
        this.sync(
          a,
          r,
          a.last && a.provider === 'telegram' && !a.gap ? Math.max(a.since, a.last - dayMs) : a.since,
        );
    } catch (error) {
      if (live()) {
        await this.stop(a, !!pair);
        if (pair) {
          fs.rmSync(dir, { force: true, recursive: true });
          if (!account.identity) this.s.run('DELETE FROM accounts WHERE id=? AND identity=?', a.id, '');
        } else this.disconnected(a, error instanceof PublicError && !(error instanceof TemporaryDisconnect));
      }
      throw new PublicError(safeError(error));
    } finally {
      clearTimeout(timeout);
      r.reject = undefined;
    }
  }
  disconnected(a: Account, loggedOut: boolean) {
    if (this.closing || this.clients.has(a.id)) return;
    this.states.set(a.id, loggedOut ? 'login required' : 'retrying');
    if (loggedOut) return;
    const attempt = (this.attempts.get(a.id) || 0) + 1;
    this.attempts.set(a.id, attempt);
    this.retry.set(
      a.id,
      setTimeout(
        () => {
          if (this.closing) return;
          const fresh = this.s.accounts().find((x) => x.id === a.id);
          if (fresh?.active === 1 && !fresh.paused) void this.connect(fresh).catch(() => {});
        },
        Math.min(120000, 2000 * 2 ** Math.min(attempt, 6)),
      ),
    );
  }
  async shutdown() {
    this.closing = true;
    await this.maintenance;
    clearInterval(this.timer);
    for (const timeout of this.retry.values()) clearTimeout(timeout);
    await Promise.all(
      this.s.accounts().map(async (a) => {
        await this.stop(a, false);
        if (a.identity && a.active !== -1 && !a.paused)
          try {
            this.m.flush(a, -1);
          } catch {
            this.m.gap(a, 'Pending mirror writes. Check disk on next start.');
          }
      }),
    );
  }
}
