import {
  arrange,
  attempt,
  bare,
  button,
  calm,
  bytes,
  call,
  closeDialog,
  confirmAction,
  el,
  field,
  fold,
  hint,
  icon,
  input,
  modal,
  muted,
  notify,
  others,
  pieces,
  row,
  select,
  space,
  stack,
  stay,
  tell,
  toast,
  tool,
} from './ui.js';
import { badge } from './accounts.js';
import { chooseFor, keeps } from './keeping.js';
import { day, fileWord, folded, highlight, messageFeed, places, snippet, stamp } from './feed.js';
import {
  cancel,
  discard,
  draft,
  follow,
  outgoing,
  place,
  retry,
  send as sendMessage,
  unsent,
} from './outbox.js';
import { lastVisit, visit } from './visits.js';

// Without a keyboard, Return only breaks the line.
const touch = matchMedia('(pointer: coarse)');
const symbol = /\p{Regional_Indicator}{2}|\p{Extended_Pictographic}\p{Emoji_Modifier}?|\p{L}|\p{N}/u;

function avatar(label, kind) {
  const face = el(
    'span',
    'avatar',
    ['Direct', 'Email'].includes(kind)
      ? (symbol.exec(label)?.[0].toUpperCase() ?? icon('user'))
      : icon(kind === 'Group' ? 'group' : 'chat'),
  );
  face.classList.add('tint' + (label.codePointAt(0) % 5 || 0));
  return face;
}
function shortTime(at) {
  const name = day(at);
  if (name === 'Today') return stamp(at);
  if (name === 'Yesterday') return name;
  // An archive goes back for years.
  const old = new Date(at).getFullYear() !== new Date().getFullYear();
  return new Date(at).toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'short',
    ...(old && { year: 'numeric' }),
  });
}
// The words around what was searched, which has to fit in a narrow list.
function around(text, query) {
  const words = text.replace(/\s+/g, ' '),
    { plain, at } = folded(words),
    found = plain.indexOf(fold(query));
  if (found < 15) return words.slice(0, 160);
  const [start] = at[found - 14];
  const from = start + words.slice(start, at[found][0]).indexOf(' ') + 1;
  return '…' + words.slice(from, from + 160);
}
// Where a message has what was searched: in its text, in the name of its file or in what it said before.
function reason(m, query, words) {
  const has = (text) => fold(text).includes(fold(query));
  if (has(m.text)) return around(words(m.text), query);
  if (m.media && has(m.media.name)) return around(bare(m.media.name), query);
  const before = m.versions.find((v) => has(v.text));
  return before ? 'Before: ' + around(before.text, query) : snippet(m);
}

