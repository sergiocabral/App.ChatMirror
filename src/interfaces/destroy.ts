import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';
import { home, real, sessionDir } from '../core/disk.ts';
import {
  check,
  clean,
  LoginRequired,
  providerNames,
  PublicError,
  safeError,
  type Account,
  type Factory,
  type Hooks,
  type Provider,
} from '../core/model.ts';
import { factory } from '../core/sessions.ts';
import { listen, rpc, running } from './ipc.ts';

const list = (dir: string) => {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
};
const isFolder = (dir: string) => !!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory();
// ChatMirror signs every folder that it fills and never works through a link.
const signed = (root: string) =>
  isFolder(root) && real(root) === root && fs.existsSync(path.join(root, '.chatmirror.json'));
const count = (n: number, one: string, many = one + 's') =>
  n.toLocaleString('en-US') + ' ' + (n === 1 ? one : many);

type Row = Account & { messages: number };
type Mirror = { id: string; provider: Provider; root: string; messages?: number };

// Look without changing anything, even with ChatMirror open. Undefined when the database cannot be read.
function accounts(state: string): Row[] | undefined {
  const file = path.join(state, 'database.sqlite');
  if (!fs.existsSync(file)) return [];
  try {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return db
        .prepare('SELECT a.*,(SELECT count(*) FROM messages m WHERE m.account=a.id) messages FROM accounts a')
        .all() as unknown as Row[];
    } finally {
      db.close();
    }
  } catch {
    return;
  }
}
function survey() {
  const state = home();
  let settings: { mirror?: string; web?: { port?: number } } = {};
  try {
    settings = JSON.parse(fs.readFileSync(path.join(state, 'settings.json'), 'utf8'));
  } catch {
    // Without them, the usual places still count.
  }
  const usual = path.join(os.homedir(), 'ChatMirror');
  const parent = real(typeof settings.mirror === 'string' ? settings.mirror : usual);
  const known = accounts(state);
  const mirrors: Mirror[] = [...(known ?? [])];
  // Another private folder may belong to a second installation, which still needs what it has here.
  const hidden = path.join(os.homedir(), '.chatmirror'),
    main = state === real(hidden);
  if (main)
    for (const [provider, name] of Object.entries(providerNames) as [Provider, string][])
      for (const id of list(path.join(parent, name))) {
        const root = path.join(parent, name, id);
        if (signed(root) && !mirrors.some((m) => m.root === root)) mirrors.push({ id, provider, root });
      }
  return {
    ...{ state, hidden, usual, parent, known, mirrors, port: settings.web?.port },
    // The folder that ChatMirror made for all accounts. A place that a person chose may have much more.
    together: parent === real(usual) && (main || mirrors.some((m) => m.root.startsWith(parent + path.sep))),
    // Behind a link there may be a folder that has other things too.
    whole: main && isFolder(hidden),
    // Such as a disk that is not connected. Before the first connection there is no folder at all.
    lost: (known ?? []).filter((a) => a.identity && !list(a.root).length).map((a) => a.root),
  };
}
type Survey = ReturnType<typeof survey>;

