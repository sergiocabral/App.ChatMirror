import {
  back,
  button,
  bytes,
  call,
  closeDialog,
  confirmAction,
  count,
  date,
  el,
  field,
  hint,
  input,
  modal,
  muted,
  pieces,
  plural,
  providerIcon,
  row,
  select,
  space,
  stack,
  stay,
  titleCase,
  toast,
  when,
} from './ui.js';
import { acts, badge, describe, downloading } from './accounts.js';
import { whatToKeep } from './keeping.js';
import { pickChat, profiles } from './profiles.js';

const GB = 1024 ** 3;
const primary = (text, fn) => button(text, fn, 'primary');
const choice = (text, fn, glyph) => button(text, fn, 'choice', glyph);
const outside = (text, url) => {
  const link = el('a', '', text);
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  return link;
};
function value(i, label) {
  const text = i.value.trim();
  if (!text) {
    i.focus();
    throw Error('Enter ' + label + '.');
  }
  return text;
}
// The name that a person typed for an account, if it is free.
function newName(i, accounts, old) {
  const name = value(i, 'a name');
  const taken = accounts.some((a) => a.id !== old && a.id.toLowerCase() === name.toLowerCase());
  if (taken) throw Error('Another account already has this name.');
  return name;
}
// Short facts, each beside its name.
function facts(list) {
  const node = el('dl', 'facts');
  for (const [name, fact] of list)
    node.append(el('dt', '', name), el('dd', '', typeof fact === 'number' ? count(fact) : fact));
  return node;
}
const spans = [
  [30, 'Last 30 days'],
  [90, 'Last 90 days'],
  [365, 'Last year'],
  [0, 'Everything'],
];

