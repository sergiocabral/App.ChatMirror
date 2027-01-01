import {
  bare,
  button,
  bytes,
  call,
  count,
  el,
  fold,
  icon,
  modal,
  muted,
  pieces,
  row,
  space,
  stack,
  toast,
  tool,
  when,
} from './ui.js';
import { face, isOwn, reactionPicker } from './react.js';

export const stamp = (at) =>
  new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
export const day = (at) => {
  const date = new Date(at).toDateString();
  if (date === new Date().toDateString()) return 'Today';
  if (date === new Date(Date.now() - 86400000).toDateString()) return 'Yesterday';
  return new Date(at).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
};
// A file in one word, for the places without room for it.
export const fileWord = ({ name, mime }) =>
  ({ image: /webp/.test(mime) ? 'Sticker' : 'Photo', video: 'Video', audio: 'Audio' })[mime.split('/')[0]] ??
  bare(name);
export const snippet = (m) => m.text.trim() || (m.file || m.media ? fileWord(m.file ?? m.media) : '');

const viewable =
  /^(image\/(jpeg|png|gif|webp|avif)|audio\/(mpeg|mp4|wav|ogg|webm|aac)|video\/(mp4|webm|ogg))(;|$)/i;
// Files only load when the person gets close to them.
const waiting = new WeakMap();
const nearby = new IntersectionObserver(
  (seen) => {
    for (const { isIntersecting, target } of seen)
      if (isIntersecting) {
        nearby.unobserve(target);
        waiting.get(target)();
      }
  },
  { rootMargin: '400px' },
);
function near(node, load) {
  waiting.set(node, () =>
    load().catch((e) => {
      if (e.rejected) node.dispatchEvent(new Event('error'));
      else later(node);
    }),
  );
  nearby.observe(node);
}
// The connection may only have dropped for a moment.
const later = (node) => setTimeout(() => node.isConnected && nearby.observe(node), 3000);

