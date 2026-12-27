import {
  el,
  button,
  call,
  closeDialog,
  modal,
  row,
  stack,
  space,
  toast,
  muted,
  bytes,
  count,
  status,
  hint,
  input,
  select,
  field,
  titleCase,
  checkBox,
  confirmAction,
  when,
  providerIcon,
} from './ui.js';
import { follow } from './outbox.js';

const MiB = 1024 ** 2;
const primary = (text, fn) => button(text, fn, 'primary');
const setting = (text, fn, glyph) => button(text, fn, 'choice', glyph);
function number(i, max = Number.MAX_SAFE_INTEGER) {
  const n = i.valueAsNumber;
  if (!Number.isSafeInteger(n) || n < 0 || n > max)
    throw Error('Enter a non-negative whole number within the allowed range.');
  return n;
}
function value(i, label) {
  const text = i.value.trim();
  if (!text) throw Error('Enter ' + label + '.');
  return text;
}
const list = (s) =>
  s
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);

export function administration({ refresh, stop, accounts }) {
  async function done(message) {
    closeDialog();
    await refresh();
    toast(message);
  }
  async function settings() {
    const v = await call('web.status');
    modal(
      'Settings',
      stack(
        el('h3', '', 'Web interface'),
        row(el('span', 'badge online', 'On'), v.host + ':' + v.port),
        muted(
          'Access is local and has no separate login. Anyone who can reach this port can manage all accounts.',
        ),
        el('h3', '', 'Storage'),
        muted(bytes(v.free) + ' free in private storage · ' + bytes(v.reserve) + ' reserved'),
        setting('Access profiles', profiles, 'group'),
        button(
          'Turn off web interface',
          () =>
            confirmAction(
              'Turn off web access?',
              muted(
                'This closes web access for everyone. Synchronization continues. Turn it back on from the owner terminal.',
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
  async function profiles() {
    const items = await call('profiles.list');
    modal(
      'Access profiles',
      stack(
        muted(
          'These permissions apply to remote ChatMirror clients. The local web interface has owner access.',
        ),
        ...items.map((p) => setting(p.name + ' · ' + p.permissions.join(', '), () => editProfile(p), 'user')),
        primary('Add profile', () => editProfile()),
      ),
    );
  }
  function editProfile(old) {
    const name = input('text', 'Profile name', old?.name);
    name.disabled = !!old;
    const aliases = input('text', 'account-a, account-b', old?.accounts.join(', '));
    const restrictions = el('textarea');
    restrictions.rows = 3;
    restrictions.placeholder = 'account-a: chat-id, another-id';
    restrictions.value = Object.entries(old?.chats || {})
      .map(([k, v]) => k + ': ' + v.join(', '))
      .join('\n');
    const checks = ['read', 'download', 'send', 'sync', 'manage', 'cleanup'].map((k) => [
      k,
      ...checkBox(titleCase(k), (old?.permissions || ['read']).includes(k)),
    ]);
    const save = () => {
      const data = {
        name: value(name, 'a name'),
        accounts: list(value(aliases, 'account aliases')),
        chats: Object.create(null),
        permissions: checks.filter(([, i]) => i.checked).map(([k]) => k),
        revision: old?.revision || '',
      };
      if (!data.permissions.length) throw Error('Choose at least one permission.');
      for (const line of restrictions.value.split('\n').filter((l) => l.trim())) {
        const i = line.indexOf(':'),
          id = line.slice(0, i).trim(),
          chats = list(line.slice(i + 1));
        if (i < 1 || !chats.length || Object.hasOwn(data.chats, id))
          throw Error('Use one line per account with at least one chat ID.');
        data.chats[id] = chats;
      }
      const summary = stack(
        muted(data.name + ' · ' + data.permissions.join(', ')),
        muted('Accounts · ' + data.accounts.join(', ')),
        muted(restrictions.value.trim() || 'All chats in the selected accounts.'),
      );
      confirmAction(
        'Save access profile?',
        summary,
        'Save profile',
        async () => {
          await call('profiles.save', data);
          await done('Profile saved.');
        },
        false,
        show,
      );
    };
    const form = stack(
      field('Name', name),
      field('Accounts, comma separated', aliases),
      muted('An asterisk (*) includes future accounts.'),
      field('Chat restrictions, one account per line', restrictions),
      muted('Accounts omitted here allow all their chats.'),
      el('div', 'checks', ...checks.map((x) => x[2])),
      row(
        old &&
          button(
            'Revoke',
            () =>
              confirmAction(
                'Revoke ' + old.name + '?',
                muted('This removes the application profile. Review the corresponding SSH key separately.'),
                'Revoke profile',
                async () => {
                  await call('profiles.drop', old);
                  await done('Profile revoked.');
                },
                true,
                show,
              ),
            'danger-outline',
          ),
        space(),
        primary('Review access', save),
      ),
    );
    // Going back finds everything as it was typed.
    const show = () => modal(old ? 'Edit profile' : 'New profile', form);
    show();
  }
  function add() {
    const provider = select(
      [
        ['whatsapp', 'WhatsApp'],
        ['telegram', 'Telegram'],
        ['email', 'Email'],
      ],
      'whatsapp',
    );
    const alias = input('text', 'e.g. work-wa');
    const days = input('number', '', 30),
      quota = input('number', '', 0);
    const info = muted('');
    provider.onchange = () => {
      info.textContent = {
        whatsapp: 'This unofficial client may lead to account restrictions.',
        telegram: 'Use authorized content and your own Telegram API credentials.',
        email: 'Mirrors the inbox over IMAP without marking anything as read. This account never sends.',
      }[provider.value];
      // An inbox is expected whole. Chats start with a month.
      days.value = provider.value === 'email' ? 0 : 30;
    };
    provider.onchange();
    modal(
      'Add account',
      stack(
        field('Provider', provider),
        info,
        field('Account alias', alias),
        row(field('History in days', days), field('Quota in MiB', quota)),
        muted(
          'Zero requests all available history or removes the account quota. Files use the default provider folder.',
        ),
        primary('Continue to pairing', async () => {
          const a = {
            provider: provider.value,
            account: value(alias, 'an alias'),
            days: number(days, 100000),
            quota: number(quota) * MiB,
          };
          await call('accounts.add', a);
          await refresh();
          pair({ id: a.account, provider: a.provider });
        }),
      ),
    );
  }
  // What was typed comes back after a failure, except secrets.
  const typed = new Map();
  function login(a) {
    const old = typed.get(a.id) ?? {};
    const server = input('text', 'imap.example.com', old.server),
      user = input('text', 'Usually the full address', old.user),
      password = input('password');
    modal(
      'Connect Email',
      stack(
        muted(a.id),
        field('IMAP server', server),
        field('User', user),
        field('Password', password),
        muted('Some providers need an app password.'),
        primary('Connect', async () => {
          const data = {
            account: a.id,
            server: value(server, 'the server'),
            user: value(user, 'the user'),
            password: password.value,
          };
          typed.set(a.id, { server: data.server, user: data.user });
          const { id } = await call('pair.begin', data);
          watchPair(a, id);
        }),
      ),
    );
  }
  function pair(a) {
    if (a.provider === 'email') return login(a);
    const old = typed.get(a.id) ?? {};
    const phone = input('tel', '+country and number', old.phone);
    const id = input('number', '', old.apiId),
      hash = input('password');
    const telegram = a.provider === 'telegram';
    modal(
      'Connect ' + titleCase(a.provider),
      stack(
        muted(a.id),
        telegram && field('API ID', id),
        telegram && field('API hash', hash),
        field(telegram ? 'Phone number' : 'Phone number (optional)', phone),
        muted(
          telegram
            ? 'Telegram may request a login code and a two-step password.'
            : 'Leave blank for QR pairing or supply a phone number to request a pairing code.',
        ),
        primary('Start pairing', async () => {
          const data = { account: a.id, phone: phone.value.trim() || undefined };
          if (telegram) {
            data.apiId = number(id);
            data.apiHash = value(hash, 'your API hash');
          }
          typed.set(a.id, { phone: data.phone, apiId: data.apiId });
          const { id: ticket } = await call('pair.begin', data);
          watchPair(a, ticket);
        }),
      ),
    );
  }
  function watchPair(a, id) {
    let timer,
      latest = '',
      closed = false;
    const area = stack(muted('Contacting provider…'));
    const again = primary('Try again', () => pair(a));
    const lost = muted('Connection lost. Trying again…');
    again.hidden = lost.hidden = true;
    modal('Connect ' + a.id, stack(area, lost, row(button('Cancel', closeDialog), space(), again)), () => {
      closed = true;
      clearTimeout(timer);
      void call('pair.cancel', { id })
        .catch(() => {})
        .finally(refresh);
    });
    async function poll() {
      try {
        const step = await call('pair.poll', { id });
        if (closed) return;
        lost.hidden = true;
        if (step.state === 'connected') {
          await done('Connected. History will sync in the background.');
          return;
        }
        if (step.state === 'error') throw Object.assign(Error(step.text), { final: true });
        if (step.state === 'question') {
          const answer = input('password');
          const submit = primary('Continue', async () => {
            const { value } = answer;
            if (!value) throw Error('Enter a response.');
            area.replaceChildren(muted('Waiting for confirmation…'));
            try {
              await call('pair.answer', { id, nonce: step.nonce, value });
            } finally {
              // Even without an answer, the service knows whether this one arrived.
              if (!closed) void poll();
            }
          });
          area.replaceChildren(...(step.note ? [hint(step.note)] : []), field(step.text, answer), submit);
          answer.focus();
          return;
        }
        if (step.state === 'qr' && latest !== JSON.stringify(step.matrix)) {
          latest = JSON.stringify(step.matrix);
          const qr = el('canvas', 'qr');
          qr.width = qr.height = (step.matrix.length + 8) * 6;
          const c = qr.getContext('2d');
          c.fillStyle = '#fff';
          c.fillRect(0, 0, qr.width, qr.height);
          c.fillStyle = '#000';
          step.matrix.forEach((line, y) =>
            line.forEach((on, x) => {
              if (on) c.fillRect(24 + x * 6, 24 + y * 6, 6, 6);
            }),
          );
          area.replaceChildren(
            muted('In WhatsApp, choose Linked devices → Link a device and scan this QR code.'),
            qr,
          );
        }
        if (step.state === 'code')
          area.replaceChildren(muted('Enter this code on your phone.'), el('strong', 'code', step.text));
        timer = setTimeout(poll, 1000);
      } catch (e) {
        if (closed) return;
        if (e.rejected || e.final) {
          area.replaceChildren(hint(e.message));
          again.hidden = false;
          return;
        }
        // The tunnel dropped for a moment. The pairing goes on without this page.
        lost.hidden = false;
        timer = setTimeout(poll, 2000);
      }
    }
    void poll();
  }
  function rename(a) {
    const alias = input('text', 'New alias');
    modal(
      'Rename account',
      stack(
        muted(a.id),
        field('New alias', alias),
        primary('Preview rename', async () => {
          const args = { account: a.id, newAlias: value(alias, 'a new alias') };
          const v = await call('accounts.rename', args);
          confirmAction(
            'Rename account?',
            stack(
              el('strong', '', a.id + ' → ' + v.newAlias),
              muted(
                v.moveDefault
                  ? 'Move the mirror and saved login.'
                  : 'Keep the custom mirror directory and move the login.',
              ),
              muted('Access scopes will follow this alias. A running account will reconnect.'),
              v.interruptHistory && hint('History import will be interrupted and restarted.'),
            ),
            'Rename',
            async () => {
              const result = await call('accounts.rename', { ...args, confirmation: v.confirmation });
              follow(a.id, { alias: v.newAlias });
              await done(
                result.reconnect === 'pending' ? 'Renamed. Reconnection requested.' : 'Account renamed.',
              );
            },
            false,
          );
        }),
      ),
    );
  }
  function cleanup(a) {
    const chat = input('text', 'All chats');
    const age = input('text', '30d or YYYY-MM-DD', '30d');
    const part = select(
      [
        ['media', 'Media only'],
        ['text', 'Text and reactions'],
        ['all', 'All content'],
      ],
      'media',
    );
    modal(
      'Clean local archive',
      stack(
        muted(a.id),
        field('Chat ID (optional)', chat),
        field('Older than (UTC)', age),
        field('Remove', part),
        primary('Preview cleanup', async () => {
          const args = { account: a.id, chat: chat.value.trim() || undefined };
          const [v] = await call('cleanup.preview', {
            ...args,
            olderThan: value(age, 'a cutoff'),
            part: part.value,
          });
          if (!v.confirmation) {
            toast('No matching messages.', true);
            return;
          }
          confirmAction(
            'Delete local content?',
            stack(
              hint('This cannot be undone. Provider history stays intact.'),
              muted(a.id + ' · ' + (args.chat || 'All chats') + ' · ' + part.selectedOptions[0].textContent),
              muted('Before ' + when(v.before)),
              el(
                'strong',
                '',
                count(v.messages) +
                  ' messages · ' +
                  count(v.attachments) +
                  ' files · ~' +
                  bytes(v.estimatedBytes),
              ),
            ),
            'Delete locally',
            async () => {
              await call('cleanup.confirm', { ...args, confirmation: v.confirmation });
              await done('Local cleanup complete.');
            },
          );
        }),
      ),
    );
  }
  function remove(a) {
    const choice = select(
      [
        ['offline', 'Keep searchable archive offline'],
        ['files', 'Keep files only and detach index'],
      ],
      'offline',
    );
    const confirm = input('text', a.id);
    modal(
      'Remove account',
      stack(
        hint(
          'Disconnect and delete the saved login for ' +
            a.id +
            '. Files-only mode drops the search index and receipts.',
        ),
        field('Retention', choice),
        field('Type the alias to confirm', confirm),
        button(
          'Remove account',
          async () => {
            if (confirm.value !== a.id) throw Error('The alias does not match.');
            const result = await call('accounts.remove', {
              account: a.id,
              keep: choice.value,
              confirm: confirm.value,
            });
            await done(result.notice || 'Account removed.');
          },
          'danger',
        ),
      ),
    );
  }
  function account(a) {
    const args = { account: a.id };
    const quota = input('number', '', Math.ceil(a.quota / MiB));
    const days = input('number', '', 0);
    const sync = (mode, heading, detail, extra = {}) =>
      confirmAction(
        heading,
        muted(detail),
        'Continue',
        async () => {
          await call('sync.' + mode, { ...args, ...extra });
          await done('Synchronization updated.');
        },
        false,
      );
    const paused = a.status === 'paused';
    const active = paused || a.status === 'connected';
    modal(
      'Manage account',
      stack(
        row(providerIcon(a.provider), el('strong', '', a.id), space(), status(a)),
        a.issue && hint(a.issue),
        muted(
          count(a.messages) +
            ' messages · ' +
            bytes(a.size) +
            ' used · ' +
            count(a.pending) +
            ' pending · ' +
            count(a.failed) +
            ' failed',
        ),
        !active && setting('Connect account', () => pair(a), 'plus'),
        setting('Rename alias', () => rename(a), 'edit'),
        row(
          field('Quota in MiB (0 for no limit)', quota),
          button('Save quota', async () => {
            await call('accounts.configure', { ...args, quota: number(quota) * MiB });
            await done('Quota updated.');
          }),
        ),
        active && el('h3', '', 'Synchronization'),
        active && muted('History from ' + (a.since === 'all' ? 'all available dates' : when(a.since))),
        active &&
          row(
            !paused &&
              button('Pause', () =>
                sync('pause', 'Pause sync?', 'Keep the saved login and stop synchronization.'),
              ),
            button(paused ? 'Resume' : 'Retry sync', () =>
              sync('resume', 'Resume and retry?', 'Failed media downloads will be queued again.'),
            ),
          ),
        active &&
          row(
            field('History in days (0 for all)', days),
            button('Extend history', () =>
              sync('history', 'Extend history?', 'This also retries failed downloads.', {
                days: number(days, 100000),
              }),
            ),
          ),
        a.status !== 'files only' &&
          row(
            button('Clean archive', () => cleanup(a), 'danger-outline'),
            space(),
            button('Remove account', () => remove(a), 'danger-outline'),
          ),
      ),
    );
  }
  return { settings, account, add };
}
