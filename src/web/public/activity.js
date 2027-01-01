import { attempt, button, call, count, el, icon, modal, muted, pieces, select, stack } from './ui.js';
import { day, stamp } from './feed.js';

const names = { person: 'Person', ai: 'AI' };
// How many times one line counts, and since when.
const often = ({ times, since, at }) =>
  [times > 1 && count(times) + ' times', stamp(since) !== stamp(at) && 'since ' + stamp(since)]
    .filter(Boolean)
    .join(' ');
// Conversations that were read one after the other, from the same place and on the same day.
const together = (a, b) =>
  [a, b].every((r) => r.op === 'messages.list' && r.outcome === 'done') &&
  ['who', 'by', 'account'].every((k) => a[k] === b[k]) &&
  day(a.at) === day(b.at);
// The lines as they show. Three or more of those become one that opens.
function series(rows) {
  const all = [];
  for (const r of rows) {
    const last = all.at(-1);
    if (last && together(last.at(-1), r)) last.push(r);
    else all.push([r]);
  }
  return all.flatMap((part) => (part.length > 2 ? [part] : part.map((r) => [r])));
}
// A name keeps its own direction of writing, and changes nothing around it. What is not in the archive has only an
// address.
const nameOf = (chat) => el('bdi', '', chat.label ?? chat.id);

// Who used ChatMirror, a person or an AI, and for what. A line about a conversation opens it.
export async function activity({ accounts, open }, here) {
  const who = select([
      ['', 'Everyone'],
      ['person', 'People'],
      ['ai', 'AIs'],
    ]),
    what = select([
      ['', 'Everything'],
      ['actions', 'Only actions'],
    ]),
    list = el('div', 'log');
  who.setAttribute('aria-label', 'Who');
  what.setAttribute('aria-label', 'What');
  let turn = 0,
    shown = { who: '', what: '', rows: [] };
  async function look(more = false) {
    const asked = { who: who.value, what: what.value };
    // Another list is already on its way.
    if (more && (asked.who !== shown.who || asked.what !== shown.what)) return;
    const mine = ++turn,
      old = more ? shown : { rows: [] },
      // A long series takes one line, so this goes on until there is about a screen of them.
      enough = series(old.rows).length + 30;
    let { rows, next } = old,
      asks = 0;
    try {
      do {
        const part = await call('activity.list', {
          limit: 100,
          ...(asked.who && { who: asked.who }),
          ...(asked.what && { only: asked.what }),
          ...(next && { before: next }),
        });
        if (mine !== turn) return;
        rows = [...rows, ...part.rows];
        ({ next } = part);
      } while (next && series(rows).length < enough && ++asks < 5);
    } catch (e) {
      // The lines on the screen still answer what was chosen before.
      if (mine === turn) [who.value, what.value] = [shown.who, shown.what];
      throw e;
    }
    shown = { ...asked, rows, next };
    draw();
    if (!more) list.scrollTop = 0;
  }
  function facts({ at, who, by, account, outcome, detail }, title, extra, chats) {
    const all = accounts(),
      known = all.length === 1 && all[0].id === account,
      tone = { refused: 'bad', unsure: 'idle', interrupted: 'idle' }[outcome];
    const rest = [!known && account, detail?.replace(/\.$/, ''), by].filter(Boolean).join(' · ');
    return [
      el('time', '', stamp(at)),
      el('span', 'who ' + who, names[who]),
      el(
        'span',
        'identity',
        el('span', tone, el('strong', '', title), extra && ' · ' + extra),
        el('span', 'muted', ...chats, (chats.length ? ' · ' : '') + rest),
      ),
    ];
  }
  function line(r) {
    const { chat, account } = r,
      inside = facts(r, r.what, often(r), chat ? [nameOf(chat)] : []),
      a = chat?.label && accounts().find((a) => a.id === account);
    if (!a) return el('div', 'use', ...inside);
    const b = button('', () => open(a.key, chat), 'use');
    b.append(...inside, icon('open'));
    return b;
  }
  function group(rows, old) {
    const [r] = rows,
      chats = [...new Map(rows.map(({ chat }) => [chat.id, chat])).values()],
      since = Math.min(...rows.map((r) => r.since)),
      one = chats.length === 1;
    const times = one ? rows.reduce((sum, r) => sum + r.times, 0) : 1,
      some = chats.slice(0, 3).flatMap((chat, n) => (n ? [', ', nameOf(chat)] : [nameOf(chat)]));
    if (chats.length > 3) some.push(' and ' + count(chats.length - 3) + ' more');
    const node = el(
      'details',
      '',
      el(
        'summary',
        'use',
        ...facts(
          r,
          one ? r.what : 'Read ' + count(chats.length) + ' conversations',
          often({ times, since, at: r.at }),
          some,
        ),
        icon('open'),
      ),
      ...rows.map(line),
    );
    node.open = !!old?.open;
    return node;
  }
  function draw() {
    const items = [];
    let date;
    for (const rows of series(shown.rows)) {
      const [r] = rows,
        name = day(r.at);
      if (name !== date) items.push(['day ' + name, 1, () => el('h3', 'list-title', name)]);
      date = name;
      items.push([r.id, rows, (old) => (rows.length > 1 ? group(rows, old) : line(r))]);
    }
    if (!items.length) {
      const none = shown.who || shown.what ? 'Nothing here.' : 'Nobody did anything since this log began.';
      items.push(['none', none, () => el('p', 'empty', none)]);
    }
    if (shown.next) items.push(['more', 1, () => button('Show more', () => look(true), 'more')]);
    pieces(list, items);
  }
  await look();
  if (!here()) return;
  who.onchange = what.onchange = () => attempt(() => look());
  modal(
    'Activity',
    stack(
      muted('This page and the terminal menu count as a person. Commands and other programs count as an AI.'),
      el('div', 'checks', who, what),
      list,
    ),
    { quiet: true },
  );
}
