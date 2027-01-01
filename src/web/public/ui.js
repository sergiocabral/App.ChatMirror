// All service data goes through text nodes or typed DOM properties.
const paths = {
  plus: 'M12 5v14M5 12h14',
  arrow: 'M4 12h16m-6-6 6 6-6 6',
  back: 'M20 12H4m6-6-6 6 6 6',
  settings:
    'M9 3 9.8 1.8h4.4L15 4l2 .9 2.2-.6 2.4 4-1.6 1.9v3.6l1.6 1.9-2.4 4-2.2-.6-2 .9-.8 2.2H9.8L9 20l-2-.9-2.2.6-2.4-4L4 14v-4L2.4 8.3l2.4-4 2.2.6L9 4Z M16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0',
  moon: 'M20.6 13A9 9 0 0 1 11 3.4 9 9 0 1 0 20.6 13Z',
  sun: 'M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.4 1.4m11.2 11.2L19 19m0-14-1.4 1.4M6.4 17.6 5 19',
  warning: 'M12 9v4m0 3h.01M10.3 4.1 2.4 18q-1 2 1.6 2h16q2.6 0 1.6-2L13.7 4.1q-1.7-3-3.4 0Z',
  sync: 'M20 4v6h-6M4 20v-6h6M4 9a8 8 0 0 1 15.5-1L20 10M4 14l.6 2A8 8 0 0 0 20 15',
  clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l3 2',
  chat: 'M5 4h14q2 0 2 2v10q0 2-2 2H9l-6 3V6q0-2 2-2ZM8 9h8m-8 4h5',
  accounts: 'M3 4h7v7H3zm11 0h7v7h-7zM3 15h7v6H3zm11 0h7v6h-7z',
  close: 'm6 6 12 12M18 6 6 18',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0m-2 5 6 6',
  edit: 'm4 15 12-12 5 5L9 20l-6 1zM13 6l5 5',
  attach: 'm21 11-9 9a6 6 0 0 1-8.5-8.5L13 2a4 4 0 0 1 5.7 5.7l-9 9a2 2 0 1 1-2.8-2.8L15 6',
  send: 'M3 3l19 9-19 9 4-9zM7 12h15',
  reply: 'M9 6l-7 6 7 6v-4c6 0 10 1 13 6-1-8-5-11-13-11z',
  smile: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M8 14q4 4.5 8 0M9 9.5h.01M15 9.5h.01',
  download: 'M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4',
  file: 'M5 3h9l5 5v13H5ZM14 3v6h5M9 13h6m-6 4h4',
  filter: 'M3 7h5m4 0h9M3 17h8m4 0h6M8 5h4v4H8zm3 10h4v4h-4z',
  check: 'M4 12l5 5L20 6',
  power: 'M12 2v10M6 5a9 9 0 1 0 12 0',
  storage: 'M3 7a9 4 0 1 0 18 0 9 4 0 1 0-18 0v10a9 4 0 0 0 18 0V7M3 12a9 4 0 0 0 18 0',
  group: 'M14 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0M2 20q1-6 8-6t8 6M17 5a3 3 0 0 1 0 6m1 4q4 1 4 5',
  user: 'M16 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0M4 20q1-6 8-6t8 6',
  whatsapp:
    'M4 20l1.2-4A9.1 9.1 0 1 1 8 19Z M8.6 7.6q-1.3 1.2-.2 3.5t3.4 3.8q2.8 1.6 4.2.3l.4-1.3-2.6-1.2-1 1a8 8 0 0 1-3-3l.9-1-1-2.3z',
  telegram: 'M21 4 3 11l6 2 9-6-7.5 7 .2 4.7L14 16l4.5 3Z',
  email: 'M3 5h18v14H3ZM3 7l9 6 9-6',
  play: 'M7 4v16l13-8Z',
  folder: 'M3 6q0-1 1-1h5l2 3h9q1 0 1 1v9q0 1-1 1H4q-1 0-1-1Z',
  trash: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13m-8 4v5m4-5v5',
  open: 'm6 9 6 6 6-6',
};
export const $ = (id) => document.getElementById(id);
export function el(tag, cls, ...children) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  node.append(...children.filter((c) => c !== undefined && c !== null && c !== false));
  return node;
}
export function icon(key) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('icon');
  const path = document.createElementNS(svg.namespaceURI, 'path');
  path.setAttribute('d', paths[key]);
  svg.append(path);
  return svg;
}
// Put these nodes in place and leave alone the ones that already are, so that an open photo, a sound or a
// selection survives an update.
export function arrange(parent, nodes) {
  const keep = new Set(nodes);
  for (const node of [...parent.childNodes]) if (!keep.has(node)) node.remove();
  let next = parent.firstChild;
  for (const node of nodes)
    if (node === next) next = next.nextSibling;
    else parent.insertBefore(node, next);
}
// Show this list of [name, content, make] and make again only what has new content. The function receives the
// node it made before, to change it instead of replacing it.
const made = new WeakMap();
export function pieces(parent, list) {
  const old = made.get(parent),
    now = new Map(),
    focused = document.activeElement;
  for (const [name, content, make] of list) {
    if (content === undefined || content === false) continue;
    const value = JSON.stringify(content),
      known = old?.get(name);
    now.set(name, known?.value === value ? known : { value, node: make(known?.node) });
  }
  made.set(parent, now);
  arrange(
    parent,
    [...now.values()].map((p) => p.node),
  );
  if (focused !== document.activeElement) refocus(focused, old, now);
  return parent;
}
// The keyboard goes on from the same place when what had the focus moved or was made again.
function refocus(focused, old, now) {
  const name = [...old.keys()].find((key) => old.get(key).node.contains(focused)),
    before = old.get(name)?.node,
    node = now.get(name)?.node;
  if (!node) return;
  const words = (n) => n.ariaLabel ?? n.textContent;
  const same =
    before === focused || node.contains(focused)
      ? undefined
      : [...node.querySelectorAll('button')].find((n) => words(n) === words(focused));
  (node.contains(focused) ? focused : (same ?? node)).focus({ preventScroll: true });
}
export const titleCase = (s) =>
  s === 'whatsapp' ? 'WhatsApp' : s === 'telegram' ? 'Telegram' : s.charAt(0).toUpperCase() + s.slice(1);
