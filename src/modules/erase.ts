import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { hash, home, real } from '../core/disk.ts';
import { providerNames, type Account, type Provider } from '../core/model.ts';
import { temporary } from './transfer.ts';

// What ChatMirror writes, folder by folder. Only these names are erased, so the files of a person stay wherever they
// were put. A name without a list of its own goes whole.
type Content = [name: RegExp | string, inside?: Content][];
const archive: Content = [
  [/^\.chatmirror\.json$/],
  [/-[a-f\d]{10}$/, [[/^(contact\.json|\d{4}-\d\d-\d\d\.md)$/], [/^attachments$/, [[/^[a-f\d]{24}-/]]]]],
];
const login = /^(auth\.sqlite|telegram\.session)(-\w+)?$|^(notes|app|login)\.json$/;
const hidden: Content = [
  [/^(settings\.json|database\.sqlite(-\w+)?|control\.sock)$/],
  ['sessions', [[/./, [[login]]]]],
  ['profiles', [[/\.json$/]]],
  ['uploads', [[temporary]]],
];
// Writes that were interrupted, and what file managers leave wherever a person looks.
const debris = /^(\.(cm|part)-.+|\.DS_Store|\._.+|Thumbs\.db|desktop\.ini|\.directory)$/i;
// These go last. Without them, another run would not find what an interruption left.
const late = ['.chatmirror.json', 'database.sqlite', 'control.sock', 'settings.json'];

const list = (dir: string) => {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
};
const isFolder = (file: string) => {
  try {
    return fs.lstatSync(file).isDirectory();
  } catch {
    return false;
  }
};
// Only when it is certain. What cannot be looked at is still there.
const gone = (file: string) => {
  try {
    return !fs.lstatSync(file, { throwIfNoEntry: false });
  } catch {
    return false;
  }
};
// Nothing there, such as when its disk is not connected.
const vacant = (dir: string) => {
  try {
    return !fs.readdirSync(dir).length;
  } catch {
    return gone(dir);
  }
};
const within = (file: string, dir: string) => file.startsWith(dir + path.sep);
const read = (file: string) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
};

// What could not go, and what ChatMirror does not recognize. Everything that is already named counts with the folders
// around it, which need no line of their own.
type Outcome = { left: string[]; others: string[]; named: Set<string> };
const cover = (named: Set<string>, file: string) => {
  for (let dir = file; !named.has(dir); dir = path.dirname(dir)) named.add(dir);
};
// Erase what ChatMirror wrote, never through a link. True if it is gone. What goes whole ends where another disk begins.
function wipe(target: string, out: Outcome, content?: Content, disk?: number): boolean {
  const before = out.left.length;
  // Someone else, such as a synchronizer, may write there meanwhile.
  for (let i = 0; i < 9; i++)
    try {
      const st = fs.lstatSync(target, { throwIfNoEntry: false });
      if (!st) return true;
      if (!st.isDirectory()) {
        fs.unlinkSync(target);
        return true;
      }
      if (!content && disk !== undefined && st.dev !== disk) break;
      if ((st.mode & 0o700) !== 0o700 && st.uid === process.getuid!()) fs.chmodSync(target, 0o700);
      let stays = false;
      for (const name of fs.readdirSync(target).sort((a, b) => late.indexOf(a) - late.indexOf(b))) {
        const file = path.join(target, name);
        const rule: Content[number] | undefined =
          !content || debris.test(name)
            ? [name]
            : content.find(([known]) => (typeof known === 'string' ? known === name : known.test(name)));
        if (!rule || (rule[1] && !isFolder(file))) {
          stays = true;
          if (!out.named.has(file)) out.others.push(file);
          cover(out.named, file);
        } else if (name === late[0] && out.left.length > before) stays = true;
        else if (!wipe(file, out, rule[1], st.dev)) stays = true;
      }
      if (stays) return false;
      fs.rmdirSync(target);
      return true;
    } catch (error) {
      // The place of a disk, now empty.
      if ((error as NodeJS.ErrnoException).code === 'EBUSY' && vacant(target)) return false;
    }
  out.left.push(target);
  cover(out.named, target);
  return false;
}

type Row = Account & { messages: number };
// Look without changing anything, even with ChatMirror open. Undefined when the database cannot be read.
function rows(file: string): Row[] | undefined {
  // The second way needs no other file, which a full disk does not allow. It may miss the last changes.
  for (const place of [file, new URL(pathToFileURL(file).href + '?immutable=1')])
    try {
      const db = new DatabaseSync(place, { readOnly: true });
      try {
        return db
          .prepare(
            'SELECT a.*,(SELECT count(*) FROM messages m WHERE m.account=a.id) messages FROM accounts a',
          )
          .all() as unknown as Row[];
      } finally {
        db.close();
      }
    } catch {
      // The next way, or none.
    }
}
// The account that signed a folder of messages. Empty if the mark cannot be read, and undefined without a mark.
function signature(root: string): string | undefined {
  const file = path.join(root, '.chatmirror.json');
  return gone(file) ? undefined : String(read(file)?.account ?? '');
}
// A login tells its provider by its files, also when the database is lost.
function owner(files: string[]): Provider | undefined {
  if (files.includes('login.json')) return 'email';
  if (files.includes('app.json') || files.includes('telegram.session')) return 'telegram';
  if (files.includes('auth.sqlite')) return 'whatsapp';
}

