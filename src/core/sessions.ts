import fs from 'node:fs';
import { setImmediate as turn } from 'node:timers/promises';
import {
  check,
  dayMs,
  LoginRequired,
  partly,
  PublicError,
  safeError,
  Temporary,
  wait,
  type Account,
  type Client,
  type Factory,
  type Hooks,
  type Pair,
} from './model.ts';
import { privateDir, sessionDir } from './disk.ts';
import { canonical } from '../modules/addresses.ts';
import { Arrivals, Reactions } from '../modules/arrivals.ts';
import { compare } from '../modules/inbox.ts';
import { choose, realign, type Plan } from '../modules/keeping.ts';
import { settle } from '../modules/messenger.ts';
import { FolderMissing, Mirror, record, type Row } from '../modules/mirror.ts';
import type { Store } from './store.ts';

export const factory: Factory = async (a, d, h) => {
  switch (a.provider) {
    case 'telegram':
      return new (await import('../providers/telegram.ts')).Telegram(d, h);
    case 'email':
      return new (await import('../providers/email.ts')).Email(d, h);
    case 'whatsapp':
      return new (await import('../providers/whatsapp.ts')).WhatsApp(d, h, a.days === 0);
  }
};

const minutes = 60000;
type Running = {
  client?: Client;
  status: string;
  ready: boolean;
  // Downloading an attachment, and when to look for another one.
  busy: boolean;
  media: number;
  history?: Promise<void>;
  // When to try an incomplete history again, and how many times it already failed.
  again: number;
  tries: number;
  warned?: boolean;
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
  // Problems that end by themselves, unlike the warnings saved with the account.
  faults = new Map<string, string>();
  causes = new Map<string, string>();
  arrivals: Arrivals;
  // Reactions that arrived before their message.
  private early = new Map<string, Reactions>();
  private pumping = new Set<string>();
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
  async exclusive(a: Account, apply: () => string) {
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
      current = apply();
      const early = this.early.get(a.id),
        cause = this.causes.get(a.id);
      this.forget(a.id);
      if (early) this.early.set(current, early);
      if (!reconnect && previous) this.states.set(current, previous);
      if (!reconnect && cause) this.causes.set(current, cause);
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
    this.m.freed = () => this.roomier();
    this.arrivals = new Arrivals(this.m);
    this.factory = create;
  }
  boot() {
    // Nobody waits for these anymore.
    this.s.run("UPDATE requests SET status='unknown' WHERE status='pending'");
    this.timer = setInterval(() => this.tick(), 500);
    for (const a of this.s.accounts()) {
      this.m.sweep(a);
      realign(this.s, a);
      if (a.active === 1 && !a.paused) void this.connect(a).catch(() => {});
    }
  }
  status(a: Account) {
    return {
      id: a.id,
      provider: a.provider,
      status: a.paused
        ? 'paused'
        : this.clients.get(a.id)?.status ||
          this.states.get(a.id) ||
          (a.active === -1 ? 'files only' : a.identity ? 'offline' : 'login required'),
      days: a.days,
      quota: a.quota,
      since: a.since ? new Date(a.since).toISOString() : 'all',
      last: a.last ? new Date(a.last).toISOString() : null,
      issue: this.faults.get(a.id) || this.causes.get(a.id) || a.gap || this.arrivals.issue(a),
      syncing: !!this.clients.get(a.id)?.history,
      ...this.s.usage(a.id),
    };
  }
  private busy() {
    return !!this.maintenance || !!this.s.one('SELECT id FROM maintenance');
  }
  private forget(id: string) {
    for (const known of [this.states, this.attempts, this.faults, this.causes, this.early]) known.delete(id);
  }
  private reactions(id: string) {
    let known = this.early.get(id);
    if (!known) this.early.set(id, (known = new Reactions(this.m)));
    return known;
  }
  // Move what arrived to the archive in small steps, so a large import never holds the rest.
  private pump(id: string) {
    if (this.pumping.has(id)) return;
    this.pumping.add(id);
    setImmediate(() => {
      this.pumping.delete(id);
      try {
        const a = this.s.one<Account>('SELECT * FROM accounts WHERE id=?', id);
        if (a && !a.paused && this.archive(a)) this.pump(id);
      } catch {
        // The next tick tries again and shows the problem.
      }
    });
  }
  private archive(a: Account) {
    if (!a.identity || a.active === -1 || this.busy() || !this.arrivals.any(a)) return false;
    this.m.present(a);
    if (!this.m.canWrite(a, 0)) {
      this.m.low(a);
      return false;
    }
    this.arrivals.apply(a, this.reactions(a.id), 50);
    this.wake(a.id);
    this.m.flush(a, 4);
    return true;
  }
  // There may be another attachment to download.
  wake(id: string) {
    const r = this.clients.get(id);
    if (r) r.media = 0;
  }
  tick() {
    if (this.busy()) return;
    for (const a of this.s.accounts()) {
      if (a.active < 0 || !a.identity) continue;
      const entry = this.clients.get(a.id);
      if (a.paused) {
        if (entry) void this.stop(a, false);
        continue;
      }
      try {
        this.pump(a.id);
        this.m.flush(a);
        this.faults.delete(a.id);
      } catch (error) {
        const missing = error instanceof FolderMissing;
        this.faults.set(a.id, safeError(error, 'Cannot update mirror. Check path and permissions.'));
        if (missing && entry?.ready) void this.stop(a, false).then(() => this.disconnected(a, error));
        continue;
      }
      if (!entry?.client || !entry.ready || this.s.account(a.id).paused) continue;
      const now = Date.now();
      if (now >= entry.again) this.sync(a, entry);
      if (entry.busy || now < entry.media) continue;
      entry.busy = true;
      void this.m
        .fetchOne(a, entry.client, () => this.live(a, entry) && !this.s.account(a.id).paused)
        .then(
          (next) => {
            entry.media = next;
          },
          () => {
            entry.media = Date.now() + minutes;
            if (this.live(a, entry)) this.m.gap(a, 'Attachment transfer failed. Check storage and resume.');
          },
        )
        .finally(() => {
          entry.busy = false;
        });
    }
  }
  private saved(a: Account) {
    const dir = sessionDir(a.id);
    return a.active === 1 && fs.existsSync(dir) && fs.readdirSync(dir).length > 0;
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
    // Without the folder, only the login can go. After that, a second removal erases what is left here.
    const missing = !!a.identity && !this.m.here(a);
    if (missing && files && a.active) throw new FolderMissing();
    this.s.run('UPDATE accounts SET active=0,paused=0 WHERE id=?', a.id);
    const loggedOut = await this.stop(a, true);
    await partly(async () => {
      const fresh = this.s.account(a.id);
      // What arrived waits for the folder.
      if (!missing) while (this.archive(fresh)) await turn();
      if (files && a.identity) {
        check(
          missing || !this.arrivals.any(a),
          'Messages still wait to be archived. Free space and try again.',
        );
        if (!missing) await this.m.flushAll(fresh);
        this.m.detach(fresh);
      }
      fs.rmSync(sessionDir(a.id), { recursive: true, force: true });
      this.forget(a.id);
      if (!a.identity) this.s.run('DELETE FROM accounts WHERE id=?', a.id);
    });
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
    if (!a.active && a.paused && days === undefined) {
      // Without a login, there may still be messages that did not fit.
      this.s.run("UPDATE accounts SET paused=0,gap='' WHERE id=?", a.id);
      return;
    }
    check(a.active === 1, 'Reconnect in the local menu.');
    const r = this.clients.get(a.id);
    check(!r || (r.ready && !r.history), 'Account is still connecting or importing.');
    const since =
      days === undefined ? a.since : days === 0 ? 0 : Math.min(a.since, Date.now() - days * dayMs);
    this.s.run(
      "UPDATE accounts SET paused=0,gap='',since=?,days=? WHERE id=?",
      since,
      days === undefined ? a.days : since === 0 ? 0 : Math.max(a.days, days),
      a.id,
    );
    // A person who asks for more also asks again for what the provider did not have before.
    if (days !== undefined) {
      this.s.run('DELETE FROM history WHERE account=?', a.id);
      this.s.askAuthors(a.id);
    }
    this.refetch(a);
    // Everything starts over, and what a person asked for goes on being wanted.
    this.s.run('DELETE FROM attempts WHERE account=? AND tries>=0', a.id);
    this.s.run('UPDATE attempts SET tries=-1,after=0 WHERE account=?', a.id);
    const fresh = this.s.account(a.id);
    if (r) {
      r.media = r.tries = 0;
      this.sync(fresh, r);
    } else void this.connect(fresh).catch(() => {});
  }
  // Ask again for the newest attachments that failed, and in one chat also for those that were given up. A single
  // one goes before the others, even if it was waiting for its next try or the chat keeps no files.
  refetch(a: Account, chat: string | null = null, message: string | null = null, limit = -1) {
    let { changes } = this.s.run(
      `UPDATE messages SET data=iif(download='skipped',json_remove(data,'$.media.error'),data),download='pending'
 WHERE rowid IN (SELECT rowid FROM messages
 WHERE account=? AND (download='failed' OR (download='gone' AND ? IS NOT NULL) OR (download='skipped' AND ? IS NOT NULL))
 AND chat=coalesce(?,chat) AND id=coalesce(?,id) ORDER BY at DESC LIMIT ?)`,
      a.id,
      chat,
      message,
      chat,
      message,
      limit,
    );
    if (message)
      ({ changes } = this.s.run(
        `INSERT OR REPLACE INTO attempts SELECT account,chat,id,-1,0 FROM messages
 WHERE account=? AND chat=? AND id=? AND download='pending'`,
        a.id,
        chat,
        message,
      ));
    else if (chat) this.clients.get(a.id)?.client?.askAgain?.();
    this.wake(a.id);
    return changes;
  }
  keep(a: Account, plan: Plan) {
    const files = choose(this.s, a, plan);
    const r = this.clients.get(a.id);
    // What was missed in the meantime may still be at the provider.
    if (r && plan.moves.some((m) => m.from === 'nothing' && m.to !== 'nothing')) r.again = 0;
    this.wake(a.id);
    return files;
  }
  configure(a: Account, quota: number) {
    this.s.run('UPDATE accounts SET quota=? WHERE id=?', quota, a.id);
    this.roomier();
  }
  // Files that did not fit may fit now, in any account, because all of them share the disk.
  roomier() {
    this.s.run(`UPDATE attempts SET after=0 WHERE after>0 AND EXISTS (SELECT 1 FROM messages m
 WHERE m.account=attempts.account AND m.chat=attempts.chat AND m.id=attempts.id AND m.download='pending'
  AND json_extract(m.data,'$.media.error')='waiting for space')`);
    for (const id of this.clients.keys()) this.wake(id);
  }
  sync(a: Account, r: Running) {
    if (!r.client || r.history || !this.live(a, r)) return;
    const started = Date.now();
    const active = () => this.live(a, r) && !this.s.account(a.id).paused;
    // Try again by itself, less often each time.
    const later = () => {
      r.again = Date.now() + ([1, 5, 15][r.tries++] ?? 60) * minutes;
    };
    r.again = Infinity;
    r.warned = false;
    r.history = r.client
      .history(a.since)
      .then((gone) => {
        if (!active()) return;
        this.s.run('UPDATE accounts SET last=? WHERE id=?', started, a.id);
        if (r.warned) return later();
        r.tries = 0;
        this.s.run('UPDATE accounts SET gap=? WHERE id=?', gone || '', a.id);
      })
      .catch((error) => {
        if (!active()) return;
        this.m.gap(
          a,
          error instanceof PublicError
            ? error.message
            : 'History incomplete. ChatMirror tries again by itself.',
        );
        later();
      })
      .finally(() => {
        r.history = undefined;
      });
  }
  // The details may come from a function, so that nobody has to type them while the saved login still works.
  async connect(account: Account, pair?: Pair | (() => Promise<Pair>)) {
    const a = account;
    check(!this.maintenance || !pair, 'Maintenance in progress.');
    check(!this.stopping.has(a.id), 'Account is stopping. Check account status.');
    check(this.s.account(a.id).root === a.root, 'Account changed. Select it again.');
    const entry = this.clients.get(a.id);
    check(!this.closing && !(entry && (entry.ready || !pair)), 'Account already connected or connecting.');
    if (!pair) return this.open(a);
    if (entry) await this.stop(a, false);
    this.s.run('UPDATE accounts SET paused=0 WHERE id=?', a.id);
    const asked = typeof pair === 'function',
      signal = asked ? undefined : pair.signal;
    // A good login goes first, whatever the reason to connect again. Typed email details replace it if they work.
    if (this.saved(a) && (asked || a.provider !== 'email'))
      try {
        return await this.open(a, undefined, signal);
      } catch (error) {
        if (!(error instanceof LoginRequired) || signal?.aborted) throw error;
      }
    const details = asked ? await pair() : pair;
    if (asked) {
      // The person may have connected it elsewhere while the questions were open.
      const { active, identity } = this.s.account(a.id);
      check(
        !this.clients.has(a.id) &&
          active === a.active &&
          identity === a.identity &&
          // A login that works leaves this state, even if the account is paused or offline now.
          (!this.saved(a) || this.states.get(a.id) === 'login required'),
        'This account was connected meanwhile. Its login stays as it is.',
      );
    }
    if (a.provider !== 'email') fs.rmSync(sessionDir(a.id), { force: true, recursive: true });
    await this.open(a, details);
  }
  private async open(account: Account, pair?: Pair, signal = pair?.signal) {
    let a = account;
    check(!this.closing && !this.clients.has(a.id), 'Account already connected or connecting.');
    clearTimeout(this.retry.get(a.id));
    this.retry.delete(a.id);
    const dir = privateDir(sessionDir(a.id));
    const r: Running = {
      status: 'connecting',
      ready: false,
      busy: false,
      media: 0,
      again: Infinity,
      tries: 0,
      count: 0,
    };
    this.clients.set(a.id, r);
    // A first login, or one after the person removed the login. It may start a new folder.
    const renewed = !a.identity || (!!pair && a.active !== 1);
    const live = () => this.live(a, r);
    const active = () => live() && r.ready && !this.s.account(a.id).paused;
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    // A socket can fail before start() settles.
    void promise.catch(() => {});
    r.reject = reject;
    const cancel = () => reject(new Temporary('Canceled.'));
    signal?.addEventListener('abort', cancel);
    if (signal?.aborted) cancel();
    const timeout = setTimeout(
      () => reject(new Temporary('Pairing or connection timed out.')),
      pair ? 300000 : 90000,
    );
    const reactions = this.reactions(a.id);
    let writes = 0;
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
          this.m.verify(a, renewed);
          if (a.active === -1) this.m.reindex(a);
          this.s.run('UPDATE accounts SET identity=?,active=1,paused=0 WHERE id=?', identity, a.id);
          a = this.s.account(a.id);
          r.status = 'connected';
          r.ready = true;
          for (const known of [this.attempts, this.states, this.causes]) known.delete(a.id);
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
        if (!live()) return;
        r.again = Math.min(r.again, Date.now() + (text ? 1 : 5) * minutes);
        if (!text) return;
        r.warned = true;
        this.m.gap(a, text);
      },
      stopped: (loggedOut, reason) => {
        if (!live()) return;
        const error = loggedOut ? new LoginRequired(reason) : new Temporary(reason ?? 'Connection failed.');
        if (r.ready) void this.stop(a, false).then(() => this.disconnected(a, error, !!reason));
        else reject(error);
      },
      arrive: (identity, items) => {
        // Even while this connection closes. A late one still finds a renamed account.
        const owner =
          this.s.one<Account>(
            'SELECT * FROM accounts WHERE provider=? AND identity=?',
            a.provider,
            identity,
          ) ?? this.s.one<Account>("SELECT * FROM accounts WHERE id=? AND identity=''", a.id);
        if (!owner) return;
        this.arrivals.keep(owner, identity, items);
        this.pump(owner.id);
      },
      archived: async () => {
        while (this.arrivals.any(a)) {
          check(active(), 'Sync paused.');
          this.pump(a.id);
          await wait(10);
        }
      },
      contacts: (chats) => {
        if (active())
          this.s.tx(() => {
            for (const c of chats) if (c.id) this.m.contact(a, c);
          });
      },
      receive: async (m, history) => {
        check(active(), 'Sync paused.');
        const fresh = this.s.account(a.id);
        check(roomForUpdate(), 'Insufficient space.');
        this.m.ingest(fresh, m, history);
        reactions.settle(a, m);
        r.media = 0;
        if (++r.count % 64 === 0) {
          this.m.flush(fresh, 4);
          await turn();
        }
      },
      react: (chat, id, change) => {
        if (active() && chat && id && roomForUpdate()) reactions.add(a, chat, id, change);
      },
      get: (chat, id) => {
        if (!active()) return;
        const row = this.m.row(a, chat, id);
        return row ? record(row) : undefined;
      },
      inbox: (ids) => (active() ? compare(this.m, a, ids) : ids),
      cleaned: (chat, at, files) =>
        active() && this.m.cut(a, chat, 'text', at) && (!files || this.m.cut(a, chat, 'media', at)),
      anchors: (since) =>
        this.s
          .all<Row>(
            // The data comes from the row of the only min().
            `SELECT m.data,min(m.at) first FROM messages m LEFT JOIN history h USING(account,chat)
 WHERE m.account=? AND coalesce(h.since,9e15)>? AND m.at>=coalesce(h.since,0) GROUP BY m.chat HAVING first>? ORDER BY
 (SELECT at FROM messages n WHERE n.account=m.account AND n.chat=m.chat ORDER BY at DESC LIMIT 1) DESC`,
            a.id,
            since,
            since,
          )
          .map(record)
          .filter((m) => this.m.keeps(a, m.chat) !== 'nothing'),
      recent: () => {
        const row = this.s.one<Row>(
          `SELECT * FROM messages m WHERE account=? AND EXISTS
 (SELECT 1 FROM messages o WHERE o.account=m.account AND o.chat=m.chat AND o.at<m.at) ORDER BY at DESC LIMIT 1`,
          a.id,
        );
        return row && record(row);
      },
      wanted: (chat) => this.m.keeps(a, { id: chat }) !== 'nothing',
      past: (chat) => this.s.one('SELECT since,until FROM history WHERE account=? AND chat=?', a.id, chat),
      covered: (chat, since, until = Date.now()) => {
        // What came after a choice to keep nothing is missing here.
        if (active() && this.m.keeps(a, { id: chat }) !== 'nothing')
          this.s.run(
            `INSERT INTO history VALUES(?,?,?,?)
 ON CONFLICT(account,chat) DO UPDATE SET since=excluded.since,until=excluded.until`,
            a.id,
            canonical(this.s, a, chat),
            since,
            until,
          );
      },
      deleted: (chat, ids) => {
        if (active()) this.m.deleted(a, chat, ids);
      },
      edit: (chat, id, text, at) => {
        if (active()) this.m.edit(a, chat, id, text, at);
      },
      outcome: (id, reason) => {
        settle(this.m, a, id, reason);
        r.media = 0;
      },
    };
    try {
      // Without its folder, an account cannot save anything. Do not even connect.
      if (!renewed) this.m.present(a);
      r.client = await this.factory(a, dir, hooks);
      if (!live()) {
        await r.client.close(false);
        return;
      }
      void r.client.start(pair).catch(reject);
      await promise;
      if (live()) this.sync(a, r);
    } catch (error) {
      if (live()) {
        // Only a login made right now goes away with its failure. A saved one stays in use.
        const created = !!pair && a.provider !== 'email';
        await this.stop(a, created);
        if (created) {
          fs.rmSync(dir, { force: true, recursive: true });
          this.s.run('DELETE FROM arrivals WHERE account=? AND identity<>?', a.id, account.identity);
        }
        if (pair && !this.saved(a)) this.states.set(a.id, 'login required');
        else this.disconnected(a, pair ? new Temporary('Login unchanged.') : error);
      }
      throw error instanceof PublicError ? error : new PublicError(safeError(error));
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', cancel);
      r.reject = undefined;
    }
  }
  disconnected(a: Account, error?: unknown, slow = false) {
    if (this.closing || this.clients.has(a.id)) return;
    if (error instanceof LoginRequired) {
      this.states.set(a.id, 'login required');
      if (error.reason) this.causes.set(a.id, error.reason);
      return;
    }
    const missing = error instanceof FolderMissing;
    this.states.set(a.id, missing ? 'folder missing' : 'retrying');
    if (error instanceof PublicError && (slow || !(error instanceof Temporary || missing)))
      this.causes.set(a.id, error.message);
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
        missing ? 15000 : slow ? 120000 : Math.min(120000, 2000 * 2 ** Math.min(attempt, 6)),
      ),
    );
  }
  async shutdown() {
    this.closing = true;
    await this.maintenance;
    clearInterval(this.timer);
    for (const timeout of this.retry.values()) clearTimeout(timeout);
    // A large import leaves more pages than anyone waits for. The next start writes the rest.
    const end = Date.now() + 5000;
    await Promise.all(
      this.s.accounts().map(async (a) => {
        await this.stop(a, false);
        this.m.sweep(a);
        if (a.identity && a.active !== -1 && !a.paused)
          try {
            while (this.m.flush(a) && Date.now() < end) await turn();
          } catch {
            this.m.gap(a, 'Pending mirror writes. Check disk on next start.');
          }
      }),
    );
  }
}
