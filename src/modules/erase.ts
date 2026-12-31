import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { hash, home, real } from '../core/disk.ts';
import { providerNames, type Account, type Provider } from '../core/model.ts';
import { temporary } from './transfer.ts';

// What ChatMirror writes, folder by folder. Only these names are erased, so the files of a person stay wherever they
// were put. A name without a list of its own goes whole, and one with null waits for another round. Some names count
// only beside another one.
type Content = [name: RegExp | string, inside?: Content | null, beside?: string][];
const chat = /-[a-f\d]{10}$/;
const archive: Content = [
  [/^\.chatmirror\.json$/],
  [/^\.cm-stage-[a-f\d-]{36}$/],
  [
    chat,
    [
      [/^contact\.json$/],
      // A diary may use the same names.
      [/^\d{4}-\d\d-\d\d\.md$/, undefined, 'contact.json'],
      [/^attachments$/, [[/^[a-f\d]{24}-/]]],
    ],
  ],
];
const login = /^(auth\.sqlite|telegram\.session)(-\w+)?$|^(notes|app|login)\.json$/;
const hidden: Content = [
  [/^(settings\.json|database\.sqlite(-\w+)?|control\.sock)$/],
  ['sessions', [[/./, [[login]]]]],
  ['profiles', [[/\.json$/]]],
  ['uploads', [[temporary]]],
];
// Files of writes that were interrupted, and those that file managers leave wherever a person looks.
const debris = /^(\.(cm|part)-[a-f\d-]{36}|\.DS_Store|Thumbs\.db|desktop\.ini|\.directory)$/;
// These go last. Without the marks and what follows them, another run would not find what an interruption left.
const views = ['desktop.ini', '.directory'],
  marks = ['contact.json', '.chatmirror.json'],
  late = [...views, ...marks, 'database.sqlite', 'control.sock', 'settings.json'];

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
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOTDIR';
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
// Where a link leads, even if nothing is there now.
export const pointed = (file: string) => {
  try {
    return real(path.resolve(path.dirname(file), fs.readlinkSync(file)));
  } catch {
    return undefined;
  }
};
const read = (file: string) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
};