export type Found = { id: string; provider: Provider; messages?: number; login: boolean };
export function survey() {
  const state = home(),
    usual = path.join(os.homedir(), 'ChatMirror'),
    folder = path.join(os.homedir(), '.chatmirror'),
    database = path.join(state, 'database.sqlite'),
    settings = read(path.join(state, 'settings.json')),
    parent = real(typeof settings?.mirror === 'string' ? settings.mirror : usual),
    // Any other place was chosen by a person.
    main = state === real(folder),
    common = parent === real(usual);
  const known = fs.existsSync(database) ? rows(database) : undefined;
  const accounts: Found[] = (known ?? []).map(({ id, provider, messages }) => ({
    ...{ id, provider, messages },
    login: false,
  }));
  const add = (id: string, provider: Provider, login: boolean) => {
    const found = accounts.find((a) => a.id === id && a.provider === provider);
    if (found) found.login ||= login;
    else accounts.push({ id, provider, login });
  };
  for (const id of list(path.join(state, 'sessions'))) {
    const dir = path.join(state, 'sessions', id),
      provider = accounts.find((a) => a.id === id)?.provider ?? owner(list(dir));
    if (provider && !vacant(dir)) add(id, provider, true);
  }

  const roots: string[] = [],
    lost: string[] = [],
    strangers: string[] = [];
  // Before the first connection, an account has no folder.
  for (const a of (known ?? []).filter((a) => a.identity)) {
    const root = real(a.root),
      signed = signature(root);
    if (vacant(root)) {
      lost.push(root);
      if (within(root, parent)) roots.push(root);
    }
    // Behind a link, only its own signature is enough.
    else if (signed === hash(a.provider + '-' + a.identity) || (!signed && root === a.root)) roots.push(root);
    else strangers.push(root);
  }
  // Folders that the database does not have. In the usual place, or with a login here, they are of this person. A place
  // that somebody chose may serve another computer, and another private folder may belong to a second installation.
  if (!main && fs.existsSync(path.join(folder, 'database.sqlite'))) strangers.push(real(folder));
  for (const [provider, name] of Object.entries(providerNames) as [Provider, string][])
    for (const id of list(path.join(parent, name))) {
      const root = path.join(parent, name, id);
      if ([...roots, ...lost, ...strangers].includes(root) || !isFolder(root)) continue;
      if (real(root) !== root || signature(root) === undefined) continue;
      const here = accounts.some((a) => a.id === id && a.provider === provider && a.messages === undefined);
      if (here || (main && common)) {
        roots.push(root);
        add(id, provider, false);
      } else strangers.push(root);
    }
  return {
    ...{ state, usual, folder, parent, accounts, roots, lost, strangers },
    port: settings?.web?.port as number | undefined,
    shared: list(path.join(state, 'profiles')).length > 0,
    // Without a database there may still be logins.
    readable: !!known || (!fs.existsSync(database) && !accounts.some((a) => a.login)),
    // The wrong folder in CHATMIRROR_HOME may belong to any other program.
    used: main || !!known || typeof settings?.reserveBytes === 'number',
    // The folder that ChatMirror made for all accounts. One that a person chose may have much more.
    together: common && (main || roots.some((root) => within(root, parent))),
    // The database of a person who moved it and left a link.
    elsewhere:
      fs.existsSync(database) && fs.lstatSync(database).isSymbolicLink() ? [fs.realpathSync(database)] : [],
  };
}
export type Survey = ReturnType<typeof survey>;

// In one go, in an order that another run can continue: messages, private folder, program.
export function erase(all: Survey, program?: string) {
  const { state, parent, roots } = all;
  const out: Outcome = { left: [], others: [], named: new Set() };
  for (const root of [...all.strangers, ...all.lost]) cover(out.named, root);
  for (const root of roots) wipe(root, out, archive);
  // The folders around them go only if nothing else is there.
  const houses = Object.values(providerNames).map((name): Content[number] => [
    name,
    roots
      .filter((root) => path.dirname(root) === path.join(parent, name))
      .map((root) => [path.basename(root), archive]),
  ]);
  if (all.together) wipe(parent, out, houses);
  else
    for (const [name, inside] of houses)
      if (inside!.length && vacant(path.join(parent, name as string)))
        wipe(path.join(parent, name as string), out);
  if (all.used) wipe(state, out, hidden);
  // A link to a folder that is gone.
  for (const link of [all.usual, process.env.CHATMIRROR_HOME || all.folder])
    if (!gone(link) && !isFolder(link) && !fs.existsSync(link)) wipe(link, out);
  if (program) wipe(program, out);
  // It may have been inside.
  if (all.together && vacant(parent)) wipe(parent, out);
  const stays = (file: string) => !gone(file);
  return { left: out.left.filter(stays), others: out.others.filter(stays) };
}
