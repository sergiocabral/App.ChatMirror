import {
  $,
  el,
  button,
  call,
  closeDialog,
  openDialog,
  icon,
  providerIcon,
  titleCase,
  row,
  stack,
  space,
  toast,
  muted,
  bytes,
  count,
  status,
  hint,
  empty,
  modal,
  notify,
} from './ui.js';
import './outbox.js';
import { administration } from './admin.js';
import { conversation } from './chat.js';

const main = document.querySelector('main');
let accounts = [],
  active,
  last = '',
  stopped = false,
  busy = false;
function theme(value) {
  document.documentElement.dataset.theme = value;
  $('theme').replaceChildren(icon(value === 'dark' ? 'sun' : 'moon'));
}
theme(
  localStorage.getItem('theme') || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'),
);
$('theme').onclick = () => {
  const value = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  localStorage.setItem('theme', value);
  theme(value);
};
$('settings').append(icon('settings'));
$('home').prepend(icon('accounts'));
$('chats').prepend(icon('chat'));
function end() {
  stopped = true;
  active?.destroy();
  active = undefined;
  closeDialog();
  main.className = '';
  main.replaceChildren(
    stack(
      el('h1', '', 'Web interface off'),
      muted(
        'Sync is still running. To enable web access, use W in the terminal menu or run chatmirror web start.',
      ),
    ),
  );
  $('topbar').hidden = true;
  $('notice').hidden = true;
}
const admin = administration({ refresh: () => refresh(true), stop: end, accounts: () => accounts });
$('settings').onclick = () => admin.settings().catch((e) => toast(e.message, true));
const card = (a) => {
  const title = el('h2', 'alias', a.id);
  const details = el('div', 'identity', el('span', 'provider-name', titleCase(a.provider)), title);
  const metric = (n, label) => el('div', 'metric', el('strong', '', count(n)), el('span', 'muted', label));
  const metrics = el(
    'div',
    'metrics',
    metric(a.messages, 'Messages'),
    metric(a.pending, 'Pending files'),
    metric(a.failed, 'Failed files'),
  );
  const usage = row(
    icon('storage'),
    el('span', '', bytes(a.size) + ' used'),
    space(),
    el('span', 'muted', a.quota ? bytes(a.quota) + ' quota' : 'No limit'),
  );
  usage.classList.add('usage');
  const history = row(
    icon(a.syncing ? 'sync' : 'clock'),
    a.syncing ? 'Importing history' : a.last ? 'Synced ' + whenShort(a.last) : 'History idle',
  );
  history.classList.add('history');
  const actions = row(
    button('Manage', () => admin.account(a), 'secondary', 'filter'),
    space(),
    button('Open chats', () => open(a.id), 'accent', 'arrow'),
  );
  return el(
    'article',
    'account card',
    row(providerIcon(a.provider), details, status(a)),
    metrics,
    usage,
    history,
    a.issue && hint(a.issue),
    a.folder && muted('Folder: ' + a.folder),
    space(),
    actions,
  );
};
const whenShort = (at) =>
  new Date(at).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
function nav(chats) {
  for (const k of ['home', 'chats'])
    $(k).setAttribute('aria-current', (k === 'chats') === chats ? 'page' : 'false');
}
function overview() {
  nav(false);
  main.className = 'overview';
  const n = accounts.filter((r) => r.status === 'connected').length;
  const heading = el(
    'div',
    'heading',
    el(
      'div',
      '',
      row(el('h1', '', 'Accounts'), el('span', 'total', accounts.length)),
      muted(
        accounts.length
          ? n +
              ' of ' +
              accounts.length +
              ' connected · ' +
              count(accounts.reduce((v, a) => v + a.messages, 0)) +
              ' saved messages'
          : 'Connect WhatsApp, Telegram or an email inbox to start your archive.',
      ),
    ),
    button('Add account', admin.add, 'primary', 'plus'),
  );
  const list = el('section', 'grid', ...accounts.map(card));
  if (!accounts.length)
    list.append(
      el(
        'div',
        'card welcome',
        row(providerIcon('whatsapp'), providerIcon('telegram'), providerIcon('email')),
        el('h2', '', 'Your accounts will appear here'),
        muted('Link your first account to browse messages and manage synchronization.'),
      ),
    );
  main.replaceChildren(heading, list);
}
function home() {
  active?.destroy();
  active = undefined;
  overview();
}
function open(id) {
  closeDialog();
  const a = accounts.find((x) => x.id === id);
  if (!a) {
    home();
    return;
  }
  active?.destroy();
  nav(true);
  main.className = 'workspace';
  active = conversation({
    account: a,
    accounts,
    main,
    open,
    home,
    manage: () => admin.account(accounts.find((x) => x.id === id)),
  });
  active.refresh().catch((e) => toast(e.message, true));
}
// Messages keep leaving after the person moves on to another screen.
document.addEventListener('outbox', ({ detail: e }) => {
  if (stopped || active?.shows(e)) return;
  if (e.state === 'sent') notify('Sent to ' + e.label + '.');
  if (e.state === 'failed') notify('Not sent to ' + e.label + '. ' + e.error, true);
  if (e.state === 'unsure') notify('The message to ' + e.label + ' was not confirmed.', true);
});
$('home').onclick = $('brand').onclick = home;
$('chats').onclick = () => {
  if (active || !accounts.length) return;
  if (accounts.length === 1) return open(accounts[0].id);
  modal(
    'Choose an account',
    stack(...accounts.map((a) => button(a.id, () => open(a.id), 'choice', a.provider))),
  );
};
async function refresh(force = false) {
  if (stopped || (!force && (busy || document.hidden || openDialog()))) return;
  busy = true;
  try {
    const rows = await call('accounts.list');
    if (stopped) return;
    $('connection').className = 'badge online';
    $('connection').textContent = 'Live';
    $('notice').hidden = true;
    accounts = rows;
    const current = accounts.find((a) => a.id === active?.id);
    if (active && current) await active.refresh(current, accounts);
    else if (active || force || JSON.stringify(rows) !== last) home();
    last = JSON.stringify(rows);
  } catch (e) {
    if (stopped) return;
    $('connection').className = 'badge';
    $('connection').textContent = 'Offline';
    $('notice').textContent = e.updated
      ? e.message
      : 'Could not refresh. Check the SSH tunnel and service. Displayed data may be out of date.';
    $('notice').hidden = false;
    if (!last) main.replaceChildren(empty('Waiting for the local service…'));
  } finally {
    busy = false;
  }
}
await refresh(true);
setInterval(() => refresh(), 4000);
document.addEventListener('visibilitychange', () => refresh());