export const providerIcon = (p) => el('span', 'provider ' + p, icon(p));
export const count = (n) => n.toLocaleString('en-US');
export function bytes(n) {
  let i = 0;
  while (n >= 1024 && i < 4) {
    n /= 1024;
    i++;
  }
  return Number(n.toFixed(n < 10 ? 1 : 0)) + ' ' + ['B', 'KB', 'MB', 'GB', 'TB'][i];
}
export const plural = (n, one, many = one + 's') => count(n) + ' ' + (n === 1 ? one : many);
export const date = (at) => new Date(at).toLocaleDateString(undefined, { dateStyle: 'medium' });
export const when = (at) =>
  new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
export const row = (...items) => el('div', 'row', ...items);
export const stack = (...items) => el('div', 'stack', ...items);
export const muted = (text) => el('p', 'muted', text);
export const hint = (text) => el('div', 'hint', icon('warning'), el('span', '', text));
export const empty = (text) => el('p', 'empty', text);
// What a short list of names leaves out.
export const others = (shown, total) => [
  'others',
  total > shown && [shown, total],
  () => muted(count(shown) + ' of ' + count(total) + '. Keep typing to find the others.'),
];
export const space = () => el('span', 'spacer');
// A list found by name. `load` gives its lines for `pieces`, and may do something `also` with the last answer.
export function finder(load) {
  const search = input('search', 'Search by name or number'),
    list = el('div', 'chat-list');
  let turn = 0,
    timer;
  async function look() {
    const mine = ++turn;
    const query = search.value.trim();
    const { items, shown, total, also } = await load(query);
    if (mine !== turn) return;
    also?.();
    const none = query ? 'Nobody with this name.' : 'No conversations yet.';
    pieces(list, items.length ? [...items, others(shown, total)] : [['none', none, () => empty(none)]]);
  }
  search.oninput = () => {
    clearTimeout(timer);
    timer = setTimeout(() => attempt(look), 250);
  };
  // Enter confirms the dialog, and this field only looks for names.
  search.onkeydown = (e) => {
    if (e.key === 'Enter') e.preventDefault();
  };
  void attempt(look);
  return { node: stack(field('Search', search), list), look };
}
// Do what a person asked for, and say there what went wrong. After a slow answer the person may be somewhere
// else, so the function also receives a way to know.
export async function attempt(fn, ...args) {
  const here = stay();
  try {
    await fn(here, ...args);
  } catch (e) {
    (here() ? toast : notify)(e.message, true);
  }
}
export function button(label, fn, cls = '', glyph) {
  const b = el('button', cls, glyph && icon(glyph), label);
  b.type = 'button';
  // A disabled button would lose the focus while it works.
  b.onclick = async (e) => {
    if (b.ariaBusy === 'true' || b.ariaDisabled === 'true') return;
    b.ariaBusy = 'true';
    // What failed before says nothing about this try.
    const old = b.closest('dialog')?.querySelector('.error');
    if (old) old.hidden = true;
    await attempt(fn, e);
    b.ariaBusy = 'false';
    settle();
  };
  return b;
}
// What was still being pressed when this button came is not meant for it.
export function calm(b) {
  b.ariaDisabled = 'true';
  setTimeout(() => {
    b.ariaDisabled = 'false';
  }, 500);
  return b;
}
// The keyboard goes on from the same screen when what had the focus is gone.
export function settle() {
  if (document.activeElement === document.body && !dialog.open)
    (document.querySelector('.feed') ?? main).focus({ preventScroll: true });
}
export function tool(label, glyph, fn, cls = '') {
  const b = button('', fn, 'square ' + cls, glyph);
  b.setAttribute('aria-label', label);
  b.title = label;
  return b;
}
export function select(options, value) {
  const node = el('select');
  for (const option of options) {
    const [v, name] = Array.isArray(option) ? option : [option, option];
    const o = el('option', '', name);
    o.value = v;
    node.append(o);
  }
  if (value !== undefined) node.value = value;
  return node;
}
// How a search compares: without accents or capitals, like the service.
export const fold = (s) => s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
// The name of a file cannot hide its ending by turning the direction of the text.
export const bare = (name) => name.replace(/\p{Bidi_Control}/gu, '');
export const field = (text, input) => el('label', 'field', el('span', '', text), input);
export function input(type, placeholder = '', value = '') {
  const i = el('input');
  i.type = type;
  i.placeholder = placeholder;
  i.value = value;
  i.autocomplete = 'off';
  // A phone would begin a name or an address with a capital.
  i.autocapitalize = 'none';
  i.setAttribute('autocorrect', 'off');
  if (type === 'number') {
    i.min = '0';
    i.step = '1';
  }
  return i;
}
export function checkBox(text, on = false) {
  const i = input('checkbox');
  i.checked = on;
  return [i, el('label', 'check', i, text)];
}
// A dialog may open the next one over itself. Going back finds it as it was, with everything typed.
const dialog = document.querySelector('dialog');
export const openDialog = () => dialog.open;
let views = [],
  // The step in the history of the browser where it opened.
  step,
  timeout;
