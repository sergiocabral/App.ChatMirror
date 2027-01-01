import { profiles } from '../core/access.ts';
import { label } from '../core/disk.ts';
import {
  bytes,
  check,
  clean,
  dayMs,
  Lost,
  Partly,
  providerNames,
  PublicError,
  safeError,
  Temporary,
  Uncertain,
  type Account,
  type Provider,
} from '../core/model.ts';
import type { Store } from '../core/store.ts';
import { canonical } from './addresses.ts';
import { entries, type Entry } from './browse.ts';
import { keepNames, typeNames, type Choice, type Kind } from './keeping.ts';
import { requestId } from './messenger.ts';
import type { Part } from './mirror.ts';

// The way in. Whoever answers there tells it, never the caller, so a command cannot pass for a person.
export type Door = { via: 'page' | 'terminal' | 'command' | 'mcp'; client?: string };
const people = ['page', 'terminal'];

type Args = Record<string, any>;
type Use = {
  // What was done, and the same as something to do.
  words: [did: string, to: string, what: string];
  reading?: boolean;
  // A short fact beside it. Never anything of a message, nor what somebody searched or typed as a secret.
  fact?: (args: Args, result: any) => string;
};
const some = (n: number, one: string) => (n ? n + ' ' + one + (n === 1 ? '' : 's') : 'None');
const limit = (n: number) => (n ? bytes(n) : 'No limit');
function kept({ chat, kind, keep }: { chat?: string | string[]; kind?: Kind; keep: Choice }) {
  const chats = [chat ?? []].flat().length;
  const which = kind ? typeNames[kind][1] + ': ' : chats > 1 ? chats + ' chats: ' : '';
  // A whole type follows nothing else, so it goes back to everything.
  const choice = keep === 'default' && kind ? 'everything' : keep;
  const said = which + (choice === 'default' ? 'like its type' : keepNames[choice]);
  return said.charAt(0).toUpperCase() + said.slice(1);
}
// Everything that leaves a line. An operation that is not here only asks for a state or is a step of another one.
const uses: Record<string, Use> = {
  'messages.list': { words: ['Read', 'read', 'a conversation'], reading: true },
  'messages.search': { words: ['Searched', 'search', 'messages'], reading: true },
  'attachments.download': { words: ['Downloaded', 'download', 'a file'], reading: true },
  'chats.list': { words: ['Listed', 'list', 'conversations'], reading: true },
  'messages.send': { words: ['Sent', 'send', 'a message'] },
  'messages.reply': { words: ['Replied', 'reply', 'to a message'] },
  'messages.react': { words: ['Reacted', 'react', 'to a message'] },
  'messages.unreact': { words: ['Removed', 'remove', 'a reaction'] },
  'messages.delete': {
    words: ['Deleted', 'delete', 'emails'],
    fact: (_, r) => some(r.deleted + r.alreadyRemoved, 'email'),
  },
  'attachments.retry': {
    words: ['Asked', 'ask', 'for missing files'],
    fact: (_, r) => some(r.requested, 'file'),
  },
  'attachments.release': {
    words: ['Deleted', 'delete', 'local files'],
    fact: (_, r) => some(r.deleted, 'file'),
  },
  'cleanup.confirm': {
    words: ['Deleted', 'delete', 'old content from the archive'],
    fact: (_, r) =>
      ({ media: 'The files of ', text: 'The text of ', all: '' })[r.part as Part] +
      some(r.messages, 'message'),
  },
  'chats.keep': {
    words: ['Chose', 'choose', 'what to keep'],
    fact: (v) => kept(v as Parameters<typeof kept>[0]),
  },
  'chats.consolidate': {
    words: ['Joined', 'join', 'split conversations'],
    fact: (_, r) => some(r.conversations, 'conversation'),
  },
  'accounts.add': {
    words: ['Added', 'add', 'an account'],
    fact: (v) => providerNames[v.provider as Provider],
  },
  'accounts.connect': { words: ['Signed in', 'sign in', 'to an account'] },
  'accounts.reconnect': { words: ['Asked', 'ask', 'for a new sign-in'] },
  'accounts.rename': {
    words: ['Renamed', 'rename', 'an account'],
    fact: (_, r) => r.account + ' → ' + r.newAlias,
  },
  'accounts.configure': {
    words: ['Set', 'set', 'the space limit of an account'],
    fact: (v) => limit(v.quota),
  },
  'accounts.remove': {
    words: ['Removed', 'remove', 'an account'],
    fact: (_, r) =>
      r.retained === 'files' ? 'Its files stay on the disk' : 'Its messages and files stay here',
  },
  'sync.pause': { words: ['Paused', 'pause', 'synchronization'] },
  'sync.resume': { words: ['Resumed', 'resume', 'synchronization'] },
  'sync.history': {
    words: ['Asked', 'ask', 'for older messages'],
    fact: (v) => (v.days ? some(v.days, 'day') : 'Everything'),
  },
  'profiles.save': {
    words: ['Saved', 'save', 'an access profile'],
    fact: (v) => v.name + ': ' + v.permissions.join(', '),
  },
  'profiles.drop': { words: ['Deleted', 'delete', 'an access profile'], fact: (v) => v.name },
  'storage.reserve': { words: ['Set', 'set', 'the space to leave free'], fact: (v) => bytes(v.bytes) },
  'web.start': { words: ['Turned on', 'turn on', 'the web page'], fact: (_, r) => 'Port ' + r.port },
  'web.stop': { words: ['Turned off', 'turn off', 'the web page'] },
  'web.port': { words: ['Changed', 'change', 'the port of the web page'], fact: (_, r) => 'Port ' + r.port },
};
const readings = Object.keys(uses).filter((op) => uses[op].reading);
// For whoever reads the log, these are all the same.
const same: Record<string, string> = {
  'chats.browse': 'chats.list',
  'chats.usage': 'chats.list',
  'chats.map': 'chats.list',
};
// The first step of something else, which has a line of its own. If this one fails, the rest never comes.
const steps: Record<string, string> = {
  'attachments.upload': 'messages.send',
  'pair.begin': 'accounts.connect',
};
const nameOf = (op: string, { emoji }: Args) =>
  op === 'messages.react' && emoji === 'none' ? 'messages.unreact' : (same[op] ?? op);