// What a person did in the folder of the program and exists nowhere else.
function unsent(program: string) {
  const lines = (...args: string[]) => {
    const git = spawnSync('git', ['-C', program, ...args], { encoding: 'utf8', timeout: 5000 });
    return git.status === 0 ? git.stdout.split('\n').filter(Boolean).length : NaN;
  };
  if (!fs.existsSync(path.join(program, '.git'))) return '';
  const files = lines('status', '--porcelain', '--untracked-files=all'),
    commits = lines('log', 'HEAD', '--branches', '--not', '--remotes', '--oneline') + lines('stash', 'list');
  if (Number.isNaN(files + commits)) return ', which may have changes that only exist here';
  const parts = [files && count(files, 'file'), commits && count(commits, 'commit')].filter(Boolean);
  return parts.length ? ', with changes that only exist here: ' + parts.join(' and ') : '';
}
function mine(dir: string) {
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function preview({ state, parent, together, known, mirrors, lost }: Survey, program: string, own: boolean) {
  const rows = mirrors.map((m) => [
    clean(m.id),
    providerNames[m.provider],
    m.messages !== undefined ? count(m.messages, 'message') : known ? 'not in this database' : '',
  ]);
  const folders = [
    ...(together && fs.existsSync(parent) ? [[parent, 'messages and files']] : []),
    ...mirrors
      .filter((m) => list(m.root).length && !(together && m.root.startsWith(parent + path.sep)))
      .map((m) => [m.root, 'messages and files']),
    ...lost.map((root) => [root, 'messages and files, not found now']),
    ...(fs.existsSync(state) ? [[state, 'logins and database']] : []),
    [
      program,
      own
        ? 'this program and everything in its folder' + unsent(program)
        : 'this program, which stays because another user owns it',
    ],
  ].map(([dir, what]) => [clean(dir), what]);
  const table = (lines: string[][]) => {
    const widths = lines[0].map((_, i) => Math.max(...lines.map((line) => line[i].length)));
    return lines
      .map((line) => ('  ' + line.map((s, i) => s.padEnd(widths[i])).join('  ')).trimEnd())
      .join('\n');
  };
  return [
    'This erases ChatMirror from this computer. It cannot be undone.',
    !known
      ? '  The database cannot be read, so your accounts are not listed.'
      : rows.length
        ? ''
        : '  No accounts.',
    rows.length ? table(rows) : '',
    table(folders),
    'What is on your phone or on the server of an email account stays there.',
  ]
    .filter(Boolean)
    .join('\n\n');
}

// Ask a running process to close and wait for its end. One that comes back by itself belongs to a service.
async function close(print: (text: string) => void, grace: number, patience: number) {
  if (!(await running())) return;
  print('Closing ChatMirror.');
  const end = Date.now() + patience,
    stuck =
      'ChatMirror is open and does not close. Close its window or restart this computer, then run this again. Nothing was erased.';
  // An older version does not know the request, and a frozen one never answers.
  const answer = await Promise.race([
    rpc('owner')('app.quit', {}),
    wait(patience, undefined, { ref: false }),
  ]).catch(() => {});
  check(answer, stuck);
  const app = answer as { pid: number; headless: boolean };
  const alive = () => {
    try {
      return process.kill(app.pid, 0);
    } catch {
      return false;
    }
  };
  for (; alive(); await wait(50)) check(Date.now() < end, stuck);
  // A service waits a little before it does. What a menu took the place of comes back at once.
  print('Checking that nothing starts it again.');
  for (const end = Date.now() + (app.headless ? grace : grace / 4); Date.now() < end; await wait(250))
    check(
      !(await running()),
      'A service starts ChatMirror again. Stop and disable that service first. Nothing was erased.',
    );
}

// Only connect and leave. Nothing that arrives meanwhile is kept.
async function signOut(a: Account, create: Factory, over: AbortSignal) {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  void promise.catch(() => {});
  const events: Pick<Hooks, 'ready' | 'stopped'> = {
    ready: () => resolve(),
    stopped: (ended) => reject(ended ? new LoginRequired() : new PublicError('No connection.')),
  };
  const nothing = () => undefined;
  const hooks = new Proxy(events, { get: (known, name) => Reflect.get(known, name) ?? nothing }) as Hooks;
  over.addEventListener('abort', () => reject(new PublicError('Too late.')));
  const client = await create(a, sessionDir(a.id), hooks);
  try {
    over.throwIfAborted();
    void client.start().catch(reject);
    await promise;
  } catch (error) {
    await client.close(false).catch(() => {});
    // The phone already ended this login.
    if (error instanceof LoginRequired) return;
    throw error;
  }
  await client.close(true);
}

// Remove everything that can go. What stays, such as a file of another user, never saves the rest.
export function remove(target: string, left: string[] = []) {
  try {
    fs.rmSync(target, { recursive: true, force: true });
    return left;
  } catch {
    // Go through it one by one. A link goes away itself, never what it points to.
  }
  if (isFolder(target)) for (const name of list(target)) remove(path.join(target, name), left);
  try {
    if (isFolder(target)) fs.rmdirSync(target);
    else fs.rmSync(target, { force: true });
  } catch {
    if (!left.some((file) => file.startsWith(target + path.sep))) left.push(target);
  }
  return left;
}
// A folder goes away only if nothing is left in it.
const empty = (dir: string) => {
  try {
    fs.rmdirSync(dir);
  } catch {
    // It has something else, or it is not there.
  }
};
// What ChatMirror writes in its private folder.
const privateFile =
  /^(settings\.json|database\.sqlite(-\w+)?|sessions|profiles|uploads|control\.sock|\.cm-[a-f\d-]{36})$/;

function erase({ state, hidden, whole, usual, parent, together, mirrors }: Survey, program?: string) {
  const left: string[] = [];
  for (const { root } of mirrors)
    if (signed(root)) remove(root, left);
    else if (fs.existsSync(root)) empty(root);
  for (const name of Object.values(providerNames)) empty(path.join(parent, name));
  if (together) empty(parent);
  if (whole) remove(state, left);
  else {
    for (const name of list(state)) if (privateFile.test(name)) remove(path.join(state, name), left);
    empty(state);
  }
  // A link to a folder that is gone.
  for (const link of [usual, process.env.CHATMIRROR_HOME || hidden])
    if (fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() && !fs.existsSync(link))
      remove(link, left);
  const others = [...mirrors.map((m) => m.root), ...(together ? [parent] : []), state].filter(
    (dir) => fs.existsSync(dir) && !left.some((file) => file === dir || file.startsWith(dir + path.sep)),
  );
  // Last, because until now it could run again after an interruption.
  if (program) remove(program, left);
  return { left, others: [...new Set(others)] };
}

type Options = {
  ask: (prompt: string) => Promise<string>;
  print: (text: string) => void;
  create?: Factory;
  program?: string;
  // How long to wait for the internet, for a service that may start ChatMirror again and for it to close.
  limit?: number;
  grace?: number;
  patience?: number;
};
// The panic button. It asks once, needs no internet and leaves nothing that belongs to ChatMirror.
export async function destroy(options: Options) {
  const { ask, print, create = factory, limit = 15000, grace = 12000, patience = 20000 } = options;
  const program = options.program ?? path.resolve(import.meta.dirname, '../..');
  const person = real(os.homedir());
  check(process.getuid!() || !process.env.SUDO_USER, 'Run this without sudo, as the user of ChatMirror.');
  check(
    program !== person && !person.startsWith(program + path.sep),
    'This program is in a folder that has much more. Move it to its own folder first.',
  );
  const own = mine(program);
  const inside = ((process.env.INIT_CWD || process.cwd()) + path.sep).startsWith(program + path.sep);
  let all = survey();
  print('\n' + preview(all, program, own) + '\n');
  if (
    (await ask('Type DESTROY to erase all of this, or press Enter to cancel: ')).toUpperCase() !== 'DESTROY'
  ) {
    print('Nothing was erased.');
    return true;
  }
  // From here on, neither Ctrl+C nor a closed window stops it. They only end the wait for the internet.
  const skip = Promise.withResolvers<void>();
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  for (const name of signals) process.on(name, skip.resolve);
  try {
    print('');
    await close(print, grace, patience);
    // Nobody else starts it meanwhile.
    const lock = await listen(() => {
      throw new PublicError('ChatMirror is being erased.');
    });
    all = survey();
    const logins = (all.known ?? []).filter((a) => a.provider !== 'email' && list(sessionDir(a.id)).length);
    const linked = new Set(logins);
    if (logins.length) {
      print('Signing out. Ctrl+C skips this wait.');
      const over = new AbortController(),
        silent = new Set(logins);
      const failed = (a: Account) => print('  ' + clean(a.id) + ' could not sign out.');
      await Promise.race([
        Promise.all(
          logins.map(async (a) => {
            try {
              await signOut(a, create, over.signal);
              if (over.signal.aborted) return;
              linked.delete(a);
              print('  ' + clean(a.id) + ' signed out.');
            } catch {
              if (!over.signal.aborted) failed(a);
            }
            silent.delete(a);
          }),
        ),
        wait(limit, undefined, { signal: over.signal }).catch(() => {}),
        skip.promise,
      ]);
      // The connections that are still trying close too.
      over.abort();
      silent.forEach(failed);
    }
    print('Erasing.');
    lock.close();
    const profiles = list(path.join(all.state, 'profiles')).length;
    // In one go, so that nothing still open can write in between.
    const { left, others } = erase(all, own ? program : undefined);
    const more = left.length > 5 ? ['and ' + count(left.length - 5, 'other file')] : [];
    const rest = (
      [
        ['This user may not erase:', [...left.slice(0, 5), ...more]],
        ['These folders have something that ChatMirror does not recognize:', others],
        ['These folders were not found. If their disk is not connected, erase them there:', all.lost],
        ['This program stays, because another user owns it:', own ? [] : [program]],
      ] as const
    ).filter(([, files]) => files.length);
    print(rest.length ? '\nErased, except what follows.' : '\nEverything is erased.');
    for (const [title, files] of rest) print('\n' + [title, ...files.map((f) => '  ' + clean(f))].join('\n'));
    const names = (provider: Provider) =>
      all.known
        ? [...linked].filter((a) => a.provider === provider).map((a) => clean(a.id))
        : ['your accounts'];
    const [whatsapp, telegram] = (['whatsapp', 'telegram'] as const).map((p) => names(p).join(', '));
    const todo = [
      !all.known &&
        'The database could not be read. If you chose another folder for an account, erase it yourself.',
      whatsapp && `On your phone, open WhatsApp > Linked devices and remove this computer (${whatsapp}).`,
      telegram && `On your phone, open Telegram > Settings > Devices and end this session (${telegram}).`,
      all.known?.some((a) => a.provider === 'email') &&
        'If you made a password for ChatMirror in your email account, revoke it there.',
      all.port && `In your browser, clear the data of http://127.0.0.1:${all.port}.`,
      profiles && 'Other computers had access. Remove their keys from ~/.ssh/authorized_keys.',
      own && inside && 'This folder no longer exists. Type: cd',
    ].filter(Boolean);
    if (todo.length) print('\nLeft for you:\n' + todo.map((text) => '- ' + text).join('\n'));
    print('');
    return !left.length;
  } finally {
    for (const name of signals) process.off(name, skip.resolve);
  }
}

async function question(prompt: string) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const { promise, resolve } = Promise.withResolvers<string>();
  rl.once('line', resolve);
  rl.once('close', () => resolve(''));
  rl.on('SIGINT', () => {
    console.log();
    rl.close();
  });
  rl.setPrompt(prompt);
  rl.prompt();
  const answer = await promise;
  rl.close();
  return answer.trim();
}
export async function run() {
  // The window may be closed before the end.
  for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {});
  process.umask(0o077);
  try {
    process.exit((await destroy({ ask: question, print: console.log })) ? 0 : 1);
  } catch (error) {
    console.error('\n' + safeError(error) + '\n');
    process.exit(2);
  }
}