// Whether the person is still in the same place: the same dialog in front, or none, over the same screen.
const main = document.querySelector('main');
export function stay() {
  const view = views.at(-1),
    screen = main.firstChild;
  return () => views.at(-1) === view && main.firstChild === screen;
}
export function closeDialog() {
  const old = views;
  views = [];
  dialog.close();
  dialog.replaceChildren();
  settle();
  for (const view of old) view.onClose?.();
}
function show() {
  const { heading, form, wide, quiet } = views.at(-1);
  dialog.className = wide ? 'wide' : '';
  dialog.replaceChildren(
    el(
      'header',
      'row',
      views.length > 1 && tool('Back', 'back', back),
      heading,
      space(),
      tool('Close', 'close', closeDialog),
    ),
    form,
  );
  if (!dialog.open) {
    // Back closes a dialog, so even the first screen needs a step to come back from.
    if (!history.state) history.pushState({ depth: 0 }, '');
    step = history.state.depth;
    dialog.showModal();
    raise();
  }
  dialog.scrollTop = 0;
  // Enter confirms, so only a safe answer starts with the focus.
  const field = form.querySelector('input:not([type=checkbox], [hidden]), select, textarea');
  const main = form.querySelector('button[type=submit]');
  const safe = main?.classList.contains('danger') ? form.querySelector('.cancel') : main;
  ((!quiet && (field ?? safe)) || heading).focus();
}
export function back() {
  if (views.length < 2) return closeDialog();
  views.pop().onClose?.();
  show();
}
export function modal(title, body, { over = false, wide = false, quiet = false, onClose } = {}) {
  if (!over) closeDialog();
  const heading = el('h2', '', title);
  heading.id = 'dialog-title';
  heading.tabIndex = -1;
  const error = el('p', 'error');
  error.setAttribute('role', 'alert');
  error.hidden = true;
  const form = el('form', 'stack', body, error);
  form.noValidate = true;
  form.onsubmit = (e) => e.preventDefault();
  const main = form.querySelector('button.primary, button.danger');
  if (main) main.type = 'submit';
  views.push({ heading, form, wide, quiet, onClose });
  show();
}
dialog.oncancel = (e) => {
  e.preventDefault();
  back();
};
// The browser may also close it without asking.
dialog.onclose = () => dialog.open || closeDialog();
// Nor does a key that never came up answer anything.
dialog.onkeydown = (e) => {
  if (e.repeat && e.key === 'Enter') e.preventDefault();
};
// The Back button of the browser also goes back one dialog at a time. The step that it took is undone.
export function dialogBack(state) {
  if (!dialog.open) return false;
  // The first screen has no state. It is one step before this one.
  const away = state ? step - state.depth : 1;
  if (away) {
    back();
    history.go(away);
  }
  return true;
}
// Some words are read aloud each time that they are written.
export function tell(node, text) {
  if (node.textContent !== text) node.textContent = text;
}
export function toast(message, error = false) {
  if (!dialog.open || !error) return notify(message, error);
  const box = dialog.querySelector('.error');
  box.textContent = message;
  box.hidden = false;
  box.scrollIntoView({ block: 'nearest' });
}
// The last one that opened is in front, and that has to be the notice.
function raise() {
  const n = $('toast');
  if (n.hidden) return;
  n.togglePopover?.(false);
  n.togglePopover?.(true);
}
// News that does not belong to the open dialog.
export function notify(message, error = false) {
  const n = $('toast'),
    hide = () => {
      n.hidden = true;
    };
  n.replaceChildren(message, tool('Close this notice', 'close', hide));
  n.className = error ? 'bad' : '';
  n.hidden = false;
  raise();
  clearTimeout(timeout);
  timeout = setTimeout(hide, error ? 9000 : 3500);
}
// An open dialog takes every press, also the ones on a notice in front of it.
for (const type of ['mousedown', 'click'])
  dialog.addEventListener(
    type,
    (e) => {
      const { left, right, top, bottom } = $('toast').getBoundingClientRect();
      if (e.clientX <= left || e.clientX >= right || e.clientY <= top || e.clientY >= bottom) return;
      e.preventDefault();
      e.stopPropagation();
      if (type === 'click') $('toast').hidden = true;
    },
    true,
  );