export function conversation({ account, accounts, main, open, home, manage, chosen, leave }) {
  const { key } = account,
    receiveOnly = account.provider === 'email';
  let current = account,
    chat,
    // The message of a search that is open.
    hit,
    dead = false,
    searchId = 0,
    replyTo,
    attachment,
    // How much of the list and of the messages found is on the screen.
    limit = 30,
    hits = 30,
    listed,
    found = { query: '', hits: 0, rows: [] },
    // An answer was lost, so the next round asks again even if nothing changed.
    stale = false,
    today = new Date().toDateString(),
    timer;
  const lost = (e) => {
    stale = true;
    throw e;
  };
  const isOpen = (r) => !!chat && place(chat) === place(r);
  // The heading says that it is the subject. A chat may just begin like that.
  const body = (text) => (receiveOnly ? text.replace(/^Subject: /, '') : text);

  // The list of conversations.
  const names = (all) => all.map((a) => [a.key, a.id]);
  let shown = JSON.stringify(names(accounts));
  const selector = select(names(accounts), key);
  selector.setAttribute('aria-label', 'Account');
  selector.onchange = () => {
    open(selector.value);
    // The arrows of the keyboard go on to the next one.
    main.querySelector('.sidebar select')?.focus();
  };
  const search = input('search', receiveOnly ? 'Search senders and emails' : 'Search chats and messages');
  search.setAttribute('aria-label', 'Search');
  const list = el('div', 'chat-list');
  const side = el(
    'aside',
    'sidebar',
    row(tool('Back to accounts', 'back', home), selector, tool('Manage account', 'settings', manage)),
    row(
      el('h2', '', receiveOnly ? 'Senders' : 'Chats'),
      space(),
      !receiveOnly && tool('New message', 'edit', newChat, 'soft'),
    ),
    el('div', 'search', icon('search'), search),
    list,
  );
  const nobody = el(
    'div',
    'welcome',
    icon('chat'),
    el('h2', '', 'Select a conversation'),
    muted(receiveOnly ? 'Read the emails of this inbox.' : 'Read your archive or write to someone.'),
    !receiveOnly && button('New message', newChat, 'primary', 'edit'),
  );
  const right = el('section', 'thread', nobody);
  main.replaceChildren(side, right);

  const entry = (r, last, on, message, words) => {
    const b = button(
      '',
      (here, click) => {
        const opened = choose(r, { at: message, words });
        // From the keyboard, go on where the person reads or writes.
        if (!click.detail) receiveOnly || touch.matches ? feed.focus() : text.focus();
        return opened;
      },
      'contact' + (on ? ' chosen' : ''),
    );
    if (on) b.setAttribute('aria-current', 'true');
    b.append(avatar(r.label, r.kind), el('div', 'identity', el('strong', 'clip', r.label), last));
    return b;
  };
  // What a person sees under a name.
  function under(r) {
    const states = outgoing(key, place(r)).map((e) => e.state);
    if (states.includes('failed')) return ['error', 'Not sent'];
    if (states.includes('unsure')) return ['error', 'Not confirmed'];
    const { text, file } = draft.read(key, r);
    if ((text.trim() || file) && !isOpen(r))
      return ['draft', 'Draft: ' + (text.trim().slice(0, 80) || file.name)];
    if (states.length) return ['', 'Sending…'];
    const { preview } = r;
    if (!preview) return ['', r.kind === 'Direct' ? 'No messages yet' : r.kind];
    const known = r.kind === 'Group' && preview.from !== 'Unknown';
    const who = preview.mine ? 'You: ' : known ? preview.from + ': ' : '';
    const words = body(preview.text) || (preview.file ? fileWord(preview.file) : '');
    return ['', preview.deleted ? 'Deleted · ' + words : who + words];
  }
  async function loadList(reset = false) {
    if (dead) return;
    if (reset) limit = hits = 30;
    const seq = ++searchId,
      late = () => dead || searchId !== seq;
    try {
      await ask(late);
    } catch (e) {
      // Nobody waits for the answer to an earlier question.
      if (!late()) lost(e);
    }
    if (late()) return;
    drawList();
    if (reset) list.scrollTop = 0;
  }
  async function ask(late) {
    const query = search.value.trim(),
      rows = [];
    let more;
    do {
      const args = { account: key, limit: Math.min(limit - rows.length, 100), offset: rows.length };
      const part = await call('chats.browse', { ...args, ...(query && { query, view: 'all' }) });
      if (late()) return;
      rows.push(...part.rows);
      more = part.total > rows.length;
    } while (more && rows.length < limit);
    const since = Object.fromEntries(
      rows
        .filter((r) => r.last > lastVisit(key, r.id) && !r.preview?.mine)
        .slice(0, 100)
        .map((r) => [r.id, lastVisit(key, r.id)]),
    );
    const news = Object.keys(since).length ? await call('chats.news', { account: key, since }) : {};
    if (late()) return;
    // A search reads every message, so the same one is not repeated while others arrive.
    if (query.length < 2) found = { query: '', hits: 0, rows: [] };
    else if (query !== found.query || hits > found.hits) {
      const known = query === found.query ? found.rows : [];
      const args = { account: key, text: query, offset: known.length };
      // One more than what is shown tells whether there are others.
      const part = await call('messages.search', { ...args, limit: 31 });
      if (late()) return;
      found = { query, hits, rows: [...known, ...part.slice(0, 30)], more: part.length > 30 };
    }
    listed = { query, rows, news, more };
    const now = rows.find(isOpen);
    if (now) learn(now);
  }
  // Someone new gets a name after the first message, and what a chat keeps may change anywhere.
  function learn({ label, kind, keep }) {
    if (label === chat.label && keep === chat.keep) return;
    chat = { ...chat, label, kind, keep };
    drawHead();
    controls();
    chosen(chat);
  }
  function drawList() {
    if (!listed) return;
    const { query, rows, news, more } = listed;
    const top = list.scrollTop;
    const heading = (text) => ['title ' + text, 1, () => el('h3', 'list-title', text)];
    // What was written to someone who is not in this part of the list stays in sight.
    const listedAt = new Set(rows.map(place)),
      asked = fold(query).split(/\s+/);
    const waiting = [...unsent(key).entries()]
      .filter(
        ([at, r]) => !listedAt.has(at) && asked.every((word) => fold(r.label + ' ' + at).includes(word)),
      )
      .map(([, r]) => r);
    const messages = query === found.query ? found.rows : [];
    // Only what the person opened is marked: one of the messages found, or else the conversation.
    const chosenHit = messages.find((m) => m.id === hit && isOpen(m.in));
    const items = [...waiting, ...rows].map((r) => {
      const [cls, words] = under(r),
        // It may have been read after the last count.
        n = isOpen(r) || r.last <= lastVisit(key, r.id) ? 0 : news[r.id],
        on = isOpen(r) && !chosenHit;
      return [
        'chat ' + place(r),
        [r.label, r.kind, r.last && shortTime(r.last), cls, words, n, on],
        () => {
          const b = entry(r, el('p', 'clip ' + (cls || 'muted'), words), on);
          b.append(
            el(
              'div',
              'side-note',
              r.last ? el('time', '', shortTime(r.last)) : '',
              n > 0 && el('span', 'news', n > 99 ? '99+' : n),
            ),
          );
          if (n) b.setAttribute('aria-label', r.label + ', ' + n + ' new');
          return b;
        },
      ];
    });
    if (query && items.length) items.unshift(heading(receiveOnly ? 'Senders' : 'Chats'));
    const next = (name, grow) => [
      name,
      1,
      () =>
        button(
          'Load more',
          () => {
            grow();
            return loadList();
          },
          'more',
        ),
    ];
    if (more) items.push(next('more', () => (limit += 30)));
    if (messages.length) items.push(heading(receiveOnly ? 'Emails' : 'Messages'));
    for (const m of messages)
      items.push([
        'found ' + m.chat.id + ' ' + m.id,
        [m, query, m === chosenHit],
        () => {
          const words = el('p', 'muted clip', reason(m, query, body));
          const b = entry(m.in, words, m === chosenHit, m.id, query);
          b.append(el('div', 'side-note', el('time', '', shortTime(m.at))));
          return b;
        },
      ]);
    if (messages.length && found.more) items.push(next('more found', () => (hits += 30)));
    if (!items.length) {
      const text = query
        ? 'Nothing found for “' + query + '”.'
        : current.syncing
          ? 'Your chats appear here as they arrive.'
          : receiveOnly
            ? 'No emails yet.'
            : 'No conversations yet.';
      items.push(['empty', text, () => el('p', 'empty', text)]);
    }
    pieces(list, items);
    list.scrollTop = top;
    // A name may have the words in another order.
    const names = query.split(/\s+/).flatMap((word) => places(list, word, 'strong.clip'));
    highlight('listed', [...places(list, query, 'p.clip'), ...names]);
  }
  pieces(list, [['empty', 'Loading…', () => el('p', 'empty', 'Loading…')]]);
  search.oninput = () => {
    clearTimeout(timer);
    timer = setTimeout(() => attempt(() => loadList(true)), 250);
  };

  function newChat() {
    const telegram = account.provider === 'telegram';
    const target = input(
      'text',
      telegram ? 'Name, +country and number, or @username' : 'Name, or +country and number',
    );
    const people = el('div', 'chat-list');
    let turn = 0;
    const named = (query) =>
      call('chats.browse', { account: key, view: 'all', limit: 20, ...(query && { query }) });
    const look = async () => {
      const mine = ++turn;
      const { rows, total } = await named(target.value.trim());
      if (mine !== turn) return;
      const list = rows.map((r) => [
        r.id,
        r,
        () => {
          const b = button('', () => pick(r), 'contact');
          b.append(avatar(r.label, r.kind), el('div', 'identity', el('strong', 'clip', r.label)));
          return b;
        },
      ]);
      pieces(people, [...list, others(rows.length, total)]);
    };
    const pick = async (person) => {
      closeDialog();
      const opened = choose(person);
      // The person writes at once, while the messages still load.
      text.focus();
      await opened;
    };
    // Someone from the list, by name.
    const known = async (query) => {
      const { rows } = await named(query),
        same = rows.filter((r) => fold(r.label) === fold(query));
      const [person, another] = same.length ? same : rows;
      if (!person)
        throw Error(
          'Nobody here has this name. Enter a number with + and the country code' +
            (telegram ? ', or an @username.' : '.'),
        );
      if (another) throw Error('More than one has this name. Choose from the list.');
      return person;
    };
    let wait;
    target.oninput = () => {
      clearTimeout(wait);
      wait = setTimeout(() => attempt(look), 250);
    };
    modal(
      'New message',
      stack(
        field('To', target),
        people,
        row(
          muted('From ' + current.id),
          space(),
          button(
            'Continue',
            async (here) => {
              const query = target.value.trim();
              if (!query) throw Error('Choose a person or enter a number.');
              const person = await (
                /\p{L}/u.test(query) && !query.startsWith('@')
                  ? known(query)
                  : call('recipient.find', { account: key, target: query })
              ).catch((e) => {
                if (here()) throw e;
              });
              // The person may have given up, or be doing something else.
              if (here()) await pick(person);
            },
            'primary',
          ),
        ),
      ),
    );
    void attempt(look);
  }

  // Writing.
  const text = el('textarea');
  text.rows = 1;
  text.placeholder = 'Write a message…';
  text.setAttribute('aria-label', 'Message');
  const file = input('file');
  file.hidden = true;
  const context = el('div', 'context'),
    notice = el('p', 'receipt'),
    // Messages of this conversation that did not leave yet.
    queue = el('div', 'queue');
  notice.setAttribute('role', 'status');
  const send = tool('Send', 'send', submit, 'primary');
  // Only the connection disables it.
  send.onclick = () => attempt(submit);
  const form = el(
    'div',
    'composer',
    notice,
    context,
    row(
      tool('Attach file', 'attach', () => file.click()),
      file,
      text,
      send,
    ),
  );
  const feed = messageFeed({
    account: key,
    label: () => chat?.label,
    receiveOnly,
    queue,
    reply: receiveOnly
      ? undefined
      : (m) => {
          replyTo = m;
          drawContext();
          text.focus();
        },
    remove: receiveOnly && removeEmail,
    atEnd: (at) => chat?.id && visit(key, chat.id, at),
    moved: (to) => follow(key, place(chat), to),
  });
  const statusArea = el('div', 'row');
  function controls() {
    const offline = current.status !== 'connected';
    arrange(statusArea, offline ? [badge(current)] : []);
    // Writing never stops because the connection dropped for a moment.
    send.disabled = offline;
    tell(
      notice,
      offline
        ? 'Not connected. You can write now and send later.'
        : chat?.keep === 'nothing'
          ? 'New messages are not saved, as chosen for this chat.'
          : '',
    );
  }
  // On a phone this would bring the keyboard up.
  const goOn = () => touch.matches || text.focus();
  const save = () => chat && draft.save(key, chat, { text: text.value, reply: replyTo, file: attachment });
  text.oninput = save;
  function drawContext() {
    save();
    context.replaceChildren();
    if (replyTo)
      context.append(
        row(
          icon('reply'),
          el('span', 'clip', (replyTo.mine ? 'You' : replyTo.from) + ' · ' + snippet(replyTo)),
          space(),
          tool('Cancel reply', 'close', () => {
            replyTo = undefined;
            drawContext();
            goOn();
          }),
        ),
      );
    if (attachment)
      context.append(
        row(
          icon('file'),
          el('span', 'clip', attachment.name),
          muted(bytes(attachment.size)),
          space(),
          tool('Remove attachment', 'close', () => {
            attachment = undefined;
            drawContext();
            goOn();
          }),
        ),
      );
  }
  function compose(value) {
    text.value = value.text;
    replyTo = value.reply;
    attachment = value.file;
    drawContext();
  }
  function attach([chosen, ...others]) {
    if (!chosen) return;
    if (!chosen.size || chosen.size > 2 * 1024 ** 3) {
      toast('Choose a file of up to 2 GB that is not empty.', true);
      return;
    }
    attachment = chosen;
    drawContext();
    text.focus();
    if (others.length) notify('One file at a time. Only ' + chosen.name + ' was attached.');
  }
  file.onchange = () => {
    const picked = [...file.files];
    file.value = '';
    attach(picked);
  };
  text.onpaste = (e) => {
    const { files, types } = e.clipboardData;
    // Copied cells and formatted text also carry a picture of themselves.
    if (!files.length || (types.includes('text/plain') && types.includes('text/html'))) return;
    e.preventDefault();
    attach(files);
  };
  if (!receiveOnly) {
    right.ondragover = (e) => {
      if (chat && e.dataTransfer.types.includes('Files')) e.preventDefault();
    };
    right.ondrop = (e) => {
      if (!chat || !e.dataTransfer.files.length) return;
      e.preventDefault();
      attach(e.dataTransfer.files);
    };
  }
  text.onkeydown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !touch.matches) {
      e.preventDefault();
      if (!send.disabled) send.click();
    }
  };

  // What is on its way out.
  const states = {
    queued: () => 'Waiting for the message before',
    uploading: (e) => 'Uploading · ' + Math.floor(e.progress * 100) + '%',
    sending: () => 'Sending…',
    offline: (e) =>
      e.canceled ? 'Canceled. Checking whether it already left…' : 'Waiting for the connection…',
    failed: (e) => 'Not sent. ' + e.error,
    unsure: () => 'Not confirmed. It may have been sent. Check on your phone before sending it again.',
  };
  function leaving(e, old) {
    const node = old ?? el('article');
    node.className = 'bubble mine ' + (['failed', 'unsure'].includes(e.state) ? 'stuck' : 'leaving');
    return pieces(node, [
      [
        'text',
        [e.text, !!e.file],
        () =>
          e.text
            ? el('p', 'copy', e.text)
            : muted(e.file ? '' : 'A message sent before this page was reloaded'),
      ],
      [
        'file',
        !!e.file,
        () => row(icon('file'), el('span', 'filename', e.file.name), muted(bytes(e.file.size))),
      ],
      [
        'bar',
        e.state === 'uploading' && e.progress,
        (bar = el('progress')) => {
          bar.value = e.progress;
          return bar;
        },
      ],
      [
        'state',
        states[e.state](e),
        (words = el('span', 'state')) => {
          words.setAttribute('role', 'status');
          words.textContent = states[e.state](e);
          return words;
        },
      ],
      [
        'actions',
        [e.state, e.canceled],
        () => {
          const foot = row(space());
          foot.classList.add('bubble-foot');
          // One takes the place of another, where a finger may still be.
          const act = (label, fn) => foot.append(calm(button(label, fn, 'text-btn')));
          if (e.state === 'unsure') act('Dismiss', () => discard(e));
          else if (e.state === 'failed') {
            act('Discard', () => discard(e));
            act('Edit', () => {
              if (attachment && e.file) throw Error('Send or remove the file you chose first.');
              discard(e);
              compose({
                text: [e.text, text.value].filter(Boolean).join('\n'),
                reply: replyTo ?? e.reply,
                file: attachment ?? e.file,
              });
              text.focus();
            });
            act('Try again', () => retry(e));
          } else if (e.state !== 'sending' && !e.canceled) act('Cancel', () => cancel(e));
          return foot;
        },
      ],
    ]);
  }
  function drawQueue() {
    pieces(
      queue,
      (chat ? outgoing(key, place(chat)) : []).map((e) => [
        e.key,
        [e.state, e.progress, e.error, e.canceled],
        (old) => leaving(e, old),
      ]),
    );
    feed.draw();
  }
  async function onSend({ detail: e }) {
    if (e.account !== key) return;
    const mine = isOpen({ id: e.place });
    if (mine && e.result?.archived === false) notify('Sent. This conversation does not keep a copy here.');
    if (e.state !== 'uploading') drawList();
    try {
      // The message and its copy in the archive change places at once.
      if (mine && e.state === 'sent') await feed.refresh();
    } catch {
      stale = true;
    }
    if (mine) drawQueue();
    if (e.state === 'sent') await loadList().catch(() => {});
  }
  const outbox = (event) => void onSend(event);
  document.addEventListener('outbox', outbox);
  const moved = ({ detail: { account, from, to } }) => {
    if (account !== key || !chat || place(chat) !== from) return;
    chat = { ...chat, id: to, target: undefined, last: Date.now() };
    feed.follow(to);
    chosen(chat);
  };
  document.addEventListener('moved', moved);
  async function submit() {
    if (!chat || dead || send.disabled) return;
    if (!text.value.trim() && !attachment) {
      text.focus();
      return;
    }
    const message = {
      account: key,
      chat: chat.id,
      target: chat.target,
      place: place(chat),
      label: chat.label,
      kind: chat.kind,
      text: text.value,
      file: attachment,
      reply: replyTo,
    };
    const go = async () => {
      compose({ text: '' });
      sendMessage(message);
      text.focus();
      await feed.latest();
    };
    // The messages may still be loading.
    if (chat.last || !feed.empty || queue.children.length) return go();
    confirmAction(
      'Send to a new recipient?',
      stack(
        muted('From ' + current.id),
        el('strong', '', chat.label),
        muted(place(chat)),
        el('p', 'copy', text.value),
        muted(attachment?.name || ''),
      ),
      'Send message',
      async () => {
        closeDialog();
        await go();
      },
      false,
    );
  }

  // One conversation.
  const head = row();
  head.classList.add('thread-head');
  function drawHead() {
    const { label, kind } = chat;
    const details = () => {
      const body = stack(),
        asked = chat.id;
      const draw = () =>
        pieces(body, [
          ['name', chat.label, () => el('strong', '', chat.label)],
          ['kind', 1, () => muted(chat.kind + ' · ' + current.id)],
          [
            'keep',
            !receiveOnly && !!asked && [chat.keep],
            () =>
              el(
                'div',
                'field',
                el('span', '', 'What to keep'),
                button(
                  keeps[chat.keep] ?? 'Choose',
                  (here) => chooseFor(current, asked, saved, here),
                  'choice',
                  'storage',
                ),
              ),
          ],
          [
            'address',
            1,
            () => field('Address for the terminal and other programs', el('code', 'copy', place(chat))),
          ],
        ]);
      const saved = async () => {
        const args = { account: key, chat: asked };
        const [now] = (await call('chats.usage', args)).rows;
        if (dead || !now || chat?.id !== asked) return;
        learn({ ...chat, keep: now.keep });
        draw();
      };
      draw();
      modal('Conversation', body);
      // The list has nobody of whom nothing was ever saved.
      if (asked && !receiveOnly && !chat.keep) void saved().catch(() => {});
    };
    pieces(head, [
      ['back', 1, () => tool('Back to chats', 'back', leave, 'mobile')],
      ['face', [label, kind], () => avatar(label, kind)],
      [
        'name',
        [label, current.id],
        () => {
          const b = button('', details, 'identity recipient');
          b.title = 'Conversation details';
          b.append(el('span', 'name clip', label), el('span', 'clip muted', current.id));
          return b;
        },
      ],
      ['state', 1, () => statusArea],
    ]);
  }
  async function choose(item, { at, words, restored = false } = {}) {
    if (dead) return;
    chat = item;
    hit = at;
    compose(draft.read(key, item));
    const since = item.id && lastVisit(key, item.id);
    main.classList.add('chosen');
    if (!restored) chosen(item);
    drawHead();
    right.replaceChildren(head, feed.box, receiveOnly ? '' : form);
    controls();
    drawList();
    void attempt(() => loadList());
    const opened = feed.open(item.id, { at, words, since, names: item.kind !== 'Direct' }).catch(lost);
    drawQueue();
    if (item.target) text.focus();
    await opened;
  }
  async function removeEmail(m) {
    const args = { account: key, chat: m.chat.id, message: m.id },
      here = stay(),
      asked = chat;
    const v = await call('messages.delete', args);
    // It is about an email of the sender that was open.
    if (!here() || chat !== asked) return;
    if (!v.confirmation) throw Error('This email is no longer in the archive.');
    confirmAction(
      'Delete this email?',
      stack(
        hint(
          v.alreadyRemoved
            ? 'It is no longer in the inbox. Deletes the copy here.'
            : 'Moves it to the Trash of the server and deletes the copy here.',
        ),
        el('p', 'copy', m.text.split('\n', 1)[0]),
        muted(v.attachments + ' files · ' + bytes(v.bytes)),
      ),
      'Delete email',
      async (still) => {
        const { deleted, alreadyRemoved } = await call('messages.delete', {
          ...args,
          confirmation: v.confirmation,
        });
        if (!deleted && !alreadyRemoved) throw Error('The server kept this email. Nothing was deleted.');
        if (still()) closeDialog();
        notify(deleted ? 'Email deleted.' : 'Local copy deleted.');
        await Promise.all([feed.refresh(), loadList()]).catch(lost);
      },
    );
  }
  return {
    key,
    choose,
    get chat() {
      return chat;
    },
    shows: (e) => e.account === key && !!chat && place(chat) === e.place,
    // Back to the list, with no conversation open.
    list() {
      chat = undefined;
      main.classList.remove('chosen');
      right.replaceChildren(nobody);
      drawList();
      return loadList();
    },
    destroy() {
      dead = true;
      document.removeEventListener('outbox', outbox);
      document.removeEventListener('moved', moved);
      clearTimeout(timer);
      searchId++;
      feed.destroy();
    },
    async refresh(a, all, changed) {
      if (dead) return;
      const renamed = a.id !== current.id;
      current = a;
      if (renamed) {
        // An open question is about the name before.
        closeDialog();
        if (chat) drawHead();
      }
      if (JSON.stringify(names(all)) !== shown) {
        shown = JSON.stringify(names(all));
        selector.replaceChildren(...select(names(all)).children);
        selector.value = key;
      }
      controls();
      const now = new Date().toDateString();
      if (!changed && !stale && now === today) return;
      stale = false;
      today = now;
      await Promise.all([feed.refresh(), loadList()]).catch(lost);
    },
  };
}
