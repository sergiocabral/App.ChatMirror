import {
  el,
  button,
  tool,
  call,
  closeDialog,
  modal,
  row,
  stack,
  space,
  toast,
  muted,
  bytes,
  status,
  hint,
  input,
  select,
  empty,
  icon,
  when,
  confirmAction,
} from './ui.js';

const stamp = (at) => new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
const day = (at) =>
  new Date(at).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
function avatar(label, kind) {
  const face = el(
    'span',
    'avatar',
    ['Direct', 'Email'].includes(kind)
      ? label.trim().slice(0, 1).toUpperCase()
      : icon(kind === 'Group' ? 'group' : 'chat'),
  );
  face.classList.add('tint' + (label.codePointAt(0) % 5 || 0));
  return face;
}
function media(account, m) {
  const file = m.media;
  if (!file) return null;
  if (!file.file) return muted(file.removed ? 'Attachment removed' : file.error || 'Attachment unavailable');
  const box = stack();
  const actions = row(icon('file'), el('span', 'filename', file.name), file.size && muted(bytes(file.size)));
  const type = file.mime.split('/')[0];
  const ticket = (download) => call('media.ticket', { account, chat: m.chat.id, message: m.id, download });
  if (
    ['image', 'video', 'audio'].includes(type) &&
    /^(image\/(jpeg|png|gif|webp|avif)|audio\/(mpeg|mp4|wav|ogg|webm|aac)|video\/(mp4|webm|ogg))(;|$)/i.test(
      file.mime,
    )
  ) {
    const preview = button(
      'View',
      async () => {
        const { path } = await ticket(false);
        const node = el(type === 'image' ? 'img' : type, 'preview');
        if (type === 'image') node.alt = file.name;
        else node.controls = true;
        node.onerror = () => node.replaceWith(muted('Preview unavailable. Download the file instead.'));
        node.src = path;
        box.prepend(node);
        preview.remove();
      },
      'text-btn',
    );
    actions.append(preview);
  }
  actions.append(
    tool('Download ' + file.name, 'download', async () => {
      const { path } = await ticket(true);
      const link = el('a');
      link.href = path;
      link.download = file.name;
      link.click();
    }),
  );
  box.append(actions);
  return box;
}
function history(m) {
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
          ? (r.actor.name || r.actor.id) + (r.emoji ? ' reacted ' + r.emoji : ' removed a reaction')
          : r.reactions
              .map(
                (g) =>
                  g.emoji +
                  ' × ' +
                  g.count +
                  (g.actors.length ? ' · ' + g.actors.map((a) => a.name || a.id).join(', ') : ''),
              )
              .join(' · ') || 'No reactions';
      content.append(stack(muted(when(r.observedAt)), el('p', '', description)));
    }
  }
  modal('Message details', content);
}
function messageNode(account, m, reply, jump, remove) {
  const bubble = el('article', 'bubble' + (m.mine ? ' mine' : ''));
  if (!m.mine) bubble.append(el('strong', 'sender', m.from));
  if (m.replyTo) bubble.append(button('View original message', () => jump(m.replyTo), 'quote', 'reply'));
  // The copy of an email stays readable until it expires.
  const hidden = m.deleted && !remove;
  if (m.text || m.deleted || m.trimmed)
    bubble.append(el('p', 'copy', hidden ? 'Message deleted' : m.trimmed ? 'Text removed' : m.text));
  if (m.deleted && remove) bubble.append(muted('No longer in the inbox. This copy leaves after 30 days.'));
  if (m.media) bubble.append(media(account, m));
  const foot = row();
  if (m.reactions?.length)
    foot.append(
      button(m.reactions.map((x) => x.emoji + ' ' + x.count).join('  '), () => history(m), 'reaction'),
    );
  if (m.versions.length || m.reactionHistory?.length)
    foot.append(tool('Message details', 'clock', () => history(m)));
  const time = el('time', '', m.edited ? 'Edited · ' : '', stamp(m.at));
  time.title = when(m.at);
  foot.append(space(), time);
  if (remove) foot.append(tool('Delete email', 'trash', () => remove(m)));
  else if (!m.deleted) foot.append(tool('Reply', 'reply', () => reply(m)));
  foot.classList.add('bubble-foot');
  bubble.append(foot);
  return bubble;
}
async function uploadFile(account, file) {
  if (!file.size || file.size > 2 * 1024 ** 3) throw Error('Choose a nonempty file of at most 2 GiB.');
  let upload,
    offset = 0;
  while (offset < file.size) {
    const buf = new Uint8Array(await file.slice(offset, offset + 192 * 1024).arrayBuffer());
    let raw = '';
    for (let i = 0; i < buf.length; i += 8192) raw += String.fromCharCode(...buf.subarray(i, i + 8192));
    const r = await call('attachments.upload', {
      account,
      name: file.name,
      size: file.size,
      offset,
      upload,
      data: btoa(raw),
    });
    upload = r.upload;
    offset = r.offset;
  }
  return upload;
}

