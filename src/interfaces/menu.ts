import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import {
  check,
  clean,
  GiB,
  dayMs,
  initialDays,
  providers,
  safeError,
  target as recipient,
  type Account,
  type Pair,
  type Provider,
  type RecordData,
} from '../core/model.ts';
import { access, profiles, rights, setProfile, dropProfile, type Right } from '../core/access.ts';
import { atomic, free, home } from '../core/disk.ts';
import type { Door } from '../modules/activity.ts';
import type { Entry } from '../modules/browse.ts';
import {
  accountBlock,
  conversations,
  emojiLines,
  historyWindow,
  messageBlock,
  places,
  whatToKeep,
  wrap,
} from './terminal.ts';
import { uploadFile } from './cli.ts';
import type { Api } from './api.ts';
const expand = (p: string) => (p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : path.resolve(p));
const show = (v: unknown) =>
  console.log(JSON.stringify(v, null, 2).replace(/[\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ''));
const list = (s: string) =>
  s
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);

const notices: Record<Provider, string> = {
  whatsapp: 'Unofficial client. WhatsApp may restrict or ban accounts.',
  telegram: 'Use only authorized content. Check Telegram API terms before enabling agent access.',
  email: 'Mirrors the inbox over IMAP without marking anything as read. This account never sends.',
};