// What could not go, what ChatMirror does not recognize and where links led. Everything that is already named counts
// with the folders around it, which need no line of their own.
type Outcome = { left: string[]; others: string[]; links: string[]; named: Set<string> };
const cover = (named: Set<string>, file: string) => {
  for (let dir = file; !named.has(dir); dir = path.dirname(dir)) named.add(dir);
};
// Erase what ChatMirror wrote, never through a link. True if it is gone. What goes whole ends where another disk begins.
function wipe(target: string, out: Outcome, content?: Content, disk?: number): boolean {
  const before = out.left.length,
    seen = new Set<string>();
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
      const names = fs.readdirSync(target).sort((a, b) => late.indexOf(a) - late.indexOf(b));
      names.forEach((name) => seen.add(name));
      const known = (name: string) =>
        content?.find(
          ([rule, , beside]) =>
            (typeof rule === 'string' ? rule === name : rule.test(name)) && (!beside || seen.has(beside)),
        );
      let stays = false;
      for (const name of names) {
        const file = path.join(target, name),
          folder = isFolder(file),
          behind = content && pointed(file);
        // A Mac may write what it knows about a file or a folder into another one beside it, with "._" before the name.
        const twin = name.startsWith('._') && seen.has(name.slice(2)) && known(name.slice(2)),
          extra = !folder && (debris.test(name) || twin);
        const rule: Content[number] | undefined = !content || extra ? [name] : known(name);
        if (!rule || (rule[1] && !folder)) {
          stays = true;
          if (!out.named.has(file)) out.others.push(file);
          cover(out.named, file);
        } else if (
          rule[1] === null ||
          // The looks of a folder that stays, and the mark of one where something could not go.
          (content && views.includes(name) && stays) ||
          (content && marks.includes(name) && out.left.length > before)
        )
          stays = true;
        else if (!wipe(file, out, rule[1], st.dev)) stays = true;
        else if (behind) out.links.push(behind);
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
// A copy made without hidden files has no mark.
const archived = (root: string) =>
  signature(root) !== undefined ||
  list(root).some((name) => chat.test(name) && fs.existsSync(path.join(root, name, 'contact.json')));
// A login tells its provider by its files, also when the database is lost.
function owner(files: string[]): Provider | undefined {
  if (files.includes('login.json')) return 'email';
  if (files.includes('app.json') || files.includes('telegram.session')) return 'telegram';
  if (files.includes('auth.sqlite')) return 'whatsapp';
}

export type Found = {
  id: string;
  provider: Provider;
  // Unknown without the database, and for an account that kept only its files.
  messages?: number;
  login: boolean;
  // Messages that neither the database nor a login has.
  stray?: boolean;
};
export function survey() {
  const state = home(),
    chosen = process.env.CHATMIRROR_HOME,
    folder = path.join(os.homedir(), '.chatmirror'),
    usual = path.join(os.homedir(), 'ChatMirror'),
    // The folder that ChatMirror makes for all accounts. Any other place was chosen by a person and may have much more.
    own = real(usual),
    database = path.join(state, 'database.sqlite'),
    settings = read(path.join(state, 'settings.json')),
    parent = real(typeof settings?.mirror === 'string' ? settings.mirror : usual),
    main = state === real(folder),
    // This may be a second installation, and both may use the same places and names.
    second = !main && !vacant(folder);
  const known = fs.existsSync(database) ? rows(database) : undefined;
  const accounts: Found[] = (known ?? []).map((a) => ({
    ...{ id: a.id, provider: a.provider, login: false },
    messages: a.active === -1 ? undefined : a.messages,
  }));
  for (const id of list(path.join(state, 'sessions'))) {
    const dir = path.join(state, 'sessions', id),
      found = accounts.find((a) => a.id === id),
      provider = found?.provider ?? owner(list(dir));
    if (!provider || vacant(dir)) continue;
    if (found) found.login = true;
    else accounts.push({ id, provider, login: true });
  }
  // Logins that the database does not have.
  const lone = accounts.filter((a) => !known?.some(({ id }) => id === a.id));

  // Where nothing of ChatMirror is, a disk may not be connected. The private folder is never empty, except for the
  // socket of this command.
  const away =
    (!!chosen || fs.existsSync(state) || !gone(folder)) &&
    list(state).every((name) => name === 'control.sock');
  const roots: string[] = [],
    lost = [...(away ? [state] : []), ...(pointed(usual) && !fs.existsSync(usual) ? [usual] : [])],
    strangers = second ? [real(folder)] : [];
  // Before the first connection, an account has no folder.
  for (const a of (known ?? []).filter((a) => a.identity)) {
    const root = real(a.root),
      signed = signature(root);
    // Here, a link is one that nothing can be reached through.
    if (pointed(root) || !archived(root)) {
      lost.push(root);
      if (isFolder(root) && within(root, parent)) roots.push(root);
    }
    // Behind a link, only its own signature is enough.
    else if (signed === hash(a.provider + '-' + a.identity) || (!signed && root === a.root)) roots.push(root);
    else strangers.push(root);
  }
  // Folders that the database does not have. In the usual place, or with a login here, they are of this person. A place
  // that somebody chose may serve another computer.
  for (const place of new Set([parent, own]))
    for (const [provider, name] of Object.entries(providerNames) as [Provider, string][])
      for (const id of list(path.join(place, name))) {
        const at = path.join(place, name, id),
          root = real(at);
        if ([...roots, ...lost, ...strangers].includes(root) || !isFolder(root) || !archived(root)) continue;
        const login = lone.some((a) => a.id === id && a.provider === provider);
        if (root === at && login && !second) roots.push(root);
        else if (root === at && main && place === own) {
          roots.push(root);
          accounts.push({ id, provider, login: false, stray: true });
        } else strangers.push(root);
      }
  return {
    ...{ state, parent, own, accounts, roots, lost, strangers },
    port: settings?.web?.port as number | undefined,
    shared: list(path.join(state, 'profiles')).length > 0,
    // Only the database knows the folders that a person chose. Without it, any other sign of ChatMirror tells that
    // something is missing, and so does a login that it does not have.
    complete:
      !lone.length &&
      (!!known || (!accounts.length && !lost.length && [database, path.join(state, 'sessions')].every(gone))),
    // The wrong folder in CHATMIRROR_HOME may belong to any other program.
    used: isFolder(state) && (main || !!known || typeof settings?.reserveBytes === 'number'),
    together: isFolder(own) && (main || roots.some((root) => within(root, own))),
    links: [...(known ?? []).map((a) => a.root), usual, chosen || folder].filter(
      (link) => pointed(link) && fs.existsSync(link),
    ),
  };
}
export type Survey = ReturnType<typeof survey>;

// In one go, in an order that another run can continue: messages, private folder, program.
export function erase(all: Survey, program?: string) {
  const { state, parent, own, roots, lost } = all,
    names = Object.values(providerNames) as string[];
  const out: Outcome = { left: [], others: [], links: [], named: new Set() };
  for (const dir of [...all.strangers, ...lost]) cover(out.named, dir);
  // A link goes when nothing is behind it any more.
  const tidy = () => all.links.filter((link) => !fs.existsSync(link)).forEach((link) => wipe(link, out));
  // The folders around the messages go only if nothing else is there.
  for (const root of roots) {
    wipe(root, out, archive);
    const house = path.dirname(root);
    if (path.dirname(house) === parent && names.includes(path.basename(house)) && vacant(house))
      wipe(house, out, []);
  }
  tidy();
  if (all.together)
    wipe(
      own,
      out,
      names.map((name) => [
        name,
        roots
          .filter((root) => path.dirname(root) === path.join(own, name))
          .map((root) => [path.basename(root), archive]),
      ]),
    );
  // What another run needs waits for the program. Only the database knows the folders that were not found.
  const later = lost.length
    ? /^(control\.sock|settings\.json|database\.sqlite.*)$/
    : /^(control\.sock|settings\.json)$/;
  if (all.used) wipe(state, out, [[later, null], ...hidden]);
  if (program) wipe(program, out);
  if (all.used) wipe(state, out, hidden);
  tidy();
  // The program may have been inside.
  if (all.together && vacant(own)) wipe(own, out, []);
  const stays = (file: string) => !gone(file),
    left = [...new Set(out.left)].filter(stays),
    others = out.others.filter(stays),
    // Messages in a place where nobody expected them.
    messages = others.filter((file) => list(file).length && archived(file)),
    around = [...roots, own, state, ...(program ? [program] : [])];
  return {
    // In a long list, the folders say more than the files.
    left:
      left.length > 6
        ? [...new Set(left.map((file) => around.find((dir) => within(file, dir)) ?? file))]
        : left,
    others: others.filter((file) => !messages.includes(file)),
    strangers: [...all.strangers, ...messages],
    // SQLite keeps files beside a database.
    links: out.links.flatMap((file) => [
      file,
      ...['-wal', '-shm', '-journal'].map((end) => file + end).filter(stays),
    ]),
  };
}