// Without a confirmation, these only tell what would happen.
const previewed = ['messages.delete', 'attachments.release', 'accounts.rename', 'chats.consolidate'];

// After `unsure`, it may have been done, at least in part. A `started` line without an end and not among the open
// ones was interrupted.
type Outcome = 'started' | 'done' | 'refused' | 'unsure';
type Mark = {
  via: Door['via'];
  profile: string;
  client: string;
  op: string;
  account: string;
  chat: string;
  // The request of a message, which the provider may still confirm or refuse later.
  request: string;
};
type Line = Mark & { id: number; since: number; at: number; times: number; outcome: Outcome; detail: string };
type Question = {
  who?: 'person' | 'ai';
  only?: 'actions' | 'readings';
  account?: string;
  limit: number;
  before?: string;
};
const hour = 3600000;
// Whether an answer has something to read, and not only that there is nothing new.
export const tells = (result: any): boolean => (result.path ?? result.rows ?? result).length > 0;

// Who used ChatMirror and for what. It knows where somebody came in, not who it was.
export class Activity {
  // What this log alone changed in the database, which is no news for an open page.
  changes = 0;
  private s: Store;
  // The lines of what is happening now.
  private open = new Set<number>();
  constructor(s: Store) {
    this.s = s;
  }
  // Do something and keep a line about it. An action has its line before it begins, so that an interruption shows.
  async record<T>(
    door: Door,
    profile: string,
    asked: string,
    input: unknown,
    act: () => T | Promise<T>,
  ): Promise<T> {
    const args: Args = Object(input),
      step = Object.hasOwn(steps, asked),
      op = step ? steps[asked] : nameOf(asked, args),
      person = people.includes(door.via);
    // The page and the menu show the list of conversations by themselves.
    if (!Object.hasOwn(uses, op) || (op === 'chats.list' && person)) return act();
    const begun = this.aside(() => this.begin(door, profile, op, args, step));
    if (!begun) return act();
    const { mark, id } = begun;
    try {
      const result = await act();
      this.aside(() => this.done(mark, id, args, result, person));
      return result;
    } catch (error) {
      // Whoever lost an answer in the middle of a file goes on from there, and the page sends a lost file again.
      const again = (step && error instanceof Temporary) || (door.via === 'page' && error instanceof Lost);
      this.aside(() => (again ? id && this.drop(id) : this.failed(mark, id, error)));
      throw error;
    } finally {
      if (id) this.open.delete(id);
    }
  }
  // A problem here never holds back what was asked for.
  private aside<T>(fn: () => T): T | undefined {
    const total = () => this.s.one<{ n: number }>('SELECT total_changes() AS n')!.n;
    try {
      const before = total();
      try {
        return fn();
      } finally {
        this.changes += total() - before;
      }
    } catch (error) {
      if (this.s.db.isOpen) console.error('The activity log missed something. ' + safeError(error));
    }
  }
  private begin({ via, client }: Door, profile: string, op: string, args: Args, step: boolean) {
    const mark: Mark = {
      via,
      profile: profile === 'owner' || profiles().includes(profile) ? profile : 'unknown',
      client: client ? label(client) : '',
      op,
      ...this.place(op, args),
      request: typeof args.key === 'string' ? requestId(profile, args.key) : '',
    };
    // A message that is already known does not leave again.
    const repeated = this.receipt(mark);
    // An earlier one with the same key never left, so what the provider answers now is not about it.
    if (mark.request && !repeated)
      this.s.run(
        "UPDATE activity SET request='' WHERE outcome IN ('started','unsure') AND account=? AND request=?",
        mark.account,
        mark.request,
      );
    const idle = step || uses[op].reading || (previewed.includes(op) && !args.confirmation) || repeated;
    const id = idle ? undefined : this.add(mark, 'started', '');
    if (id) this.open.add(id);
    return { mark, id };
  }
  // Every message has one before it leaves.
  private receipt({ account, request }: Mark) {
    return request && this.s.one('SELECT 1 FROM requests WHERE account=? AND key=?', account, request);
  }
  // Only an account and a chat that ChatMirror knows. Anything else is what somebody typed.
  private place(op: string, { account, chat }: Args) {
    const a =
      typeof account === 'string'
        ? this.s.one<Account>('SELECT * FROM accounts WHERE id=? COLLATE BINARY', account)
        : undefined;
    if (!a) return { account: '', chat: '' };
    const [one, other] = op === 'chats.list' ? [] : [chat ?? []].flat();
    const id = typeof one === 'string' && other === undefined ? canonical(this.s, a, one) : '';
    const known = id && this.s.one('SELECT 1 FROM chats WHERE account=? AND chat=?', a.id, id);
    return { account: a.id, chat: known ? id : '' };
  }
  private add({ via, profile, client, op, account, chat, request }: Mark, outcome: Outcome, detail: string) {
    const now = Date.now();
    const { lastInsertRowid } = this.s.run(
      `INSERT INTO activity(since,at,times,via,profile,client,op,account,chat,request,outcome,detail)
 VALUES(?,?,1,?,?,?,?,?,?,?,?,?)`,
      ...[now, now, via, profile, client, op, account, chat, request, outcome, detail],
    );
    return Number(lastInsertRowid);
  }
  // The same thing within one hour is one line.
  private join(mark: Mark, outcome: Outcome, detail: string, times: number) {
    const now = Date.now(),
      { via, profile, client, op, account, chat } = mark;
    // The index only has the last time, which is never before the first one.
    const { changes } = this.s.run(
      `UPDATE activity SET at=max(at,?),times=times+? WHERE id=(SELECT id FROM activity WHERE at>? AND since>?
 AND via=? AND profile=? AND client=? AND op=? AND account=? AND chat=? AND outcome=? AND detail=?
 ORDER BY at DESC,id DESC LIMIT 1)`,
      ...[now, times, now - hour, now - hour, via, profile, client, op, account, chat, outcome, detail],
    );
    if (!changes) this.add({ ...mark, request: '' }, outcome, detail);
  }
  private done(mark: Mark, id: number | undefined, args: Args, result: any, person: boolean) {
    const { op } = mark,
      use = uses[op];
    if (use.reading) {
      if (op === 'messages.list' && !tells(result)) return;
      // A person turns pages and comes back, and the next part of something is not another reading.
      return this.join(mark, 'done', '', person || args.offset ? 0 : 1);
    }
    if (!id) return;
    // It only told what would happen.
    if (result?.confirmation) return this.drop(id);
    // The account may have begun with this, and the provider tells the chat of a new person. After a rename, the
    // line already has the new name.
    const { account, chat } = this.place(op, args);
    this.end(id, 'done', use.fact?.(args, result) ?? '', chat || (mark.request && result.chat), account);
  }
  private failed(mark: Mark, id: number | undefined, error: unknown) {
    // The menu gives up without an error.
    const reason = error instanceof Error ? safeError(error) : 'Canceled.';
    if (id && error instanceof Uncertain) return this.end(id, 'unsure', 'The provider did not confirm it');
    // Nothing was done after a refusal, or if a message has no receipt. Nobody knows that of another failure.
    const unexpected = error instanceof Error && !(error instanceof PublicError),
      left = !mark.request || this.receipt(mark);
    if (id && ((unexpected && left) || error instanceof Partly)) return this.end(id, 'unsure', reason);
    if (id) this.drop(id);
    this.join(mark, 'refused', clean(reason).slice(0, 200), 1);
  }
  private end(id: number, outcome: Outcome, detail: string, chat = '', account = '') {
    this.s.run(
      `UPDATE activity SET outcome=?,detail=?,chat=coalesce(nullif(?,''),chat),
 account=coalesce(nullif(?,''),account) WHERE id=?`,
      ...[outcome, clean(detail).slice(0, 200), chat, account, id],
    );
  }
  // The provider may answer about a message after its line was written. The receipt leaves with the account, but the
  // line stays, so it has to know before.
  settle() {
    this.aside(() => {
      const answered = this.s.all<{ id: number; status: string; result: string | null }>(
        `SELECT id,status,result FROM activity JOIN requests r ON r.account=activity.account AND key=request
 WHERE outcome IN ('started','unsure') AND (status IN ('accepted','refused') OR chat='')`,
      );
      for (const { id, status, result } of answered) {
        if (this.open.has(id)) continue;
        const { chat, error = '' } = JSON.parse(result || '{}');
        if (status === 'accepted') this.end(id, 'done', '', chat);
        else if (status === 'refused') this.end(id, 'refused', error, chat);
        else if (chat) this.s.run('UPDATE activity SET chat=? WHERE id=?', chat, id);
      }
    });
  }
  private drop(id: number) {
    this.s.run('DELETE FROM activity WHERE id=?', id);
  }
  // After a year, a line leaves by itself.
  expire() {
    this.aside(() => this.s.run('DELETE FROM activity WHERE at<?', Date.now() - 365 * dayMs));
  }
  private ending({ id, outcome, detail }: Line) {
    if (outcome !== 'started') return { outcome, detail };
    return this.open.has(id)
      ? { outcome: 'running', detail: 'In progress' }
      : { outcome: 'interrupted', detail: 'There is no record of how it ended' };
  }
  // The latest first. Names come from the archive now, so that the log itself has none.
  list({ who, only, account, limit, before }: Question) {
    this.settle();
    const where = ['true'],
      params: (string | number)[] = [];
    if (who) {
      where.push('via ' + (who === 'ai' ? 'NOT ' : '') + 'IN (SELECT value FROM json_each(?))');
      params.push(JSON.stringify(people));
    }
    if (only) {
      where.push('op ' + (only === 'actions' ? 'NOT ' : '') + 'IN (SELECT value FROM json_each(?))');
      params.push(JSON.stringify(readings));
    }
    if (account) {
      where.push('account=?');
      params.push(account);
    }
    if (before) {
      const [, at, id] = /^(\d{1,15})-(\d{1,15})$/.exec(before) ?? [];
      check(id, 'Use the next value of the page before.');
      where.push('(at,id)<(?,?)');
      params.push(Number(at), Number(id));
    }
    const found = this.s.all<Line>(
      `SELECT * FROM activity WHERE ${where.join(' AND ')} ORDER BY at DESC,id DESC LIMIT ?`,
      ...params,
      limit + 1,
    );
    const lines = found.slice(0, limit),
      last = lines.at(-1);
    const accounts = new Map(this.s.accounts().map((a) => [a.id, a])),
      chats = new Map<string, Map<string, Entry>>();
    const entry = (account: string, chat: string) => {
      const a = accounts.get(account);
      if (!a) return { id: chat };
      let known = chats.get(account);
      if (!known)
        chats.set(account, (known = new Map(entries(this.s, account).map(({ entry }) => [entry.id, entry]))));
      return known.get(canonical(this.s, a, chat)) ?? { id: chat };
    };
    const rows = lines.map((line) => {
      const { id, at, since, times, via, profile, client, op, account, chat } = line,
        { outcome, detail } = this.ending(line);
      const [did, to, what] = uses[op]?.words ?? ['Used', 'use', op];
      const begin = { done: did, refused: 'Did not ' + to, unsure: 'Tried to ' + to }[outcome];
      const by = [
        via === 'mcp' ? ('MCP ' + client).trim() : profile === 'owner' && via,
        profile !== 'owner' && 'SSH ' + profile,
      ];
      return {
        ...{ id, at, since, times },
        who: people.includes(via) ? 'person' : 'ai',
        by: by.filter(Boolean).join(' · '),
        op,
        what: (begin ?? 'Started to ' + to) + ' ' + what,
        outcome,
        ...(detail && { detail }),
        ...(account && { account }),
        ...(chat && { chat: entry(account, chat) }),
      };
    });
    return { rows, next: found.length > limit ? last!.at + '-' + last!.id : null };
  }
}