export function conversation({ account, accounts, main, open, home, manage }) {
  const id = account.id,
    receiveOnly = account.provider === 'email';
  let current = account,
    chat,
    dead = false,
    version = 0,
    searchId = 0,
    offset = 0,
    replyTo,
    working = false,
    filter = 'recent',
    limit = 30;
  let messages = [],
    lastList = '',
    lastPage = '',
    timer,
    unresolved,
    pendingChat,
    hasOlder;
  const selector = select(
    accounts.map((a) => a.id),
    id,
  );
  selector.setAttribute('aria-label', 'Account');
  selector.onchange = () => {
    if (working) {
      selector.value = id;
      return;
    }
    open(selector.value);
  };
  const names = receiveOnly ? 'Search name or address' : 'Search name or phone';
  const search = input('search', names);
  search.setAttribute('aria-label', 'Search');
  const list = el('div', 'chat-list'),
    tabs = el('div', 'tabs'),
    side = el('aside', 'sidebar'),
    right = el('section', 'thread');
  const statusArea = el('div', 'row');
  const header = row(
    tool('Back to accounts', 'back', home),
    selector,
    tool('Manage account', 'settings', manage),
  );
  const box = el('div', 'search', icon('search'), search);
  function tabsView() {
    tabs.replaceChildren(
      ...[
        ['recent', 'Recent'],
        ['contacts', 'Contacts'],
        ['messages', 'Messages'],
      ].map(([k, title]) =>
        button(
          title,
          () => {
            filter = k;
            search.value = '';
            search.placeholder = k === 'messages' ? 'Search all messages' : names;
            tabsView();
            return loadList(true);
          },
          filter === k ? 'selected' : '',
        ),
      ),
    );
  }
  function newChat() {
    const target = input(
      'text',
      account.provider === 'whatsapp' ? '+country and number' : '+number or @username',
    );
    modal(
      'New message',
      stack(
        muted('From ' + id),
        el('label', 'field', 'Recipient', target),
        button(
          'Continue',
          () => {
            const value = target.value.trim();
            if (!value) throw Error('Enter a recipient.');
            closeDialog();
            return choose({ target: value, label: value, kind: 'Direct' });
          },
          'primary',
        ),
      ),
    );
  }
  side.append(
    header,
    row(
      el('h2', '', receiveOnly ? 'Senders' : 'Chats'),
      space(),
      !receiveOnly && tool('New message', 'edit', newChat, 'soft'),
    ),
    box,
    tabs,
    list,
  );
  tabsView();
  right.append(
    el(
      'div',
      'welcome',
      icon('chat'),
      el('h2', '', 'Select a conversation'),
      muted(receiveOnly ? 'Browse the emails of this inbox.' : 'Browse your archive or start a new message.'),
      !receiveOnly && button('New message', newChat, 'primary', 'edit'),
    ),
  );
  main.replaceChildren(side, right);
  const text = el('textarea');
  text.rows = 1;
  text.placeholder = 'Write a message…';
  text.setAttribute('aria-label', 'Message');
  const file = input('file');
  file.hidden = true;
  const context = el('div', 'context'),
    receipt = el('div', 'receipt');
  const send = tool('Send', 'send', submit, 'primary');
  // Delivery controls its own disabled state while a receipt is outstanding.
  send.onclick = submit;
  const attach = tool('Attach file', 'attach', () => file.click());
  const form = el('div', 'composer', receipt, context, row(attach, file, text, send));
  const feed = el('div', 'feed');
  const pill = button(
    'New messages ↓',
    () => {
      feed.scrollTop = feed.scrollHeight;
      pill.hidden = true;
    },
    'pill',
  );
  pill.hidden = true;
  const nearEnd = () => feed.scrollHeight - feed.scrollTop - feed.clientHeight < 90;
  feed.onscroll = () => {
    if (nearEnd()) pill.hidden = true;
  };
  function controls() {
    const offline = current.status !== 'connected';
    statusArea.replaceChildren(status(current));
    text.disabled = offline || working || !!unresolved;
    text.placeholder = offline ? 'Connect this account to send messages' : 'Write a message…';
    send.disabled = offline || working || !!unresolved;
    attach.disabled = file.disabled = offline || working || !!unresolved;
    selector.disabled = working;
  }
  function drawContext() {
    context.replaceChildren();
    if (replyTo)
      context.append(
        row(
          icon('reply'),
          el('span', 'clip', replyTo.from + ' · ' + (replyTo.text || 'Attachment')),
          space(),
          tool('Cancel reply', 'close', () => {
            replyTo = null;
            drawContext();
          }),
        ),
      );
    if (file.files[0])
      context.append(
        row(
          icon('file'),
          el('span', 'clip', file.files[0].name),
          space(),
          tool('Remove attachment', 'close', () => {
            file.value = '';
            drawContext();
          }),
        ),
      );
  }
  file.onchange = drawContext;
  text.onkeydown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      if (!send.disabled) send.click();
    }
  };
  function showReceipt(message, failed = false) {
    receipt.className = 'receipt' + (failed ? ' error' : '');
    receipt.replaceChildren(message);
    if (unresolved)
      receipt.append(
        button('Check status', verify, 'text-btn'),
        button(
          'Dismiss',
          () =>
            confirmAction(
              'Clear this warning?',
              hint('The previous message may have been sent. Check the provider before sending it again.'),
              'Dismiss',
              () => {
                closeDialog();
                clearRequest();
                receipt.replaceChildren();
              },
            ),
          'text-btn',
        ),
      );
  }
  const pendingKey = 'pending:' + id;
  function clearRequest() {
    if (sessionStorage.getItem(pendingKey) === unresolved) sessionStorage.removeItem(pendingKey);
    unresolved = pendingChat = undefined;
    controls();
  }
  async function verify() {
    const key = unresolved;
    if (!key) return;
    try {
      const r = await call('messages.status', { account: id, key });
      if (key !== unresolved || dead) return;
      if (r.status === 'accepted') {
        await accepted(r);
        return;
      }
    } catch {
      /* A lost response is not a reason to send again. */
    }
    if (!dead && key === unresolved) showReceipt('Send uncertain. Check the provider before retrying.', true);
  }
  async function accepted(result) {
    const here = pendingChat === chat;
    clearRequest();
    if (dead) return;
    if (!here) {
      showReceipt('Earlier send accepted by provider.');
      await loadList();
      return;
    }
    text.value = '';
    replyTo = null;
    file.value = '';
    drawContext();
    if (chat?.target || !chat || chat.id !== result.chat)
      await choose({ id: result.chat, label: chat?.label || result.chat, kind: 'Direct' }, undefined, true);
    else {
      offset = 0;
      await loadPage(true);
    }
    showReceipt('Accepted by provider · ' + stamp(result.at || Date.now()));
    await loadList();
  }
  async function deliver() {
    if (working || unresolved || dead || !chat || sessionStorage.getItem(pendingKey)) return;
    const target = chat,
      attachment = file.files[0],
      body = text.value,
      answer = replyTo;
    working = true;
    controls();
    try {
      if (attachment) showReceipt('Uploading ' + attachment.name + '…');
      const upload = attachment ? await uploadFile(id, attachment) : undefined;
      if (dead || chat !== target) return;
      const args = {
        account: id,
        chat: target.id,
        target: target.target,
        message: answer?.id,
        text: body,
        upload,
        key: crypto.randomUUID(),
      };
      if (!answer) delete args.message;
      sessionStorage.setItem(pendingKey, args.key);
      unresolved = args.key;
      pendingChat = target;
      receipt.replaceChildren('Sending…');
      let result;
      try {
        result = await call(answer ? 'messages.reply' : 'messages.send', args);
      } catch (e) {
        if (e.rejected && !e.message.includes('uncertain')) {
          clearRequest();
          showReceipt(e.message, true);
          return;
        }
        await verify();
        return;
      }
      if (result.status !== 'accepted') {
        showReceipt('Send uncertain. Check before retrying.', true);
        return;
      }
      await accepted(result);
    } catch (e) {
      showReceipt(e.message, true);
    } finally {
      working = false;
      controls();
      if (!dead) text.focus();
    }
  }
  async function submit() {
    if (!chat || working || unresolved || dead || current.status !== 'connected') return;
    if (!text.value.trim() && !file.files.length) {
      text.focus();
      return;
    }
    if (chat.target || !messages.length) {
      confirmAction(
        'Send to a new recipient?',
        stack(
          muted('From ' + id),
          el('strong', '', chat.label),
          muted(chat.id || chat.target),
          el('p', 'copy', text.value),
          muted(file.files[0]?.name || ''),
        ),
        'Send message',
        async () => {
          closeDialog();
          await deliver();
        },
        false,
      );
    } else await deliver();
  }
  async function choose(item, focus, afterSend = false) {
    if (dead || (working && !afterSend)) return;
    chat = item;
    version++;
    offset = 0;
    messages = [];
    lastPage = '';
    lastList = '';
    text.value = '';
    replyTo = null;
    file.value = '';
    drawContext();
    receipt.replaceChildren();
    feed.replaceChildren(empty('Loading messages…'));
    pill.hidden = true;
    main.classList.add('chosen');
    const destination = item.id || item.target;
    const details = button(
      '',
      () =>
        modal('Conversation', stack(muted('From ' + id), el('strong', '', item.label), muted(destination))),
      'identity recipient',
    );
    details.title = 'Conversation details';
    details.append(el('span', 'name clip', item.label), el('span', 'clip muted', id + ' · ' + destination));
    const head = row(
      tool('Back to chats', 'back', () => main.classList.remove('chosen'), 'mobile'),
      avatar(item.label, item.kind),
      details,
      statusArea,
    );
    head.classList.add('thread-head');
    right.replaceChildren(head, feed, pill, receiveOnly ? '' : form);
    controls();
    if (unresolved) showReceipt('There is an unconfirmed send on this account.', true);
    if (item.target) {
      feed.replaceChildren(empty('Review this recipient before sending.'));
      text.focus();
      return;
    }
    if (focus) await jump(focus);
    else await loadPage(true);
    await loadList();
  }
  async function removeEmail(m) {
    const args = { account: id, chat: m.chat.id, message: m.id };
    const v = await call('messages.delete', args);
    if (!v.confirmation) throw Error('This email is no longer in the archive.');
    confirmAction(
      'Delete this email?',
      stack(
        hint(
          v.alreadyRemoved
            ? 'It is no longer in the inbox. Deletes the local copy.'
            : 'Moves it to the Trash of the server and deletes the local copy.',
        ),
        el('p', 'copy', m.text.split('\n', 1)[0]),
        muted(v.attachments + ' files · ' + bytes(v.bytes)),
      ),
      'Delete email',
      async () => {
        const { deleted, alreadyRemoved } = await call('messages.delete', {
          ...args,
          confirmation: v.confirmation,
        });
        if (!deleted && !alreadyRemoved) throw Error('The server kept this email. Nothing was deleted.');
        closeDialog();
        toast(deleted ? 'Email deleted.' : 'Local copy deleted.');
        await loadPage(true);
        await loadList();
      },
    );
  }
  async function jump(message) {
    const selected = chat;
    const pos = await call('messages.position', { account: id, chat: chat.id, message });
    if (dead || selected !== chat) return;
    offset = Math.max(0, pos.position - 24);
    await loadPage(true, message);
  }
  async function loadPage(reset = false, focus, older = false) {
    if (dead || !chat?.id) return;
    const seq = ++version;
    const page = await call('messages.list', {
      account: id,
      chat: chat.id,
      limit: 50,
      offset: offset + (older ? messages.length : 0),
    });
    if (dead || seq !== version) return;
    const signature = JSON.stringify(page);
    if (!reset && !older && signature === lastPage) return;
    const anchored = nearEnd(),
      top = feed.scrollTop,
      height = feed.scrollHeight;
    if (!older) lastPage = signature;
    if (older) {
      const known = new Set(messages.map((m) => m.id));
      messages.push(...page.filter((m) => !known.has(m.id)));
      hasOlder = page.length === 50;
    } else if (reset || messages.length <= 50 || page.length < 50) {
      messages = page;
      hasOlder = page.length === 50;
    } else {
      // Keep expanded pages only if the new tail still overlaps them.
      const tail = messages.findIndex((m) => m.id === page.at(-1).id);
      if (tail < 0) hasOlder = true;
      messages = tail < 0 ? page : [...page, ...messages.slice(tail + 1)];
    }
    const fragment = document.createDocumentFragment();
    if (!messages.length) fragment.append(empty('No saved messages in this conversation.'));
    if (hasOlder)
      fragment.append(button('Load older messages', () => loadPage(false, undefined, true), 'more'));
    let previous = '',
      match;
    // Oldest first. The files of one email share its time and keep the order of their IDs.
    for (const m of messages.toSorted((a, b) => a.at - b.at)) {
      const date = day(m.at);
      if (previous !== date) fragment.append(el('div', 'day', date));
      previous = date;
      const item = messageNode(
        id,
        m,
        (selected) => {
          replyTo = selected;
          drawContext();
          text.focus();
        },
        jump,
        receiveOnly && removeEmail,
      );
      if (m.id === focus) {
        match = item;
        item.classList.add('match');
      }
      fragment.append(item);
    }
    if (offset)
      fragment.append(
        button(
          'Jump to latest',
          () => {
            offset = 0;
            return loadPage(true);
          },
          'more',
        ),
      );
    feed.replaceChildren(fragment);
    if (match) match.scrollIntoView({ block: 'center' });
    else if (older) feed.scrollTop = top + feed.scrollHeight - height;
    else if (anchored || reset) feed.scrollTop = feed.scrollHeight;
    else {
      feed.scrollTop = top;
      pill.hidden = false;
    }
  }
  async function loadList(reset = false) {
    if (dead) return;
    if (reset) limit = 30;
    const seq = ++searchId;
    const query = search.value.trim(),
      byText = filter === 'messages';
    if (byText && !query) {
      list.replaceChildren(empty('Enter text to search the full archive.'));
      lastList = '';
      return;
    }
    const rows = [];
    let more = false;
    for (let start = 0; start < limit; start += 100) {
      const size = Math.min(limit - start, 100);
      const args = { account: id, limit: size, offset: start };
      const batch = byText
        ? await call('messages.search', { ...args, text: query })
        : await call('chats.browse', { ...args, query: query || undefined, view: query ? 'all' : filter });
      if (dead || searchId !== seq) return;
      rows.push(...(byText ? batch : batch.rows));
      more = byText ? batch.length === size : batch.total > rows.length;
      if (!more) break;
    }
    const fingerprint = JSON.stringify([filter, query, rows, chat?.id, more]);
    if (fingerprint === lastList) return;
    lastList = fingerprint;
    const top = reset ? 0 : list.scrollTop;
    const items = rows.map((r) => {
      const entry = byText
        ? {
            id: r.chat.id,
            label: r.chat.name || r.chat.phone || r.chat.id,
            kind: receiveOnly ? 'Email' : r.chat.kind?.includes('group') ? 'Group' : 'Direct',
          }
        : r;
      const time = byText ? r.at : r.last;
      const b = button(
        '',
        () => choose(entry, byText ? r.id : undefined),
        'contact' + (chat?.id === entry.id ? ' chosen' : ''),
      );
      b.append(
        avatar(entry.label, entry.kind),
        el(
          'div',
          'identity',
          el('strong', 'clip', entry.label),
          el('p', 'muted clip', byText ? r.text : entry.kind),
        ),
        time
          ? el(
              'time',
              '',
              day(time) === day(Date.now())
                ? stamp(time)
                : new Date(time).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }),
            )
          : '',
      );
      return b;
    });
    list.replaceChildren(...items);
    if (!items.length) list.append(empty('No matches.'));
    if (more)
      list.append(
        button(
          'Load more',
          () => {
            limit += 30;
            return loadList();
          },
          'more',
        ),
      );
    list.scrollTop = top;
  }
  search.oninput = () => {
    clearTimeout(timer);
    timer = setTimeout(() => loadList(true).catch((e) => toast(e.message, true)), 250);
  };
  unresolved = sessionStorage.getItem(pendingKey);
  return {
    id,
    destroy() {
      dead = true;
      clearTimeout(timer);
      version++;
      searchId++;
    },
    async refresh(a, all) {
      if (dead) return;
      if (a) current = a;
      if (
        all &&
        all.map((x) => x.id).join() !==
          Array.from(selector.options)
            .map((x) => x.value)
            .join()
      ) {
        selector.replaceChildren(
          ...Array.from(
            select(
              all.map((x) => x.id),
              id,
            ).options,
          ),
        );
        selector.value = id;
      }
      controls();
      if (working) return;
      await loadList();
      if (!offset) await loadPage();
    },
  };
}
