import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as wait } from 'node:timers/promises';
import { home, real, sessionDir, socketPath } from '../core/disk.ts';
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
} from '../core/model.ts';
import { factory } from '../core/sessions.ts';
import { erase, survey, type Found, type Survey } from '../modules/erase.ts';
import { listen, rpc, running } from './ipc.ts';

const count = (n: number, one: string, many = one + 's') =>
  n.toLocaleString('en-US') + ' ' + (n === 1 ? one : many);

// What a person did in the folder of the program and exists nowhere else.
function unsent(program: string) {
  const lines = (...args: string[]) => {
    const git = spawnSync('git', ['-C', program, ...args], { encoding: 'utf8', timeout: 5000 });
    // The packages come from the internet.
    const found = git.stdout?.split('\n').filter((line) => line && !/ node_modules\/?$/.test(line));
    return git.status === 0 ? found.length : NaN;
  };
  if (!fs.existsSync(path.join(program, '.git'))) return '';
  const files = lines('status', '--porcelain', '--untracked-files=all', '--ignored=matching'),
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

// Messages whose login is in another private folder, or already gone.
const stray = (all: Survey) => all.accounts.filter((a) => a.messages === undefined && !a.login);
function preview(all: Survey, program: string, own: boolean) {
  const { state, parent, together, used, accounts, roots, lost, strangers } = all;
  const there = (dir: string) => fs.existsSync(dir) && !lost.includes(dir);
  const table = (lines: string[][]) => {
    const widths = lines[0].map((_, i) => Math.max(...lines.map((line) => line[i].length)));
    return lines
      .map((line) => ('  ' + line.map((s, i) => s.padEnd(widths[i])).join('  ')).trimEnd())
      .join('\n');
  };
  return [
    'This erases ChatMirror from this computer. It cannot be undone.',
    accounts.length
      ? table(
          accounts.map((a) => [
            clean(a.id),
            providerNames[a.provider],
            a.messages !== undefined
              ? count(a.messages, 'message')
              : a.login
                ? 'messages not counted'
                : 'messages without a login',
          ]),
        )
      : all.readable && '  No accounts.',
    !all.readable && '  The database cannot be read, so something may be missing here.',
    stray(all).length &&
      '  Some messages have no login here. If another ChatMirror uses them, cancel and set its CHATMIRROR_HOME.',
    table(
      [
        ...(together && there(parent) ? [[parent, 'messages and files']] : []),
        ...roots
          .filter((root) => there(root) && !(together && root.startsWith(parent + path.sep)))
          .map((root) => [root, 'messages and files']),
        ...lost.map((root) => [root, 'messages and files, not found now']),
        ...strangers.map((root) => [root, 'maybe of another ChatMirror, so it stays']),
        ...(used && there(state) ? [[state, 'logins and database']] : []),
        [
          program,
          own
            ? 'this program and everything in its folder' + unsent(program)
            : 'this program, which stays because another user owns it',
        ],
      ].map(([dir, what]) => [clean(dir), what]),
    ),
    'Files of your own in the folders of messages stay. So does what is on your phone or on an email server.',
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
  check(
    app.pid !== 1,
    'ChatMirror is the main program of this container. Stop the container and erase its folders from outside. Nothing was erased.',
  );
  const alive = () => {
    try {
      process.kill(app.pid, 0);
    } catch {
      return false;
    }
    try {
      // One that ended keeps its number until its parent takes note.
      return !/\) Z /.test(fs.readFileSync(`/proc/${app.pid}/stat`, 'utf8'));
    } catch {
      return process.platform !== 'linux';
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
async function signOut({ id, provider }: Found, create: Factory, over: AbortSignal) {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  void promise.catch(() => {});
  const events: Pick<Hooks, 'ready' | 'stopped'> = {
    ready: () => resolve(),
    stopped: (ended) => reject(ended ? new LoginRequired() : new PublicError('No connection.')),
  };
  const nothing = () => undefined;
  const hooks = new Proxy(events, { get: (known, name) => Reflect.get(known, name) ?? nothing }) as Hooks;
  over.addEventListener('abort', () => reject(new PublicError('Too late.')));
  const client = await create({ id, provider, days: 1 } as Account, sessionDir(id), hooks);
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
// The panic button. It asks once, needs no internet and leaves nothing that belongs to ChatMirror. False if something
// of it may still be there.
export async function destroy(options: Options) {
  const { ask, print, create = factory, limit = 15000, grace = 12000, patience = 20000 } = options;
  const program = options.program ?? path.resolve(import.meta.dirname, '../..');
  const person = real(os.homedir()),
    state = home();
  check(
    program !== path.dirname(program) && program !== person && !person.startsWith(program + path.sep),
    'This program is in a folder that has much more. Move it to its own folder first. Nothing was erased.',
  );
  const folder = fs.statSync(state, { throwIfNoEntry: false }),
    user = process.getuid!();
  check(
    folder ? folder.uid === user : user || !process.env.SUDO_USER,
    process.env.SUDO_USER
      ? 'Run this without sudo, as the user of ChatMirror. Nothing was erased.'
      : `Another user owns ${state}. Run this as that user. Nothing was erased.`,
  );
  // ChatMirror does the same when it starts.
  if (folder && (folder.mode & 0o700) !== 0o700) fs.chmodSync(state, 0o700);
  const own = mine(program);
  const inside = ((process.env.INIT_CWD || process.cwd()) + path.sep).startsWith(program + path.sep);
  let all = survey();
  check(
    !folder || all.used,
    `ChatMirror never used ${state}. Correct CHATMIRROR_HOME, then run this again. Nothing was erased.`,
  );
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
    // Nobody else starts it meanwhile. A copy of the private folder may have a file in this place, and then nobody can.
    const socket = fs.lstatSync(socketPath(), { throwIfNoEntry: false });
    const lock =
      folder &&
      (!socket || socket.isSocket()) &&
      (await listen(() => {
        throw new PublicError('ChatMirror is being erased.');
      }));
    all = survey();
    const linked = new Set(all.accounts.filter((a) => a.login && a.provider !== 'email'));
    if (linked.size) {
      print('Signing out. Ctrl+C skips this wait.');
      const over = new AbortController(),
        silent = new Set(linked);
      const failed = (a: Found) => print('  ' + clean(a.id) + ' could not sign out.');
      await Promise.race([
        Promise.all(
          [...linked].map(async (a) => {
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
    const { left, others } = erase(all, own ? program : undefined);
    if (lock) lock.close();
    const some = (title: string, files: string[]) => {
      const shown =
        files.length > 6 ? [...files.slice(0, 5), 'and ' + count(files.length - 5, 'other')] : files;
      return shown.length ? [[title, ...shown.map((file) => '  ' + clean(file))].join('\n')] : [];
    };
    const rest = [
      ...some('These could not be erased:', left),
      ...some('These folders were not found. If their disk is not connected, erase them there:', all.lost),
      ...some('These folders may belong to another ChatMirror, so they stay:', all.strangers),
      ...some('The database was a link. Erase what it pointed to:', all.elsewhere),
      ...some(
        'These messages had no login here. If another ChatMirror used them, erase its private folder too:',
        stray(all).map((a) => a.id),
      ),
      ...(all.readable
        ? []
        : [
            'The database could not be read. If you chose another folder for an account, erase that folder too.',
          ]),
      ...some('This program stays, because another user owns it:', own ? [] : [program]),
    ];
    print(
      [
        rest.length ? '\nErased, except what follows.' : '\nEverything is erased.',
        ...rest,
        ...some('These stay, because ChatMirror does not recognize them:', others),
      ].join('\n\n'),
    );
    const names = (provider: Found['provider']) =>
      [...linked, ...stray(all)]
        .filter((a) => a.provider === provider)
        .map((a) => clean(a.id))
        .join(', ');
    const [whatsapp, telegram] = [names('whatsapp'), names('telegram')];
    const todo = [
      whatsapp && `On your phone, open WhatsApp > Linked devices and remove this computer (${whatsapp}).`,
      telegram && `On your phone, open Telegram > Settings > Devices and end this session (${telegram}).`,
      all.accounts.some((a) => a.provider === 'email') &&
        'If you made a password for ChatMirror in your email account, revoke it there.',
      all.port && `In your browser, clear the data of http://127.0.0.1:${all.port}.`,
      all.shared && 'Other computers had access. Remove their keys from ~/.ssh/authorized_keys.',
      own && inside && 'This folder no longer exists. Type: cd',
    ].filter(Boolean);
    if (todo.length) print('\nLeft for you:\n' + todo.map((text) => '- ' + text).join('\n'));
    print('');
    return !rest.length;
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
