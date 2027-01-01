import {
  $,
  attempt,
  call,
  closeDialog,
  dialogBack,
  el,
  icon,
  muted,
  notify,
  openDialog,
  settle,
  stack,
  tell,
} from './ui.js';
import { adopt } from './outbox.js';
import { overview } from './accounts.js';
import { activity } from './activity.js';
import { administration } from './admin.js';
import { conversation } from './chat.js';

const main = document.querySelector('main');
let accounts = [],
  cards,
  active,
  change,
  // The rounds without an answer, one after the other.
  misses = 0,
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
$('activity').prepend(icon('clock'));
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
const admin = administration({
  refresh,
  stop: end,
  accounts: () => accounts,
  open: (key) => go({ account: key }),
});
$('settings').onclick = () => attempt(admin.settings);
$('activity').onclick = () => attempt((here) => activity({ accounts: readable, open: read }, here));

// The accounts with something to read. Names change and even go to another account, so everything here goes by
// the key. Before the first login, the key is the name.
const readable = () => accounts.filter((a) => a.status !== 'files only');
const find = (key) => readable().find((a) => a.key === key || a.id === key);

// Each screen has its place in the history of the browser. The address never tells which one.
const narrow = matchMedia('(max-width: 780px)');
const here = () => history.state ?? {};
function show(place) {
  draw(place);
  if (change !== undefined) settle();
}
function draw({ account, chat }) {
  const a = find(account);
  for (const k of ['home', 'chats'])
    $(k).setAttribute('aria-current', (k === 'chats') === !!a ? 'page' : 'false');
  if (!a) {
    active?.destroy();
    active = undefined;
    cards ??= overview({
      main,
      add: admin.add,
      manage: admin.account,
      open: (key) => go({ account: key }),
      act: admin.act,
    });
    cards.show(accounts);
    return;
  }
  cards = undefined;
  if (a.key !== account) history.replaceState({ ...here(), account: a.key }, '');
  localStorage.setItem('account', a.key);
  if (active?.key !== a.key) {
    active?.destroy();
    main.className = 'workspace';
    active = conversation({
      account: a,
      accounts: readable(),
      main,
      home,
      open: (key) => go({ account: key }, true),
      manage: () => admin.account(a.key),
      // On a wide screen the list stays beside the conversation, so both are one screen.
      chosen: ({ id, target, label, kind, keep, last }) =>
        go(
          { account: a.key, chat: { id, target, label, kind, keep, last } },
          !narrow.matches || !!here().chat,
          true,
        ),
      leave: () => (here().depth > 1 ? history.back() : go({ account: a.key }, true)),
    });
  }
  const same = chat && active.chat && (active.chat.id ?? active.chat.target) === (chat.id ?? chat.target);
  if (!same) void attempt(() => (chat ? active.choose(chat, { restored: true }) : active.list()));
}
function go(place, replace = false, shown = false) {
  const { depth = 0 } = here();
  const state = { ...place, depth: replace ? depth : depth + 1 };
  history[replace ? 'replaceState' : 'pushState'](state, '');
  if (!shown) show(state);
}
// A conversation from outside its list.
function read(key, chat) {
  closeDialog();
  const mine = active?.key === key;
  if (!mine || active.chat?.id !== chat.id)
    go({ account: key, chat }, mine && (!narrow.matches || !!here().chat));
}
function home() {
  closeDialog();
  const { depth = 0 } = here();
  if (depth) history.go(-depth);
  else show({});
}
addEventListener('popstate', ({ state }) => {
  if (!dialogBack(state) && !stopped) show(state ?? {});
});
// Messages keep leaving after the person moves on to another screen.
document.addEventListener('outbox', ({ detail: e }) => {
  if (stopped || active?.shows(e)) return;
  if (e.state === 'sent') notify('Sent to ' + e.label + '.');
  if (e.state === 'failed') notify('Not sent to ' + e.label + '. ' + e.error, true);
  if (e.state === 'unsure') notify('The message to ' + e.label + ' was not confirmed.', true);
});
$('home').onclick = $('brand').onclick = home;
$('chats').onclick = () => {
  if (active) {
    // From a conversation on a phone, to the list.
    if (narrow.matches && active.chat) here().depth > 1 ? history.back() : go({ account: active.key }, true);
    return;
  }
  const a = find(localStorage.getItem('account')) ?? readable().find((x) => x.messages) ?? readable()[0];
  if (a) go({ account: a.key });
  else admin.add();
};
async function refresh() {
  if (stopped) return;
  busy = true;
  try {
    const now = await call('overview');
    if (stopped) return;
    $('connection').className = 'badge online';
    tell($('connection'), 'Live');
    const first = change === undefined,
      changed = now.change !== change;
    accounts = now.accounts;
    accounts.forEach(adopt);
    admin.update();
    const current = active && find(active.key);
    if (current && current.key === active.key) await active.refresh(current, readable(), changed);
    // Its account is gone, or has just signed in.
    else if (first || active) {
      // An open question is about the account that is gone.
      if (!current && openDialog()) closeDialog();
      show(here());
    } else cards?.show(accounts);
    change = now.change;
    misses = 0;
    $('notice').hidden = true;
  } catch (e) {
    if (stopped) return;
    // A single lost answer moves nothing on the page. The next round tells.
    if (!e.rejected && !misses++ && change !== undefined) return;
    // A refusal is an answer too.
    if (!e.rejected || e.updated) {
      $('connection').className = 'badge';
      tell($('connection'), 'Offline');
    }
    tell($('notice'), e.rejected ? e.message : 'No answer from ChatMirror. What you see may be out of date.');
    $('notice').hidden = false;
    if (change === undefined) main.replaceChildren(el('p', 'empty', 'Waiting for ChatMirror…'));
  } finally {
    busy = false;
  }
}
await refresh();
const poll = () => {
  if (!busy && !document.hidden) void refresh();
};
setInterval(poll, 3000);
document.addEventListener('visibilitychange', poll);