export async function menu(api: Api) {
  const s = api.sessions,
    store = s.s;
  let hidden = false;
  const output = new Writable({
    write(chunk, _, done) {
      if (!hidden) process.stdout.write(chunk);
      done();
    },
  });
  const rl = createInterface({
    input: process.stdin,
    output,
    terminal: !!process.stdin.isTTY,
    historySize: 0,
  });
  rl.on('SIGINT', () => {
    rl.close();
    process.emit('SIGINT', 'SIGINT');
  });
  let closed = false;
  rl.on('close', () => {
    closed = true;
  });
  const lines = rl[Symbol.asyncIterator]();
  const eof = Symbol('EOF'),
    back = Symbol('back');
  const ask = async (prompt: string, secret = false) => {
    // Editing redraws the line, and readline must know what comes before the answer.
    if (closed) process.stdout.write(prompt);
    else {
      rl.setPrompt(prompt);
      rl.prompt();
    }
    hidden = secret;
    try {
      const answer = await lines.next();
      if (answer.done) throw eof;
      return secret ? answer.value : answer.value.trim();
    } finally {
      hidden = false;
      if (secret) console.log();
    }
  };
  const yes = async (prompt: string) => /^(y|yes)$/i.test(await ask(prompt + ' [y/N] '));
  const num = async (prompt: string, current: number) => {
    const answer = await ask(`${prompt} [${Number(current.toFixed(2))}]: `);
    if (!answer) return current;
    const n = Number(answer);
    check(Number.isSafeInteger(n) && n >= 0 && n < 1000000, 'Enter a non-negative whole number.');
    return n;
  };
  // Without a real terminal, it is a program that writes here.
  const door: Door = { via: process.stdin.isTTY ? 'terminal' : 'command' };
  const call = (op: string, args: Record<string, unknown>) => api.call('owner', op, args, door);
  // What the menu does by itself leaves a line in the activity log too.
  const log = <T>(op: string, args: Record<string, unknown>, act: () => T | Promise<T>) =>
    api.activity.record(door, 'owner', op, args, act);
  const account = async () => {
    const id = await ask('Account alias: ');
    if (!id) throw back;
    return store.account(id);
  };
  async function pair(a: Account) {
    if (s.clients.get(a.id)?.ready) {
      console.log('Already connected.');
      return;
    }
    let typed = false;
    if (a.active === 1) console.log('Trying the saved login first.');
    await log('accounts.connect', { account: a.id }, () =>
      s.connect(a, () => {
        typed = true;
        return details(a);
      }),
    );
    console.log(
      (typed ? 'Connected.' : 'Connected with the saved login.') +
        ' History synchronization runs in the background.',
    );
  }
  async function details(a: Account) {
    const opts: Pair = { ask, show: (value) => console.log(value) };
    if (a.provider === 'telegram') {
      console.log('Create API credentials at https://my.telegram.org/apps. These prompts are private.');
      opts.apiId = Number(await ask('API ID: ', true));
      opts.apiHash = await ask('API hash: ', true);
      check(
        Number.isSafeInteger(opts.apiId) && opts.apiId > 0 && /^[a-f0-9]{32}$/i.test(opts.apiHash),
        'Invalid Telegram API credentials.',
      );
      opts.phone = await ask('Phone (+country code): ', true);
    } else if (a.provider === 'email') {
      console.log(
        wrap('Use the IMAP server and login of this mailbox. Some providers need an app password.'),
      );
      opts.server = await ask('IMAP server, e.g. imap.example.com: ');
      opts.user = await ask('User, usually the full address: ');
      opts.password = await ask('Password: ', true);
    } else {
      console.log('On your phone, open WhatsApp > Linked devices > Link a device.');
      console.log('Using one phone? Choose Link with phone number instead and enter the code shown here.');
      opts.phone = await ask('Phone (+country code) for pairing code, or Enter for QR: ', true);
    }
    if (opts.phone) {
      opts.phone = recipient(opts.phone);
      check(/^\+[1-9]\d{6,14}$/.test(opts.phone), 'Enter an international phone number.');
    }
    console.log('Connecting.' + (a.provider === 'email' ? '' : ' Finish authentication in your mobile app.'));
    return opts;
  }
  async function newAlias() {
    console.log(
      wrap(
        'Aliases are local and shared across providers. Try demo-wa and demo-tg. The alias determines the suggested mirror folder.',
      ),
    );
    for (;;) {
      const id = await ask('New alias (Enter to cancel): ');
      if (!id) return;
      try {
        store.validateAlias(id);
        return id;
      } catch (e) {
        console.log(wrap(safeError(e)));
      }
    }
  }
  async function add() {
    const choice = await ask('[1] WhatsApp  [2] Telegram  [3] Email  [Enter] Cancel: ');
    if (!choice) return;
    const provider = providers[Number(choice) - 1];
    check(provider, 'Select 1, 2 or 3.');
    console.log(wrap(notices[provider]));
    const alias = await newAlias();
    if (!alias) return;
    const suggested = store.suggested(alias, provider);
    const root = await ask('Mirror directory [' + clean(suggested) + ']: ');
    const days = await num('Initial history in days (0 = all available)', initialDays[provider]);
    const quota = await num('Mirror quota in MiB (0 = no account limit)', 0);
    const a = await log('accounts.add', { account: alias, provider }, () =>
      store.add(alias, provider, root ? expand(root) : undefined, days, quota * 1024 ** 2),
    );
    console.log('Account added. If the login fails, choose [I] to try again or [R] to remove it.');
    await pair(a);
  }
  async function manageProfiles() {
    console.log('Access profiles: ' + (profiles().join(', ') || 'none'));
    const name = await ask('Profile name (Enter to return): ');
    if (!name) return;
    if (profiles().includes(name)) {
      show(access(name));
      if (await yes('Revoke this profile?')) return log('profiles.drop', { name }, () => dropProfile(name));
    }
    const accounts = list(await ask('Account aliases, comma separated (* includes future accounts): '));
    const chats: Record<string, string[]> = {};
    for (const id of accounts) {
      if (id === '*') continue;
      const subset = list(await ask('Allowed chat IDs for ' + id + ' (Enter for all): '));
      if (subset.length) chats[id] = subset;
    }
    console.log('Available permissions: ' + rights.join(', '));
    const permissions = list((await ask('Permissions [read]: ')) || 'read') as Right[];
    check(permissions.every((p) => rights.includes(p)) && accounts.length, 'Invalid profile.');
    show({ name, accounts, chats, permissions });
    if (await yes('Save profile?'))
      await log('profiles.save', { name, permissions }, () => {
        check(
          !s.maintenance && accounts.every((id) => id === '*' || store.accounts().some((a) => a.id === id)),
          'Account changed or unavailable.',
        );
        setProfile(name, { accounts, chats, permissions });
      });
  }
  // The messages of a chat or of a search, the newest first. A number chooses the one to react or reply to, so
  // the page stays as it was read until the person asks for another.
  async function browse(a: Account, data: { chat: string } | { text: string }, title: string, ids = true) {
    const limit = 12,
      sends = a.provider !== 'email',
      inChat = 'chat' in data;
    const read = async (offset: number) => {
      // One more tells whether there are older ones.
      const args = { account: a.id, ...data, limit: limit + 1, offset };
      const found = (await call(inChat ? 'messages.list' : 'messages.search', args)) as RecordData[];
      const rows = found.slice(0, limit);
      console.log('\n' + wrap(`Messages / ${a.id} / ${title} · UTC`));
      if (!rows.length) console.log(inChat ? 'No messages.' : 'No matches.');
      rows.forEach((row, i) => console.log('\n' + messageBlock(row, i + 1, ids)));
      return { rows, offset, older: found.length > limit };
    };
    let page = await read(0);
    for (;;) {
      const { rows, offset, older } = page;
      const options = [
        older && '[N] Older',
        offset && '[P] Newer',
        sends && rows.length && '[E] React  [R] Reply',
        '[B] Back',
      ];
      console.log('\n' + options.filter(Boolean).join('  '));
      const key = (await ask('> ')).toLowerCase();
      if (key === 'b' || !key) return;
      if (key === 'n' && older) page = await read(offset + limit);
      else if (key === 'p' && offset) page = await read(offset - limit);
      else if ((key === 'e' || key === 'r') && sends && rows.length)
        await run(async () => {
          const typed = await ask(`Message [1${rows.length > 1 ? '-' + rows.length : ''}]: `);
          if (!typed) return;
          const row = rows[Number(typed) - 1];
          check(row, 'Choose a number from the list.');
          if (key === 'e') await react(a, row);
          else await write(a, { chat: row.chat.id, message: row.id });
        });
    }
  }
  async function react(a: Account, row: RecordData) {
    const at = { account: a.id, chat: row.chat.id };
    const { emojis } = (await call('chats.reactions', at)) as { emojis: string[] };
    if (!emojis.length) return console.log('This chat takes no reactions from here.');
    // A star that was paid for cannot be taken back.
    const own = row.reactions?.some(
      (r) => !r.emoji.startsWith('paid:') && r.actors.some((actor) => actor.id === 'me'),
    );
    for (let shown = emojis.slice(0, 6); ; shown = emojis) {
      const more = shown.length < emojis.length;
      console.log(emojiLines(shown));
      console.log(
        [more && '[+] More', own && '[0] Remove mine', '[Enter] Cancel'].filter(Boolean).join('  '),
      );
      const typed = await ask('Number, or paste an emoji: ');
      if (!typed) return;
      if (typed === '+' && more) continue;
      const chosen = /^\d+$/.test(typed) ? shown[Number(typed) - 1] : typed,
        emoji = typed === '0' && own ? 'none' : chosen;
      check(emoji, 'Choose a number from the list.');
      const now = (await call('messages.react', { ...at, message: row.id, emoji })) as {
        emoji: string | null;
      };
      console.log(now.emoji ? 'Reacted ' + now.emoji + '.' : 'Reaction removed.');
      row.reactions = now.emoji ? [{ emoji: now.emoji, count: 1, actors: [{ id: 'me' }] }] : [];
      return;
    }
  }
  // Ask what to say, and send it only after the person confirms.
  async function write(a: Account, to: { chat?: string; target?: string; message?: string }) {
    const text = await ask('Message or caption: ');
    const file = await ask('File path (optional): ');
    if (!text && !file) return;
    const key = randomUUID();
    show({ account: a.id, ...to, text, file, key });
    if (!(await yes('Send now?'))) return;
    const upload = file ? await uploadFile(call, a.id, expand(file)) : undefined;
    const op = 'message' in to ? 'messages.reply' : 'messages.send';
    show(await call(op, { account: a.id, ...to, text, upload, key }));
  }
  async function discard(a: Account) {
    const chat = (await ask('Chat ID, the address of a sender (Enter for all): ')) || undefined;
    const message = chat && ((await ask('Message ID (Enter for all): ')) || undefined);
    const olderThan = message
      ? undefined
      : (await ask('Older than 30d, 90d, 1y, Nd or UTC date YYYY-MM-DD (Enter for any date): ')) || undefined;
    const args = { account: a.id, chat, message, olderThan };
    const plan = (await call('messages.delete', args)) as { confirmation: string | null };
    show(plan);
    if (!plan.confirmation) return;
    console.log(wrap('Moves these emails to the Trash of the server and deletes the local copies.'));
    if ((await ask('Type ' + a.id + ' to confirm: ')) === a.id)
      show(await call('messages.delete', { ...args, confirmation: plan.confirmation }));
  }
  async function compose() {
    const a = await account();
    const email = a.provider === 'email';
    const actions = email ? '[D] Delete: ' : '[S] Send  [R] Reply: ';
    const mode = (await ask('[L] Recent chats  [V] View by ID\n[F] Find text  ' + actions)).toLowerCase();
    if (email && mode === 'd') return discard(a);
    if (mode === 'l')
      return conversations(
        a.id,
        ask,
        async (args) => (await call('chats.browse', args)) as { rows: Entry[]; total: number },
        (row, ids) => browse(a, { chat: row.id }, row.label, ids),
      );
    if (mode === 'f') {
      const text = await ask('Search: ');
      return text && browse(a, { text }, 'Search · ' + text);
    }
    if (!(email ? ['v'] : ['v', 's', 'r']).includes(mode)) return;
    const chat = await ask('Chat ID' + (mode === 's' ? ' (Enter for a new recipient)' : '') + ': ');
    if (!chat && mode !== 's') return;
    if (mode === 'v') return browse(a, { chat }, chat);
    if (mode === 'r') {
      const message = await ask('Reply to message ID: ');
      return message && write(a, { chat, message });
    }
    if (chat) return write(a, { chat });
    const target = recipient(await ask('New recipient (+number or @username): '));
    if (!target) return;
    check(/^(\+[1-9]\d{6,14}|@\w{4,32})$/.test(target), 'Enter +country and number, or @username.');
    await write(a, { target });
  }
  async function cleanup() {
    const id = await ask('Account alias (* for all managed accounts): ');
    const chat = id === '*' ? undefined : (await ask('Chat ID (Enter for entire account): ')) || undefined;
    const olderThan = (await ask('Older than 30d, 90d, 1y, Nd or UTC date YYYY-MM-DD [30d]: ')) || '30d';
    const part = await ask('Remove text, media or all: ');
    const plans = (await call('cleanup.preview', { account: id, chat, olderThan, part })) as {
      account: string;
      confirmation: string | null;
    }[];
    for (const plan of plans) {
      show(plan);
      if (
        plan.confirmation &&
        (await ask('Local files only. Type ' + plan.account + ' to confirm: ')) === plan.account
      )
        show(await call('cleanup.confirm', { account: plan.account, confirmation: plan.confirmation, chat }));
    }
  }
  async function web() {
    const web = api.web!;
    for (;;) {
      const { enabled, port, running, error } = web.status();
      console.log(
        '\nWeb interface · ' + (enabled ? 'Enabled' : 'Disabled') + ' · ' + (running ? 'Running' : 'Stopped'),
      );
      console.log('Address: http://127.0.0.1:' + port);
      if (error) console.log('Error: ' + error);
      console.log(
        wrap(
          'No login. Anyone with access to this local port can read, send and administer all accounts. Use a trusted machine and SSH tunnel only.',
        ),
      );
      const key = (await ask('[E] Enable  [D] Disable  [P] Change port  [Enter] Back: ')).toLowerCase();
      if (!key) return;
      if (key === 'e' && (await yes('Enable full local web access?'))) await call('web.start', {});
      if (key === 'd') await call('web.stop', {});
      if (key === 'p') await call('web.port', { port: await num('Port (1024-65535)', port) });
    }
  }
  async function configure() {
    const a = await account();
    const chats = a.provider === 'email' ? '' : '[K] What to keep  ';
    const choice = (await ask('[R] Rename alias  [S] Storage  ' + chats + '[Enter] Cancel: ')).toLowerCase();
    if (chats && choice === 'k') return whatToKeep(a, ask, call);
    if (choice === 'r') {
      const id = await newAlias();
      if (!id) return;
      const args = { account: a.id, newAlias: id };
      const plan = (await call('accounts.rename', args)) as {
        root: string;
        moveDefault: boolean;
        interruptHistory: boolean;
        confirmation: string;
      };
      console.log(a.id + ' → ' + id);
      console.log(
        wrap(
          plan.moveDefault
            ? 'Move mirror from ' + a.root + ' to ' + plan.root
            : 'Keep custom mirror at ' + a.root,
        ),
      );
      if (plan.interruptHistory) {
        console.log(
          wrap(
            'History synchronization is running. It will be interrupted and restarted automatically. Your saved messages and login will be preserved.',
          ),
        );
      }
      const prompt = plan.interruptHistory
        ? 'Rename account and restart synchronization?'
        : 'Rename, update profiles and reconnect if running?';
      if (await yes(prompt)) {
        const result = (await call('accounts.rename', { ...args, confirmation: plan.confirmation })) as {
          reconnect: string;
        };
        console.log('Renamed ' + a.id + ' → ' + id);
        if (result.reconnect === 'pending')
          console.log(
            wrap(
              'Reconnection requested. Press Enter on the main menu to refresh the connection and history status.',
            ),
          );
      }
      return;
    }
    if (choice !== 's') return;
    const quota = await num('Quota in MiB (0 = unlimited)', a.quota / 1024 ** 2);
    const old = store.settings.reserveBytes,
      bytes = (await num('Global free space reserve in MiB', old / 1024 ** 2)) * 1024 ** 2;
    if (bytes !== old)
      await log('storage.reserve', { bytes }, () => {
        store.settings.reserveBytes = bytes;
        atomic(path.join(home(), 'settings.json'), JSON.stringify(store.settings, null, 2) + '\n');
      });
    await call('accounts.configure', { account: a.id, quota: quota * 1024 ** 2 });
  }
  async function sync() {
    const a = await account();
    const op = (await ask('[P] Pause  [R] Resume or retry  [H] Extend history: ')).toLowerCase();
    if (op === 'h') {
      const state = s.status(a);
      console.log('Current history · ' + historyWindow(a.since));
      if (state.syncing || (s.clients.has(a.id) && !s.clients.get(a.id)?.ready)) {
        console.log(
          wrap(
            'Wait for connection and import to finish. Press Enter on the main menu to check, then retry S → H.',
          ),
        );
        return;
      }
      console.log(
        wrap(
          '0 requests all history the provider can supply. Extending the window keeps saved data and never schedules deletion.',
        ),
      );
      const days = await num('Days to request', 90);
      if (days && (!a.since || Date.now() - days * dayMs >= a.since)) {
        console.log('Already covered by the current window.');
        return;
      }
      await call('sync.history', { account: a.id, days });
      const fresh = store.account(a.id);
      console.log('History requested · ' + historyWindow(fresh.since));
      console.log(
        wrap('Press Enter at the main menu to check import progress. Providers may omit older messages.'),
      );
      if (fresh.gap || state.issue)
        console.log(wrap((fresh.gap ? 'Warning · ' : 'Previous warning · ') + (fresh.gap || state.issue)));
    } else if (op === 'p' || op === 'r')
      show(await call(op === 'p' ? 'sync.pause' : 'sync.resume', { account: a.id }));
  }
  async function remove() {
    const a = await account();
    const keep = await ask('Disconnect and keep offline archive or detached files? [offline/files]: ');
    if (!keep) return;
    const confirm = await ask('Repeat account alias to log out: ');
    show(await call('accounts.remove', { account: a.id, keep, confirm }));
  }
  async function run(fn: () => Promise<unknown>) {
    try {
      await fn();
    } catch (e) {
      if (e === eof) throw e;
      if (e !== back) console.log('Error: ' + safeError(e));
    }
  }
  try {
    console.log('\nChatMirror · personal messaging\n');
    console.log(places(store.mirrors(), home()) + '\n');
    if (!store.accounts().length) {
      console.log('No accounts configured.');
      while (!store.accounts().length) {
        const setup = await ask('Connect an account? [y/N] or [W] Web interface: ');
        if (/^w$/i.test(setup)) {
          await run(web);
          break;
        }
        if (!/^(y|yes)$/i.test(setup)) return;
        await run(add);
        if (store.accounts().length) {
          while (await yes('Connect another account?')) await run(add);
          break;
        }
      }
    }
    for (;;) {
      console.log('\nAccounts');
      for (const a of store.accounts()) console.log('\n' + accountBlock({ ...s.status(a), root: a.root }));
      console.log(
        '\n[A] Add  [C] Configure  [I] Connect\n[R] Remove  [M] Messages  [S] Sync\n[D] Disk usage  [L] Cleanup\n[P] Access profiles  [W] Web interface  [Q] Quit',
      );
      console.log('[Enter] Refresh · S → H extends history');
      console.log(
        wrap(
          'Quit stops this process and keeps logins and data. Sync needs a running process. A service manager may restart it.',
        ),
      );
      const option = (await ask('> ')).toLowerCase();
      if (option === 'q') {
        console.log(
          wrap('For unattended sync use npm start -- --headless when no other instance is running.'),
        );
        break;
      }
      await run(async () => {
        switch (option) {
          case 'a':
            return add();
          case 'i':
            return pair(await account());
          case 'r':
            return remove();
          case 'm':
            return compose();
          case 'w':
            return web();
          case 'p':
            return manageProfiles();
          case 's':
            return sync();
          case 'c':
            return configure();
          case 'l':
            return cleanup();
          case 'd':
            show({
              privateFreeGiB: free(home()) / GiB,
              reserve: store.settings.reserveBytes,
              accounts: await call('accounts.list', {}),
            });
            break;
        }
      });
    }
  } catch (error) {
    if (error !== eof) throw error;
  } finally {
    rl.close();
  }
}
