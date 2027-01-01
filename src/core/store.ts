import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { check, fold, providerNames, PublicError, type Account, type Provider, validId } from './model.ts';
import { home, initStorage, real } from './disk.ts';
import { recover } from './maintenance.ts';

type Totals =
  'size' | 'messages' | 'pending' | 'waitingForSpace' | 'waitingForPhone' | 'failed' | 'gone' | 'skipped';
export class Store {
  settings = initStorage();
  db = new DatabaseSync(path.join(home(), 'database.sqlite'));
  constructor() {
    this.db.function('fold', { deterministic: true }, (text) => (typeof text === 'string' ? fold(text) : ''));
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
 CREATE TABLE IF NOT EXISTS accounts(
  id TEXT PRIMARY KEY COLLATE NOCASE, provider TEXT NOT NULL, identity TEXT NOT NULL DEFAULT '',
  root TEXT UNIQUE NOT NULL, active INTEGER NOT NULL DEFAULT 0,
  days INTEGER NOT NULL,since INTEGER NOT NULL,quota INTEGER NOT NULL,
  paused INTEGER NOT NULL DEFAULT 0,last INTEGER NOT NULL DEFAULT 0,gap TEXT NOT NULL DEFAULT ''
 );
 CREATE UNIQUE INDEX IF NOT EXISTS identity ON accounts(provider,identity) WHERE identity<>'';
 CREATE TABLE IF NOT EXISTS chats(account TEXT REFERENCES accounts(id) ON DELETE CASCADE,chat TEXT, name TEXT, phone TEXT,kind TEXT,folder TEXT, PRIMARY KEY(account,chat));
 CREATE TABLE IF NOT EXISTS messages(
 account TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,chat TEXT NOT NULL,id TEXT NOT NULL,
 at INTEGER NOT NULL,day TEXT NOT NULL,data TEXT NOT NULL,pointer TEXT,download TEXT DEFAULT '', bytes INTEGER NOT NULL DEFAULT 0,revision INTEGER NOT NULL DEFAULT 1,
 PRIMARY KEY(account,chat,id));
 CREATE INDEX IF NOT EXISTS daily ON messages(account,chat,day,at);
 CREATE INDEX IF NOT EXISTS saved_media ON messages(account,bytes) WHERE bytes>0;
 CREATE INDEX IF NOT EXISTS pending ON messages(download,account);
 CREATE INDEX IF NOT EXISTS bychat ON messages(account,chat,at);
 CREATE INDEX IF NOT EXISTS bytime ON messages(account,at);
 CREATE TABLE IF NOT EXISTS pages(account TEXT REFERENCES accounts(id) ON DELETE CASCADE,chat TEXT,day TEXT,dirty INTEGER DEFAULT 1,size INTEGER DEFAULT 0, PRIMARY KEY(account,chat,day));
 CREATE TABLE IF NOT EXISTS cuts(account TEXT REFERENCES accounts(id) ON DELETE CASCADE,chat TEXT,part TEXT,until INTEGER,PRIMARY KEY(account,chat,part));
 CREATE TABLE IF NOT EXISTS requests(account TEXT REFERENCES accounts(id) ON DELETE CASCADE,key TEXT, signature TEXT,status TEXT,result TEXT, PRIMARY KEY(account,key));
 CREATE TABLE IF NOT EXISTS garbage(account TEXT REFERENCES accounts(id) ON DELETE CASCADE,path TEXT,PRIMARY KEY(account,path));
 CREATE TABLE IF NOT EXISTS consolidation_preview(account TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,digest TEXT,token TEXT,expires INTEGER);
 CREATE TABLE IF NOT EXISTS unified(account TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE);
 CREATE TABLE IF NOT EXISTS chat_addresses(account TEXT REFERENCES accounts(id) ON DELETE CASCADE,phone TEXT NOT NULL,lid TEXT NOT NULL,PRIMARY KEY(account,phone),UNIQUE(account,lid));
 CREATE TABLE IF NOT EXISTS maintenance(id INTEGER PRIMARY KEY CHECK(id=1),plan TEXT NOT NULL,done INTEGER NOT NULL);`);
    // Earlier versions ignore these tables, so going back stays possible. A rename there updates them too.
    const owner = 'account TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE ON UPDATE CASCADE';
    this.db
      .exec(`CREATE TABLE IF NOT EXISTS arrivals(seq INTEGER PRIMARY KEY AUTOINCREMENT,${owner},identity TEXT NOT NULL,data TEXT NOT NULL,failed INTEGER NOT NULL DEFAULT 0);
 CREATE INDEX IF NOT EXISTS arrived ON arrivals(account,seq);
 CREATE TABLE IF NOT EXISTS history(${owner},chat TEXT NOT NULL,since INTEGER NOT NULL,until INTEGER NOT NULL,PRIMARY KEY(account,chat));
 CREATE TABLE IF NOT EXISTS attempts(${owner},chat TEXT NOT NULL,id TEXT NOT NULL,tries INTEGER NOT NULL,after INTEGER NOT NULL,PRIMARY KEY(account,chat,id));
 CREATE TABLE IF NOT EXISTS keeping(${owner},scope TEXT NOT NULL,keep TEXT NOT NULL,PRIMARY KEY(account,scope));`);
    // This one outlives the accounts, because it also tells who removed them.
    this.db
      .exec(`CREATE TABLE IF NOT EXISTS activity(id INTEGER PRIMARY KEY,since INTEGER NOT NULL,at INTEGER NOT NULL,
  times INTEGER NOT NULL,via TEXT NOT NULL,profile TEXT NOT NULL,client TEXT NOT NULL,op TEXT NOT NULL,
  account TEXT NOT NULL,chat TEXT NOT NULL,request TEXT NOT NULL,outcome TEXT NOT NULL,detail TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS latest ON activity(at);
 CREATE INDEX IF NOT EXISTS unsettled ON activity(outcome) WHERE outcome IN ('started','unsure');`);
    // Earlier versions always write 1 here, so what they add is looked at again.
    if (this.one<{ user_version: number }>('PRAGMA user_version')!.user_version < 2)
      this.tx(() => this.review());
    recover(this);
  }
  // Earlier versions missed who wrote the group messages in the past of some phones. The pages of WhatsApp also
  // get the names of people.
  private review() {
    for (const { id } of this.accounts()) this.askAuthors(id);
    this.db.exec(
      "UPDATE pages SET dirty=1 WHERE account IN (SELECT id FROM accounts WHERE provider='whatsapp')",
    );
    // What an earlier version left in the queue has no author either, so the next start looks again.
    if (!this.one('SELECT 1 FROM arrivals WHERE failed=0 LIMIT 1')) this.db.exec('PRAGMA user_version=2');
  }
  // Read the past of these groups again, from the message after the last one without an author.
  askAuthors(account: string) {
    this.run(
      `INSERT INTO history(account,chat,since,until) SELECT account,chat,
 coalesce((SELECT min(at) FROM messages n WHERE n.account=g.account AND n.chat=g.chat AND n.at>g.last),g.last),0
 FROM (SELECT account,chat,max(at) last FROM messages WHERE account=? AND chat GLOB '*@g.us'
  AND json_extract(data,'$.senderId') IS NULL AND NOT json_extract(data,'$.mine') GROUP BY chat) g WHERE true
 ON CONFLICT(account,chat) DO UPDATE SET since=excluded.since`,
      account,
    );
  }
  one<T>(sql: string, ...args: SQLInputValue[]) {
    return this.db.prepare(sql).get(...args) as T | undefined;
  }
  all<T>(sql: string, ...args: SQLInputValue[]) {
    return this.db.prepare(sql).all(...args) as T[];
  }
  run(sql: string, ...args: SQLInputValue[]) {
    return this.db.prepare(sql).run(...args);
  }
  // Inside another transaction, a failure only undoes its own part.
  tx<T>(fn: () => T) {
    const inner = this.db.isTransaction;
    this.db.exec(inner ? 'SAVEPOINT part' : 'BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec(inner ? 'RELEASE part' : 'COMMIT');
      return out;
    } catch (e) {
      // A full disk may have already ended the transaction. Its error matters more.
      if (this.db.isTransaction) this.db.exec(inner ? 'ROLLBACK TO part; RELEASE part' : 'ROLLBACK');
      throw e;
    }
  }
  accounts() {
    return this.all<Account>('SELECT * FROM accounts ORDER BY id');
  }
  account(id: string) {
    const a = this.one<Account>('SELECT * FROM accounts WHERE id=?', id);
    check(a && a.id === id, 'Account not found.');
    return a;
  }
  validateAlias(id: string) {
    check(validId(id), 'Use 1–48 letters, digits, underscores or hyphens. Start with a letter or digit.');
    const other = this.one<Account>('SELECT provider,id FROM accounts WHERE id=?', id);
    if (other)
      throw new PublicError(
        'Alias ' +
          other.id +
          ' already belongs to ' +
          providerNames[other.provider] +
          '. Choose a different alias for a new account. Use Connect only for the existing one.',
      );
  }
  suggested(id: string, provider: Provider) {
    return real(path.join(this.settings.mirror, providerNames[provider], id));
  }
  // Every place that receives messages: the usual one, unless each account has its own.
  mirrors() {
    const usual = real(this.settings.mirror),
      roots = this.accounts().map((a) => a.root),
      own = roots.filter((root) => !root.startsWith(usual + path.sep));
    return own.length && own.length === roots.length ? own : [usual, ...own];
  }
  add(id: string, provider: Provider, root: string | undefined, days: number, quota: number) {
    this.validateAlias(id);
    const dir = root ? real(root) : this.suggested(id, provider);
    this.validateRoot(dir);
    check(
      !fs.existsSync(dir) || fs.readdirSync(dir).length === 0,
      'Directory is not empty. Use reconnect for existing archives.',
    );
    this.tx(() => {
      this.run(
        'INSERT INTO accounts(id,provider,root,days,since,quota) VALUES(?,?,?,?,?,?)',
        id,
        provider,
        dir,
        days,
        days === 0 ? 0 : Date.now() - days * 86400000,
        quota,
      );
      if (provider === 'whatsapp') this.run('INSERT INTO unified VALUES(?)', id);
    });
    return this.account(id);
  }
  validateRoot(dir: string) {
    for (const d of [
      home(),
      path.resolve(import.meta.dirname, '../..'),
      ...this.accounts().map((a) => a.root),
    ]) {
      check(
        dir !== d && !dir.startsWith(d + '/') && !d.startsWith(dir + '/'),
        'Choose a separate mirror directory outside the clone, private storage and other accounts.',
      );
    }
  }
  mirrorSize(id: string) {
    return this.one<{ size: number }>(
      `SELECT
      coalesce((SELECT sum(size) FROM pages WHERE account=?),0) +
      coalesce((SELECT sum(bytes) FROM messages WHERE account=? AND bytes>0),0) size`,
      id,
      id,
    )!.size;
  }
  // Of the pending files, some wait for space and some for the phone.
  usage(id: string) {
    const waits = "count(*) FILTER(WHERE download='pending' AND json_extract(data,'$.media.error')=?)";
    return this.one<Record<Totals, number>>(
      `SELECT
 COALESCE((SELECT sum(size) FROM pages WHERE account=?),0)+coalesce(sum(bytes),0) size,
 count(*) messages, count(*) FILTER(WHERE download='pending') pending, ${waits} waitingForSpace, ${waits} waitingForPhone,
 count(*) FILTER(WHERE download='failed') failed, count(*) FILTER(WHERE download='gone') gone,
 count(*) FILTER(WHERE download='skipped') skipped
 FROM messages WHERE account=?`,
      id,
      'waiting for space',
      'waiting for the phone',
      id,
    )!;
  }
  close() {
    this.db.close();
  }
}