export function confirmAction(title, detail, label, fn, danger = true, no = 'Cancel') {
  const yes = calm(button(label, fn, danger ? 'danger' : 'primary'));
  modal(title, stack(detail, row(space(), button(no, back, 'cancel'), yes)), { over: dialog.open });
}
// Only silence counts as a failure. A slow line needs its time for a large answer.
async function request(path, patience, options, read) {
  const halt = new AbortController();
  let timer;
  const wait = (ms) => {
    clearTimeout(timer);
    timer = setTimeout(() => halt.abort(), ms);
  };
  wait(patience);
  try {
    const res = await fetch(path, { ...options, cache: 'no-store', redirect: 'error', signal: halt.signal });
    const body = res.body.getReader(),
      parts = [];
    for (;;) {
      wait(20000);
      const { done, value } = await body.read();
      if (done) break;
      parts.push(value);
    }
    return { res, data: read(await new Blob(parts).text()) };
  } catch {
    throw Error('No answer from ChatMirror. Check the connection and try again.');
  } finally {
    clearTimeout(timer);
  }
}
const mark = 'meta[name="chatmirror"]';
let token = document.querySelector(mark).content;
const version = (value) => value.split(' ')[0];
// A restarted service has another token for the same page. It did nothing with the old one.
async function renew(old) {
  const { data } = await request('/', 20000, {}, (text) =>
    new DOMParser().parseFromString(text, 'text/html').querySelector(mark),
  );
  if (!data || data.content === old) return false;
  if (version(data.content) !== version(old))
    throw Object.assign(Error('ChatMirror was updated. Reload this page to go on.'), {
      rejected: true,
      updated: true,
    });
  token = data.content;
  return true;
}
// These start to answer at once, unless the connection is frozen.
const quick =
  /^(overview|activity\.list|chats\.(browse|news)|messages\.(page|search|status)|pair\.poll|web\.status)$/;
export async function call(op, args = {}, renewed = false) {
  const mine = token;
  const { res, data } = await request(
    '/api',
    quick.test(op) ? 20000 : 120000,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-ChatMirror': mine },
      body: JSON.stringify({ op, args }),
    },
    JSON.parse,
  );
  if (res.status === 403 && !renewed && (await renew(mine))) return call(op, args, true);
  if (!res.ok)
    throw Object.assign(Error(data.error || 'Request failed.'), {
      rejected: true,
      uncertain: data.uncertain,
    });
  return data;
}
