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
  trash: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13m-8 4v5m4-5v5',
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
  return Number(n.toFixed(1)) + ' ' + ['B', 'KiB', 'MiB', 'GiB', 'TiB'][i];
}
export const when = (at) =>
  new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
export const status = (a) =>
  el(
    'span',
    'badge ' + (a.status === 'connected' ? 'online' : a.status === 'paused' ? 'idle' : ''),
    titleCase(a.status),
  );
export const row = (...items) => el('div', 'row', ...items);
export const stack = (...items) => el('div', 'stack', ...items);
export const muted = (text) => el('p', 'muted', text);
export const hint = (text) => el('div', 'hint', icon('warning'), el('span', '', text));
export const empty = (text) => el('p', 'empty', text);
export const space = () => el('span', 'spacer');
export function button(label, fn, cls = '', glyph) {
  const b = el('button', cls, glyph && icon(glyph), label);
  b.type = 'button';
  b.onclick = async (e) => {
    if (b.disabled) return;
    b.disabled = true;
    try {
      await fn(e);
    } catch (err) {
      toast(err.message, true);
    } finally {
      b.disabled = false;
    }
  };
  return b;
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
  node.value = value;
  return node;
}
export const field = (text, input) => el('label', 'field', el('span', '', text), input);
export function input(type, placeholder = '', value = '') {
  const i = el('input');
  i.type = type;
  i.placeholder = placeholder;
  i.value = value;
  i.autocomplete = 'off';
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
const dialog = document.querySelector('dialog');
export const openDialog = () => dialog.open;
let cleanup, timeout;
export function closeDialog() {
  const cb = cleanup;
  cleanup = undefined;
  dialog.close();
  dialog.replaceChildren();
  if (cb) cb();
}
export function modal(title, body, onClose) {
  closeDialog();
  cleanup = onClose;
  const heading = el('h2', '', title);
  heading.id = 'dialog-title';
  const error = el('p', 'error');
  error.hidden = true;
  dialog.append(el('header', 'row', heading, space(), tool('Close', 'close', closeDialog)), body, error);
  dialog.showModal();
}
dialog.oncancel = (e) => {
  e.preventDefault();
  closeDialog();
};
export function toast(message, error = false) {
  if (!dialog.open || !error) return notify(message, error);
  const box = dialog.querySelector('.error');
  box.textContent = message;
  box.hidden = false;
  box.scrollIntoView({ block: 'nearest' });
}
// News that does not belong to the open dialog.
export function notify(message, error = false) {
  const n = $('toast');
  n.textContent = message;
  n.className = error ? 'bad' : '';
  n.hidden = false;
  clearTimeout(timeout);
  timeout = setTimeout(
    () => {
      n.hidden = true;
    },
    error ? 9000 : 3500,
  );
}
export function confirmAction(title, detail, label, fn, danger = true, back = closeDialog) {
  modal(
    title,
    stack(detail, row(space(), button('Cancel', back), button(label, fn, danger ? 'danger' : 'primary'))),
  );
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
  /^(accounts\.list|chats\.browse|messages\.(list|search|position|status)|pair\.poll|web\.status)$/;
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