// What happened to a file that is not here.
function missing({ media: { removed, error }, download, deleted }) {
  if (removed) return 'Removed from this archive.';
  if (deleted) return 'Not downloaded before the message was deleted.';
  if (download === 'skipped') return 'Not downloaded, as chosen.';
  if (download === 'gone')
    return error === 'too old, it may still open on the phone'
      ? 'Too old for WhatsApp. It may still open on the phone.'
      : 'Nobody has this file anymore.';
  if (download === 'failed')
    return error === 'missing'
      ? 'This file is no longer in its folder.'
      : 'This file could not be downloaded' + (error ? ': ' + error : '') + '.';
  if (error === 'waiting for space') return 'Waiting for free space.';
  if (error === 'waiting for the phone')
    return 'Waiting for the phone, the only one that still has this file.';
  return error ? 'Not downloaded yet. It is tried again by itself.' : 'Waiting to download.';
}
function media(account, m, reading) {
  const file = { ...m.media, name: bare(m.media.name) },
    [type] = file.mime.split('/');
  const ticket = async (download) =>
    (await call('media.ticket', { account, chat: m.chat.id, message: m.id, download, reading: reading() }))
      .path;
  const save = async () => {
    const link = el('a');
    link.href = await ticket(true);
    link.download = file.name;
    link.click();
  };
  const line = row(icon('file'), el('span', 'filename', file.name), file.size > 0 && muted(bytes(file.size)));
  if (!file.file) {
    const asks = {
      skipped: ['Download', 'The file is on its way.'],
      failed: ['Try again', 'The file was asked for again.'],
      phone: ['Ask now', 'The phone is asked for this file first.'],
    }[file.error === 'waiting for the phone' ? 'phone' : m.download];
    const ask = ([label, said]) =>
      button(
        label,
        async () => {
          await call('attachments.retry', { account, chat: m.chat.id, message: m.id });
          toast(said);
        },
        'text-btn',
      );
    return stack(line, row(muted(missing(m)), !file.removed && !m.deleted && asks && ask(asks)));
  }
  line.append(tool('Download ' + file.name, 'download', save));
  if (!viewable.test(file.mime)) return line;
  const shown = el('div', 'media');
  const gone = () => {
    // In the place that it had, so that what is being read does not move.
    shown.style.minHeight = shown.offsetHeight + 'px';
    shown.classList.add('none');
    shown.replaceChildren(line, muted('No preview. Download the file instead.'));
  };
  if (type === 'image') {
    const img = el('img', /webp/.test(file.mime) ? 'sticker' : 'photo');
    img.alt = file.name;
    let failed = false;
    img.onerror = () => {
      if (failed) return gone();
      failed = true;
      later(img);
    };
    const enlarge = button(
      '',
      async (here) => {
        const large = el('img', 'full');
        large.alt = file.name;
        large.src = await ticket(false);
        if (!here() || !shown.isConnected) return;
        modal(file.name, stack(large, row(space(), button('Download', save, 'primary', 'download'))), {
          wide: true,
        });
      },
      'enlarge',
    );
    enlarge.setAttribute('aria-label', 'Open ' + file.name);
    enlarge.append(img);
    shown.append(enlarge);
    near(img, async () => (img.src = await ticket(false)));
    return shown;
  }
  const player = el(type);
  player.controls = true;
  player.preload = 'metadata';
  player.setAttribute('aria-label', file.name);
  let loaded = 0;
  const load = async () => {
    loaded = Date.now();
    player.src = await ticket(false);
  };
  player.onerror = async () => {
    // The address of a file expires. Take a new one and go on from the same point.
    if (!loaded || Date.now() - loaded < 60000) return gone();
    const at = player.currentTime;
    await load().catch(gone);
    player.currentTime = at;
    player.play().catch(() => {});
  };
  if (type === 'video') shown.append(player, line);
  else shown.append(row(player, tool('Download ' + file.name, 'download', save)));
  near(player, load);
  return shown;
}
// What ends a sentence is not part of an address, nor what closes something that began before it.
function address(found, before) {
  let url = found;
  for (;;) {
    const last = url.at(-1),
      pair = { ')': '(', ']': '[' }[last];
    const outside =
      /[.,;:!?'*…”’»`]/.test(last) ||
      (/[_~]/.test(last) && last === before) ||
      (pair && url.split(last).length > url.split(pair).length);
    if (!outside) return url;
    url = url.slice(0, -1);
  }
}
function valid(url) {
  try {
    return !!new URL(url);
  } catch {
    return false;
  }
}
// Addresses become links. Everything else stays text.
function linked(text) {
  const parts = [];
  let from = 0;
  for (const { 0: found, index } of text.matchAll(/https?:\/\/[^\s<>"\p{Bidi_Control}]+/giu)) {
    const before = text[index - 1] ?? '',
      url = address(found, before);
    // None begins in the middle of a word.
    if (/[\p{L}\p{N}]/u.test(before) || !valid(url)) continue;
    const link = el('a', '', url);
    link.href = url;
    // The text around cannot turn it into another one.
    link.dir = 'ltr';
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    parts.push(text.slice(from, index), link);
    from = index + url.length;
  }
  return el('p', 'copy', ...parts, text.slice(from));
}
// The first part of a long text. It does not end inside a word, an address or an emoji, but some languages have
// no spaces to end at.
function opening(text) {
  const part = text.slice(0, 1600).replace(/[\ud800-\udbff]$/, ''),
    [word] = /\S*$/.exec(part);
  return word.length < 200 || /https?:/i.test(word) ? part.slice(0, part.length - word.length) : part;
}
function words(text, whole, mail) {
  const [, subject, rest] = (mail && /^Subject: (.*)\n*([^]*)$/.exec(text)) || [];
  const content = subject === undefined ? text : rest,
    first = opening(content);
  const box = stack(subject !== undefined && el('strong', 'subject', subject));
  if (whole || content.length < 2400 || !first) box.append(linked(content));
  else {
    const start = linked(first + '…');
    const more = button(
      'Read more',
      () => {
        start.replaceWith(linked(content));
        more.remove();
      },
      'text-btn more-text',
    );
    box.append(start, more);
  }
  return box;
}
// Mark some places without touching the text.
export const highlight = (name, ranges) => CSS.highlights?.set(name, new Highlight(...ranges));
// A text as a search compares it, and where each of its letters begins and ends in the original.
export function folded(text) {
  const at = [];
  let plain = '',
    from = 0;
  for (const letter of text) {
    const letters = fold(letter);
    plain += letters;
    for (let i = 0; i < letters.length; i++) at.push([from, from + letter.length]);
    from += letter.length;
  }
  return { plain, at };
}
// Where these parts of the page have the words of a search. A link in the middle does not separate them.
export function places(node, words, parts) {
  const wanted = fold(words),
    ranges = [];
  for (const part of wanted ? node.querySelectorAll(parts) : []) {
    const texts = document.createTreeWalker(part, NodeFilter.SHOW_TEXT),
      at = [];
    let plain = '';
    while (texts.nextNode()) {
      const piece = folded(texts.currentNode.data);
      plain += piece.plain;
      for (const place of piece.at) at.push([texts.currentNode, ...place]);
    }
    for (let i = plain.indexOf(wanted); i >= 0; i = plain.indexOf(wanted, i + wanted.length)) {
      const [first, start] = at[i],
        [last, , end] = at[i + wanted.length - 1];
      const range = new Range();
      range.setStart(first, start);
      range.setEnd(last, end);
      ranges.push(range);
    }
  }
  return ranges;
}
const reactor = ({ id, name }) => (id === 'me' ? 'You' : name || id);
function details(m) {
  const content = stack();
  if (m.versions.length) {
    content.append(el('h3', '', 'Previous versions'));
    for (const v of m.versions) content.append(stack(muted(when(v.at)), el('p', 'copy', v.text)));
  }
  if (m.reactionHistory?.length) {
    content.append(el('h3', '', 'Reaction history'));
    for (const r of m.reactionHistory) {
      const description =
        r.type === 'actor'
          ? reactor(r.actor) + (r.emoji ? ' reacted ' + face(r.emoji) : ' removed a reaction')
          : r.reactions
              .map(
                (g) =>
                  face(g.emoji) +
                  ' × ' +
                  g.count +
                  (g.actors.length ? ' · ' + g.actors.map(reactor).join(', ') : ''),
              )
              .join(' · ') || 'No reactions';
      content.append(stack(muted(when(r.observedAt)), el('p', '', description)));
    }
  }
  modal('Message details', content);
}

// The messages of one conversation. The window moves to both sides, and an update only touches what changed.
const size = 200;
export function messageFeed({ account, label, receiveOnly, reply, remove, queue, atEnd, moved }) {
  const feed = el('div', 'feed'),
    pill = button('', latest, 'pill');
  const picker = receiveOnly
    ? undefined
    : reactionPicker({
        account,
        label,
        chat: () => chat,
        find: (id) => find(id),
        anchor: (id) => [...feed.children].find((n) => n.dataset.id === id)?.querySelector('.react'),
        within: feed,
        done: () => refresh(),
      });
  const box = el('div', 'feed-area', feed, pill, picker?.box);
  feed.tabIndex = -1;
  pill.hidden = true;
  let rows = [],
    older = false,
    newer = false,
    fresh = 0,
    version = 0,
    // The message that a search or a quote leads to, and what the search looked for.
    focus,
    sought,
    // The time of the visit before this one.
    visit,
    opened,
    chat,
    named,
    loading,
    growing,
    // The message to start around, and the first answer while it is on its way.
    aim,
    starting,
    // How the service named the stretch that is here.
    mark,
    // And the line of this visit in the activity log. What comes by itself has no other.
    reading,
    turn = Promise.resolve();
  const nearEnd = () => !newer && feed.scrollHeight - feed.scrollTop - feed.clientHeight < 90;
  let end = true;
  const toEnd = () => {
    feed.scrollTop = feed.scrollHeight;
  };
  function reached() {
    // One that fits on the screen is always at its end.
    if (!newer && feed.scrollHeight <= feed.clientHeight) {
      end = true;
      fresh = 0;
    }
    pill.hidden = !newer && !fresh;
    pill.textContent = newer
      ? 'Latest messages ↓'
      : fresh + (fresh > 1 ? ' new messages ↓' : ' new message ↓');
    if (end && rows.length) atEnd(rows[0].at);
  }
  feed.onscroll = () => {
    end = nearEnd();
    if (end) fresh = 0;
    reached();
    picker?.place();
    // The rest comes by itself. The buttons stay for a failure and for the keyboard.
    const below = feed.scrollHeight - feed.scrollTop - feed.clientHeight;
    if (!growing && rows.length && ((older && feed.scrollTop < 200) || (newer && below < 200)))
      extend(older && feed.scrollTop < 200 ? 'older' : 'newer').catch(() => {});
  };
  // The field below grows with the text.
  const resized = new ResizeObserver(() => {
    if (end) toEnd();
    picker?.place();
  });
  resized.observe(feed);
  const find = (id) => rows.find((m) => m.id === id);
  // One that is taller than the screen is read from its beginning.
  const tall = (node) => node.offsetHeight > feed.clientHeight;
  const reveal = (node, behavior) =>
    node?.scrollIntoView({ block: node.matches('.match') && !tall(node) ? 'center' : 'start', behavior });
  // Mark what a search found. The first place has to be on the screen.
  function markWords(node) {
    const ranges = node && sought ? places(node, sought, '.subject, .copy, .filename') : [];
    highlight('found', ranges);
    if (!ranges.length) return;
    const first = ranges[0].getBoundingClientRect(),
      view = feed.getBoundingClientRect();
    if (first.top < view.top || first.bottom > view.bottom)
      feed.scrollTop += first.top - view.top - view.height / 2;
  }
  const action = (label, glyph, fn) => tool(label, glyph, fn, 'act');
  function smile(id) {
    const b = tool('React', 'smile', (_here, e) => picker.toggle(id, e), 'act react');
    // A press on it does not count as one outside of the emojis.
    b.popoverTargetElement = picker.box;
    b.ariaExpanded = 'false';
    // The key that chose one of them may still be down.
    b.onkeydown = (e) => {
      if (e.repeat && e.key === 'Enter') e.preventDefault();
    };
    return b;
  }
  // Who reacted is in the details.
  function reactions(m) {
    const b = button('', () => details(find(m.id) ?? m), 'reaction');
    const names = m.reactions.map((r) => {
      const symbol = face(r.emoji),
        total = ' ' + count(r.count);
      b.append(el('span', isOwn(r) ? 'own' : '', el('b', 'symbol', symbol), total));
      return symbol + total + (isOwn(r) ? ' with yours' : '');
    });
    b.ariaLabel = 'Reactions: ' + names.join(', ');
    return b;
  }
  const message = (m, name, old) => {
    const node = old ?? el('article');
    node.className =
      'bubble' + (m.mine ? ' mine' : '') + (m.deleted ? ' deleted' : '') + (m.id === focus ? ' match' : '');
    node.dataset.id = m.id;
    node.setAttribute('aria-label', m.mine ? 'You' : m.from);
    const note =
      m.deleted &&
      (receiveOnly
        ? 'No longer in the inbox. This copy leaves after 30 days.'
        : 'Deleted by the sender. Kept here.');
    return pieces(node, [
      ['name', name && m.from, () => el('strong', 'sender', m.from)],
      [
        'quote',
        m.replyTo && [m.replyTo, m.quote],
        () => {
          const { quote } = m;
          const b = button('', () => jump(m.replyTo), 'quote');
          b.append(
            el('strong', 'clip', quote ? (quote.mine ? 'You' : quote.from) : 'Reply'),
            el('span', 'clip', quote ? snippet(quote) || 'Message' : 'The original message is not here'),
          );
          b.disabled = !quote;
          return b;
        },
      ],
      ['note', note, () => muted(note)],
      ['media', m.media && [m.media, m.download], () => media(account, m, () => reading)],
      [
        'text',
        (m.text || m.trimmed) && [m.text, m.trimmed, m.id === focus],
        () =>
          m.trimmed ? muted('Text removed from this archive.') : words(m.text, m.id === focus, receiveOnly),
      ],
      [
        'foot',
        [m.at, m.edited, m.deleted, m.trimmed, m.reactions, m.versions.length, m.reactionHistory?.length],
        (old) => {
          const foot = row(
            m.reactions?.length > 0 && reactions(m),
            (m.versions.length > 0 || m.reactionHistory?.length > 0) &&
              action('Message details', 'clock', () => details(find(m.id) ?? m)),
            space(),
          );
          const time = el('time', '', m.edited ? 'Edited · ' : '', stamp(m.at));
          time.title = when(m.at);
          foot.append(time);
          if (remove) foot.append(action('Delete email', 'trash', () => remove(find(m.id) ?? m)));
          // The same button as before, because the emojis that are open belong to it.
          if (picker && !m.deleted && !m.trimmed) foot.append(old?.querySelector('.react') ?? smile(m.id));
          if (reply && !m.deleted) foot.append(action('Reply', 'reply', () => reply(find(m.id) ?? m)));
          foot.classList.add('bubble-foot');
          return foot;
        },
      ],
    ]);
  };
  function draw() {
    const list = [];
    const more = (name, label, on, fn) => list.push([name, on, () => button(label, fn, 'more')]);
    more('older', 'Load older messages', older, () => extend('older'));
    const none = loading
      ? 'Loading messages…'
      : chat
        ? 'No saved messages.'
        : 'No messages yet. Check the recipient before sending.';
    if (!rows.length && !queue.children.length) list.push(['empty', none, () => el('p', 'empty', none)]);
    const oldest = rows.at(-1);
    const divided = visit && oldest && (!older || oldest.at <= visit);
    let date, from, marked;
    for (const m of [...rows].reverse()) {
      const today = day(m.at);
      if (date !== today) {
        list.push(['day ' + new Date(m.at).toDateString(), today, () => el('div', 'day', today)]);
        from = undefined;
      }
      date = today;
      if (divided && !marked && !m.mine && m.at > visit && m.at <= opened) {
        list.push(['new', 1, () => el('div', 'day fresh', 'New since your last visit')]);
        marked = true;
      }
      const sender = m.mine ? 'me' : m.from,
        name = named && !m.mine && sender !== from;
      from = sender;
      list.push(['message ' + m.id, [m, name, m.id === focus], (old) => message(m, name, old)]);
    }
    more('newer', 'Load newer messages', newer, () => extend('newer'));
    list.push(['queue', 1, () => queue]);
    // Keep the same message in the same place, and above all the one that a person chooses an emoji for.
    const { top } = feed.getBoundingClientRect(),
      chosen = picker?.message,
      edge = chosen ? 'bottom' : 'top';
    const seen = (n) => (chosen ? n.dataset.id === chosen : n.getBoundingClientRect().bottom > top);
    const anchor = [...feed.children].find((n) => n.dataset.id && seen(n) && find(n.dataset.id));
    const before = anchor?.getBoundingClientRect()[edge];
    queue.hidden = newer;
    pieces(feed, list);
    if (end && !chosen) toEnd();
    else if (anchor) feed.scrollTop += anchor.getBoundingClientRect()[edge] - before;
    if (chosen) end = nearEnd();
    reached();
    picker?.update();
  }
  // One request at a time, so that a slow answer never undoes a newer one.
  function inTurn(at, use) {
    const mine = version;
    const next = turn.then(async () => {
      if (mine !== version) return;
      const result = await call('messages.page', { account, chat, ...at() }).catch((e) => {
        if (mine === version) throw e;
      });
      if (mine !== version) return;
      reading = result.reading ?? reading;
      // The conversation may have got its current address meanwhile.
      const first = result.rows?.[0];
      if (first && first.chat.id !== chat) moved(first.chat.id);
      use(result);
    });
    turn = next.catch(() => {});
    return next;
  }
  // Start over from the end or around one message, and leave behind whatever was asked before.
  function start(around, bottom) {
    version++;
    turn = Promise.resolve();
    aim = around;
    const mine = inTurn(
      () => (around ? { around } : {}),
      (result) => begin(result, around, bottom),
    );
    starting = mine;
    mine.then(
      () => {
        if (starting === mine) starting = undefined;
      },
      (e) => {
        if (starting !== mine) return;
        starting = undefined;
        // A message that is no longer here is not asked for again.
        if (e.rejected) aim = undefined;
      },
    );
    return mine;
  }
  function begin(result, around, bottom) {
    loading = false;
    ({ rows, older, newer, mark } = result);
    opened ??= rows[0]?.at ?? 0;
    focus = around;
    fresh = 0;
    end = !around;
    draw();
    const last = feed.querySelector('.bubble:last-of-type');
    if (!bottom)
      reveal(feed.querySelector(around ? '.match' : '.fresh') ?? (last && tall(last) ? last : undefined));
    markWords(around && feed.querySelector('.match'));
    end = nearEnd();
    reached();
  }
  function extend(side) {
    growing = true;
    return inTurn(
      () => ({ [side]: (side === 'older' ? rows.at(-1) : rows[0]).id }),
      (result) => {
        if (side === 'older') {
          rows = [...rows, ...result.rows];
          older = result.older;
        } else {
          rows = [...result.rows, ...rows];
          newer = result.newer;
        }
        end = false;
        trim(side === 'older');
        draw();
      },
    ).finally(() => {
      growing = false;
    });
  }
  // Only so many messages stay on the page. The ones that leave it are the farthest from the person.
  function trim(newest) {
    mark = undefined;
    if (rows.length <= size) return;
    if (newest) {
      rows = rows.slice(-size);
      newer = true;
    } else {
      rows = rows.slice(0, size);
      older = true;
    }
  }
  async function jump(id) {
    sought = undefined;
    if (!find(id)) return start(id);
    focus = id;
    end = false;
    draw();
    markWords();
    reveal(feed.querySelector('.match'), 'smooth');
  }
  function latest() {
    if (newer) return start(undefined, true);
    fresh = 0;
    end = true;
    toEnd();
    reached();
  }
  // What is on the screen, and what arrived after it.
  async function refresh() {
    if (!chat) return;
    if (!rows.length) return starting ?? start(aim);
    return inTurn(
      () => ({ since: rows.at(-1).at, ...(newer && { until: rows[0].at }), known: mark, reading }),
      (result) => {
        // Nothing changed, except maybe the day.
        if (!result.rows) return draw();
        const known = new Set(rows.map((m) => m.id)),
          last = rows[0].at;
        if (!end || picker?.message)
          fresh += result.rows.filter((m) => !m.mine && m.at >= last && !known.has(m.id)).length;
        // A long window comes without its beginning, which stays as it is.
        const joint = result.cut ? rows.findIndex((m) => m.id === result.rows.at(-1).id) : -1;
        // So many arrived that they do not reach the ones that the person is reading.
        if (result.cut && joint < 0 && !end) {
          newer = true;
          return draw();
        }
        const beginning = joint < 0 ? [] : rows.slice(joint + 1);
        ({ newer, mark } = result);
        rows = [...result.rows, ...beginning];
        if (beginning.length) trim(!end);
        else ({ older } = result);
        draw();
      },
    );
  }
  return {
    box,
    draw,
    refresh,
    latest,
    focus: () => feed.focus({ preventScroll: true }),
    // The same conversation, at another address.
    follow(id) {
      chat = id;
    },
    get empty() {
      return !rows.length;
    },
    // Without a chat, only what is leaving to a new recipient.
    async open(id, { at, words, since, names } = {}) {
      chat = id;
      picker?.reset();
      sought = words;
      visit = since;
      opened = undefined;
      named = names;
      rows = [];
      older = newer = false;
      loading = !!id;
      starting = undefined;
      version++;
      // Nothing of the conversation before may stay, not even to be reused.
      pieces(feed, []);
      draw();
      if (id) await start(at);
    },
    destroy() {
      version++;
      resized.disconnect();
    },
  };
}