export function administration({ refresh, stop, accounts, open }) {
  const find = (key) => accounts().find((a) => a.key === key);
  // The person may already have closed the dialog that asked, and be in another one.
  async function done(message, here) {
    if (here()) closeDialog();
    await refresh();
    toast(message);
  }
  async function settings(here) {
    const v = await call('web.status');
    if (!here()) return;
    modal(
      'Settings',
      stack(
        muted(
          bytes(v.free) +
            ' free in private storage. ChatMirror stops before the last ' +
            bytes(v.reserve) +
            '.',
        ),
        choice('Access for other programs', (still) => profiles({ accounts, done }, still), 'group'),
        el('h3', '', 'This page'),
        muted(
          'It opens at ' +
            v.host +
            ':' +
            v.port +
            ', without a login of its own. Whoever reaches this address can read, send and manage everything.',
        ),
        button(
          'Turn off this page',
          () =>
            confirmAction(
              'Turn off web access?',
              muted(
                'This page closes for everyone and messages keep being saved. Turn it on again in the terminal.',
              ),
              'Turn off',
              async () => {
                await call('web.stop');
                stop();
              },
            ),
          'danger-outline',
          'power',
        ),
      ),
    );
  }

  function add() {
    const kinds = {
      whatsapp: 'Links like WhatsApp Web, with an unofficial client. WhatsApp may restrict the account.',
      telegram: 'Needs your own Telegram API credentials.',
      email: 'Copies an inbox and marks nothing as read. It never sends.',
    };
    modal(
      'Add account',
      stack(
        ...Object.entries(kinds).map(([provider, about]) => {
          const b = button('', () => name(provider), 'choice kind');
          b.append(
            providerIcon(provider),
            el('span', 'identity', el('strong', '', titleCase(provider)), el('span', 'muted', about)),
          );
          return b;
        }),
      ),
    );
  }
  function name(provider) {
    const used = new Set(accounts().map((a) => a.id.toLowerCase()));
    let free = provider;
    for (let n = 2; used.has(free); n++) free = provider + '-' + n;
    const alias = input('text', '', free);
    const days = select(spans, provider === 'email' ? 0 : 30);
    modal(
      'Add ' + titleCase(provider),
      stack(
        field('Name', alias),
        muted('Letters, digits, - and _. The folder of its files has this name too.'),
        field('Messages to bring', days),
        muted('You can ask for older ones later.'),
        row(
          space(),
          primary('Continue', async (here) => {
            const account = newName(alias, accounts());
            await call('accounts.add', { account, provider, days: Number(days.value) });
            if (!here()) return refresh();
            closeDialog();
            const free = stay();
            await refresh();
            if (free()) await pair({ id: account, key: account, provider });
          }),
        ),
      ),
      { over: true },
    );
    alias.select();
  }

  // What was typed comes back after a failure, except secrets.
  const typed = new Map();
  async function begin(a, data) {
    const here = stay();
    const { id } = await call('pair.begin', { account: a.key, ...data });
    if (here()) watchPair(a, id);
    else await call('pair.cancel', { id });
  }
  function pair(a, byNumber = false) {
    const old = typed.get(a.id) ?? {};
    const phone = input('tel', '+country and number', old.phone);
    if (a.provider === 'whatsapp') {
      if (!byNumber) return begin(a, {});
      return modal(
        'Sign in to ' + a.id,
        stack(
          field('Phone number', phone),
          muted('WhatsApp then asks for a code on this phone.'),
          row(
            space(),
            primary('Get a code', async () => {
              const number = value(phone, 'the phone number');
              typed.set(a.id, { phone: number });
              await begin(a, { phone: number });
            }),
          ),
        ),
      );
    }
    if (a.provider === 'email') {
      const server = input('text', 'imap.example.com', old.server),
        user = input('text', 'Usually the full address', old.user),
        password = input('password');
      return modal(
        'Sign in to ' + a.id,
        stack(
          field('IMAP server', server),
          field('User', user),
          field('Password', password),
          muted('Some providers need an app password.'),
          row(
            space(),
            primary('Connect', async () => {
              const data = {
                server: value(server, 'the server'),
                user: value(user, 'the user'),
                password: value(password, 'the password'),
              };
              typed.set(a.id, { server: data.server, user: data.user });
              await begin(a, data);
            }),
          ),
        ),
      );
    }
    const id = input('text', '', old.apiId),
      hash = input('password');
    id.inputMode = 'numeric';
    modal(
      'Sign in to ' + a.id,
      stack(
        el(
          'p',
          'muted',
          'Create the API ID and hash once at ',
          outside('my.telegram.org', 'https://my.telegram.org/apps'),
          ', in API development tools.',
        ),
        field('API ID', id),
        field('API hash', hash),
        field('Phone number', phone),
        muted('Telegram then sends a code to your other devices.'),
        row(
          space(),
          primary('Continue', async () => {
            const apiId = Number(value(id, 'the API ID'));
            if (!Number.isSafeInteger(apiId) || apiId <= 0) throw Error('The API ID only has digits.');
            const data = {
              apiId,
              apiHash: value(hash, 'the API hash'),
              phone: value(phone, 'the phone number'),
            };
            typed.set(a.id, { apiId, phone: data.phone });
            await begin(a, data);
          }),
        ),
      ),
    );
  }
  function watchPair(a, id) {
    let timer,
      latest = '',
      closed = false;
    const area = stack(muted('Contacting ' + titleCase(a.provider) + '…'));
    const again = primary('Try again', () => pair(a)),
      other = button('Use the phone number instead', () => pair(a, true), 'text-btn'),
      lost = muted('Connection lost. Trying again…');
    again.hidden = other.hidden = lost.hidden = true;
    modal('Sign in to ' + a.id, stack(area, lost, row(other, space(), again)), {
      onClose: () => {
        closed = true;
        clearTimeout(timer);
        void call('pair.cancel', { id })
          .catch(() => {})
          .finally(refresh);
      },
    });
    async function poll() {
      try {
        const step = await call('pair.poll', { id });
        if (closed) return;
        lost.hidden = true;
        if (step.state === 'connected') {
          await done('Connected. Earlier messages come in the background.', () => !closed);
          return;
        }
        if (step.state === 'error') throw Object.assign(Error(step.text), { final: true });
        if (step.state === 'question') {
          const answer = input('password');
          answer.autocomplete = 'one-time-code';
          const submit = primary('Continue', async () => {
            const { value } = answer;
            if (!value) throw Error('Enter the answer.');
            area.replaceChildren(muted('Waiting for confirmation…'));
            try {
              await call('pair.answer', { id, nonce: step.nonce, value });
            } finally {
              // Even without an answer, the service knows whether this one arrived.
              if (!closed) void poll();
            }
          });
          submit.type = 'submit';
          area.replaceChildren(...(step.note ? [hint(step.note)] : []), field(step.text, answer), submit);
          answer.focus();
          return;
        }
        if (step.state === 'qr' && latest !== JSON.stringify(step.matrix)) {
          latest = JSON.stringify(step.matrix);
          area.replaceChildren(
            muted('On the phone, open WhatsApp, Linked devices, Link a device, and point it at this code.'),
            drawQr(step.matrix),
          );
          other.hidden = false;
        }
        if (step.state === 'code' && latest !== step.text) {
          latest = step.text;
          area.replaceChildren(
            muted('On the phone, open WhatsApp, Linked devices, Link with phone number, and type this code.'),
            el('strong', 'code', step.text),
          );
        }
        timer = setTimeout(poll, 1000);
      } catch (e) {
        if (closed) return;
        if (e.rejected || e.final) {
          area.replaceChildren(hint(e.message));
          other.hidden = true;
          again.hidden = false;
          again.focus();
          return;
        }
        // The tunnel dropped for a moment. The pairing goes on without this page.
        lost.hidden = false;
        timer = setTimeout(poll, 2000);
      }
    }
    void poll();
  }
  function drawQr(matrix) {
    const qr = el('canvas', 'qr');
    qr.width = qr.height = (matrix.length + 8) * 6;
    const c = qr.getContext('2d');
    c.fillStyle = '#fff';
    c.fillRect(0, 0, qr.width, qr.height);
    c.fillStyle = '#000';
    matrix.forEach((line, y) =>
      line.forEach((on, x) => {
        if (on) c.fillRect(24 + x * 6, 24 + y * 6, 6, 6);
      }),
    );
    qr.setAttribute('role', 'img');
    qr.setAttribute('aria-label', 'QR code');
    return qr;
  }

  // The way out of a state, from the card or from Manage.
  async function act(kind, key, here) {
    if (kind === 'login') return pair(find(key));
    await call('sync.resume', { account: key });
    await done(kind === 'resume' ? 'Resumed.' : 'Trying again now.', here);
  }
  // It goes on telling what happens while it is open.
  let update;
  function account(key) {
    const { id, quota } = find(key) ?? {};
    if (quota === undefined) return;
    const args = { account: key };
    const sync = (op, extra, message) => async (here) => {
      await call('sync.' + op, { ...args, ...extra });
      await done(message, here);
    };
    const limit = input('text', 'No limit', quota ? String(Number((quota / GB).toFixed(2))) : '');
    limit.inputMode = 'decimal';
    const saveLimit = button('Save', async (here) => {
      const typed = limit.value.trim();
      if (typed && !/^\d+([.,]\d{1,2})?$/.test(typed))
        throw Error('Enter a number of GB, such as 20 or 1.5, or leave it empty.');
      const gb = Number(typed.replace(',', '.'));
      await call('accounts.configure', { ...args, quota: Math.round(gb * GB) });
      await done(gb ? 'Limit saved.' : 'Limit removed.', here);
    });
    limit.onkeydown = (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      saveLimit.click();
    };
    const older = (farther) => {
      const days = select(farther);
      const bring = (here) =>
        sync('history', { days: Number(days.value) }, 'Older messages are on their way.')(here);
      return row(field('Bring older messages', days), button('Bring', bring));
    };
    const retryFailed = async (here) => {
      const { requested } = await call('attachments.retry', args);
      await done(plural(requested, 'file') + ' asked for again.', here);
    };
    const title = (text, on = true) => [text, on, () => el('h3', '', text)];
    const body = stack();
    const draw = () => {
      const a = find(key);
      // It is gone, or has another name now.
      if (a?.id !== id) return closeDialog();
      const state = describe(a),
        active = !['offline', 'files only', 'login required', 'login requested'].includes(a.status),
        connected = a.status === 'connected';
      const since = active ? (a.since === 'all' ? ', from all dates' : ' since ' + date(a.since)) : '',
        messages = plural(a.messages, 'message') + since;
      const farther = (a.since === 'all' ? [] : spans).filter(
        ([days]) => !days || Date.now() - days * 86400000 < Date.parse(a.since) - 86400000,
      );
      const files = [
        ['Used', bytes(a.size)],
        ['To download', downloading(a)],
        ['Waiting for space', a.waitingForSpace],
        ['Waiting for the phone', a.waitingForPhone],
        ['Failed', a.failed],
        ['No longer available', a.gone],
        ['Left out by choice', a.skipped],
      ].filter(([, fact]) => fact);
      pieces(body, [
        [
          'state',
          [state.text, a.status],
          () => row(providerIcon(a.provider), el('div', 'identity', el('span', '', state.text)), badge(a)),
        ],
        ['issue', a.issue || undefined, () => hint(a.issue)],
        [
          'act',
          state.act,
          () =>
            row(
              space(),
              button(acts[state.act], (here) => act(state.act, key, here), 'primary'),
            ),
        ],
        title('Messages'),
        ['messages', messages, () => muted(messages)],
        ['older', connected && farther.length > 0 && farther, () => older(farther)],
        title('Files and space'),
        ['files', files, () => facts(files)],
        [
          'phone',
          a.waitingForPhone > 0,
          () =>
            muted(
              'The ones that wait for the phone come a few per minute, while it is online. Keep it on Wi-Fi, because it sends them over its own connection.',
            ),
        ],
        [
          'gone',
          a.gone > 0 && a.provider === 'whatsapp',
          () =>
            muted(
              'WhatsApp keeps files for some weeks. The ones that are no longer available may still open on the phone.',
            ),
        ],
        ['failed', a.failed > 0 && connected, () => button('Try the failed files again', retryFailed)],
        ['limit', 1, () => row(field('Space limit in GB', limit), saveLimit)],
        [
          'about the limit',
          1,
          () => muted('Empty means no limit. Close to the limit, files wait and messages go on.'),
        ],
        [
          'keep',
          a.provider !== 'email' && a.status !== 'files only',
          () => choice('What to keep', () => whatToKeep(a), 'storage'),
        ],
        title('Synchronization', connected),
        [
          'sync',
          connected,
          () =>
            row(
              button('Pause', sync('pause', {}, 'Paused. New messages wait until you resume.')),
              button('Sync now', sync('resume', {}, 'Synchronizing.')),
            ),
        ],
        title('Advanced'),
        // The server or the password may be others now.
        [
          'login',
          state.act === 'retry' && a.status !== 'folder missing',
          () =>
            choice(
              a.provider === 'email' ? 'Change the server or the password' : 'Sign in again',
              () => pair(a),
              'user',
            ),
        ],
        ['rename', 1, () => choice('Rename', () => rename(a), 'edit')],
        [
          'cleanup',
          a.status !== 'files only',
          () => choice('Delete old messages or files', () => cleanup(a), 'trash'),
        ],
        ['remove', a.status !== 'files only', () => choice('Remove account', () => remove(a), 'power')],
      ]);
    };
    draw();
    modal(id, body, {
      quiet: true,
      onClose: () => {
        update = undefined;
      },
    });
    update = draw;
  }
  function rename(a) {
    const alias = input('text', '', a.id);
    modal(
      'Rename ' + a.id,
      stack(
        field('New name', alias),
        row(
          space(),
          primary('Continue', async (here) => {
            const args = { account: a.key, newAlias: newName(alias, accounts(), a.id) };
            const v = await call('accounts.rename', args);
            if (!here()) return;
            confirmAction(
              'Rename account?',
              stack(
                el('strong', '', a.id + ' → ' + v.newAlias),
                muted(v.moveDefault ? 'Its folder gets the new name too.' : 'Its folder stays where it is.'),
                muted('Access for other programs follows the new name. The account connects again.'),
                v.interruptHistory && hint('The import of earlier messages stops and starts again.'),
              ),
              'Rename',
              async (still) => {
                const result = await call('accounts.rename', { ...args, confirmation: v.confirmation });
                await done(
                  result.reconnect === 'pending' ? 'Renamed. Connecting again.' : 'Account renamed.',
                  still,
                );
              },
              false,
            );
          }),
        ),
      ),
      { over: true },
    );
    alias.select();
  }
  function cleanup(a) {
    let chat;
    const only = choice('All chats', () =>
      pickChat(a.key, (found) => {
        chat = found;
        only.textContent = found?.label ?? 'All chats';
      }),
    );
    const day = input('date'),
      until = field('Before this date (UTC)', day);
    const age = select(
      [
        ['30d', '30 days ago'],
        ['90d', '90 days ago'],
        ['1y', 'One year ago'],
        ['date', 'Another date…'],
      ],
      '90d',
    );
    until.hidden = true;
    age.onchange = () => {
      until.hidden = age.value !== 'date';
    };
    const part = select(
      [
        ['media', 'Files only'],
        ['text', 'Text and reactions only'],
        ['all', 'Messages and files'],
      ],
      'media',
    );
    modal(
      'Delete old content',
      stack(
        muted('It only deletes what is saved here. ' + titleCase(a.provider) + ' keeps its own messages.'),
        el('div', 'field', el('span', '', 'From'), only),
        field('Older than', age),
        until,
        field('What to delete', part),
        row(
          space(),
          primary('Continue', async (here) => {
            const args = { account: a.key, chat: chat?.id };
            const [v] = await call('cleanup.preview', {
              ...args,
              olderThan: age.value === 'date' ? value(day, 'a date') : age.value,
              part: part.value,
            });
            if (!here()) return;
            if (!v.confirmation) throw Error('Nothing that old was found.');
            confirmAction(
              'Delete from this archive?',
              stack(
                hint('This cannot be undone.'),
                muted(
                  a.id + ' · ' + (chat?.label ?? 'All chats') + ' · ' + part.selectedOptions[0].textContent,
                ),
                muted('Before ' + when(v.before)),
                el(
                  'strong',
                  '',
                  plural(v.messages, 'message') +
                    ' · ' +
                    plural(v.attachments, 'file') +
                    ' · about ' +
                    bytes(v.estimatedBytes),
                ),
              ),
              'Delete',
              async (still) => {
                await call('cleanup.confirm', { ...args, confirmation: v.confirmation });
                await done('Deleted from this archive.', still);
              },
            );
          }),
        ),
      ),
      { over: true },
    );
  }
  function remove(a) {
    const keep = select(
      [
        ['offline', 'Keep messages and files here'],
        ['files', 'Keep only the files on disk'],
      ],
      'offline',
    );
    const confirm = input('text', a.id);
    modal(
      'Remove account',
      stack(
        hint(
          'It disconnects ' +
            a.id +
            ' and deletes its saved login. Nothing is deleted at ' +
            titleCase(a.provider) +
            '.',
        ),
        field('What stays here', keep),
        field('Type ' + a.id + ' to confirm', confirm),
        row(
          space(),
          button('Cancel', back, 'cancel'),
          button(
            'Remove account',
            async (here) => {
              if (confirm.value.trim() !== a.id) throw Error('The name does not match.');
              const result = await call('accounts.remove', {
                account: a.key,
                keep: keep.value,
                confirm: a.id,
              });
              await done(result.notice || 'Account removed.', here);
            },
            'danger',
          ),
        ),
      ),
      { over: true },
    );
  }
  return { settings, account, add, act, open, update: () => update?.() };
}
