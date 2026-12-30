import {
  back,
  button,
  bytes,
  call,
  checkBox,
  confirmAction,
  count,
  el,
  finder,
  hint,
  icon,
  modal,
  muted,
  notify,
  pieces,
  plural,
  row,
  space,
  stack,
  stay,
} from './ui.js';

export const keeps = { everything: 'Everything', text: 'Text only', nothing: 'Nothing' };
const kinds = {
  direct: ['Direct chat', 'Direct chats'],
  group: ['Group', 'Groups'],
  supergroup: ['Supergroup', 'Supergroups'],
  channel: ['Channel', 'Channels'],
};
const room = (r) => [r.bytes && bytes(r.bytes) + ' here', r.missing && bytes(r.missingBytes) + ' not here'];
function joined(parts) {
  const text = parts.filter(Boolean).join(' · ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}
const share = (r) =>
  r.messages ? 'you wrote ' + count(r.mine) + ' of ' + count(r.messages) : 'no messages here';
const files = (r) => plural(r.files, 'file') + ' (' + bytes(r.bytes) + ')';
const about = (name, ...lines) =>
  el(
    'span',
    'identity',
    el('strong', '', name),
    ...lines.filter(Boolean).map((line) => el('span', 'muted', line)),
  );
// Whom a title that only counts them is about. A search may have hidden some of the marks.
function names(rows, most = 6) {
  const more = rows.length - most;
  const first = rows.slice(0, most).map((r) => r.label);
  return rows.length > 1 && first.join(', ') + (more > 0 ? ' and ' + plural(more, 'other') : '');
}
// What these have in common, if anything.
const same = (values) => (new Set(values).size === 1 ? values[0] : undefined);

// Choose for some chats, or for a type. Each choice says what it means.
function choose({ key, provider }, { rows, type }, types, saved) {
  const args = { account: key, ...(type ? { kind: type.kind } : { chat: rows.map((r) => r.id) }) },
    all = type ? [type] : rows;
  const title = type ? kinds[type.kind][1] : rows.length > 1 ? plural(rows.length, 'chat') : rows[0].label;
  const who = names(all);
  const current = same(all.map((r) => (type || r.own ? r.keep : 'default')));
  const its = types.find((t) => t.kind === same(all.map((r) => r.kind)));
  const choices = [
    ['everything', keeps.everything, 'Text and files.'],
    [
      'text',
      keeps.text,
      'Each file shows its name and size, and comes when you ask for it.' +
        (provider === 'whatsapp' ? ' WhatsApp only keeps files for some weeks.' : ''),
    ],
    ['nothing', keeps.nothing, 'New messages are not saved. What is here stays.'],
  ];
  if (!type)
    choices.push([
      'default',
      'Like its type',
      its
        ? 'The choice for ' + kinds[its.kind][1].toLowerCase() + ' is ' + keeps[its.keep].toLowerCase() + '.'
        : 'Each one follows the choice for its type.',
    ]);
  const leave = (steps) => {
    while (steps--) back();
  };
  // The person goes back to where the choice began, and only then hears about the files that are still here.
  async function done(v, here, steps) {
    const { queued, leftOut } = v;
    const told =
      'Saved.' +
      (leftOut.files ? ' ' + files(leftOut) + ' will not be downloaded.' : '') +
      (queued.files ? ' ' + files(queued) + ' will be downloaded.' : '');
    if (!here()) return notify(told);
    leave(steps);
    const still = stay();
    notify(told);
    await saved();
    if (v.here.files) await ask(still, 1);
  }
  async function ask(here, steps) {
    const plan = await call('attachments.release', args);
    if (!here()) return;
    if (!plan.confirmation) throw Error('No files of these chats are here.');
    confirmAction(
      'Delete the files that are here?',
      stack(
        about(title, who, plural(plan.files, 'file') + ' · ' + bytes(plan.bytes)),
        plan.again
          ? muted('The messages stay. You can download each file again while Telegram keeps it.')
          : hint('The messages stay, but WhatsApp does not send these files again.'),
      ),
      'Delete files',
      async (still) => {
        const v = await call('attachments.release', { ...args, confirmation: plan.confirmation });
        if (still()) leave(steps);
        notify(plural(v.deleted, 'file') + ' deleted.');
        await saved();
      },
      true,
      'Keep them',
    );
  }
  async function pick(keep, here) {
    const v = await call('chats.keep', { ...args, keep });
    if (!v.confirmation) return done(v, here, 1);
    if (!here()) return;
    confirmAction(
      'Stop saving new messages?',
      stack(about(title, who), hint(v.warning)),
      'Stop saving',
      async (still) =>
        done(await call('chats.keep', { ...args, keep, confirmation: v.confirmation }), still, 2),
    );
  }
  modal(
    title,
    stack(
      who && muted(who),
      type?.kind === 'supergroup' &&
        muted(
          'Telegram turns a group into a supergroup when it grows or becomes public. Then it follows this choice.',
        ),
      ...choices.map(([keep, name, meaning]) => {
        const b = button('', (here) => pick(keep, here), 'choice kind');
        b.append(about(name, meaning));
        if (keep === current) {
          b.setAttribute('aria-current', 'true');
          b.append(icon('check'));
        }
        return b;
      }),
      type && muted('Chats with a choice of their own keep it.'),
      all.some((r) => r.keep !== 'everything' && (type ? r.following : r.files)) &&
        button('Delete the files that are here', (here) => ask(here, 2), 'danger-outline', 'trash'),
    ),
    { over: true, quiet: true },
  );
}
// The choice for one conversation.
export async function chooseFor(account, chat, saved, here) {
  const { types, rows } = await call('chats.usage', { account: account.key, chat });
  if (!rows.length) throw Error('Nothing of this conversation is here yet.');
  if (here()) choose(account, { rows }, types, saved);
}
// The choices of one account, by type and by chat.
export function whatToKeep(account) {
  const { key } = account;
  const byType = el('div', 'checks'),
    how = muted('Mark one or more chats.'),
    picked = new Map();
  let types = [];
  const next = button('', () => choose(account, { rows: [...picked.values()] }, types, saved), 'primary');
  const tell = () => {
    how.hidden = !!picked.size;
    next.disabled = !picked.size;
    next.textContent = picked.size ? 'Choose for ' + plural(picked.size, 'chat') : 'Choose';
  };
  const tile = (type) => {
    const b = button('', () => choose(account, { type }, types, saved), 'choice kind');
    b.append(about(kinds[type.kind][1], keeps[type.keep], joined(room(type))));
    return b;
  };
  const line = (r) => {
    const [box, node] = checkBox('', picked.has(r.id));
    box.onchange = () => {
      if (box.checked) picked.set(r.id, r);
      else picked.delete(r.id);
      tell();
    };
    node.classList.add('mark');
    const kept = kinds[r.kind][0] + ' · ' + keeps[r.keep] + (r.own ? ', chosen for this chat' : '');
    node.append(about(r.label, kept, joined([...room(r), share(r)])));
    return node;
  };
  const list = finder(async (query) => {
    const v = await call('chats.usage', { account: key, limit: 50, ...(query && { query }) });
    return {
      items: v.rows.map((r) => [r.id, r, () => line(r)]),
      shown: v.rows.length,
      total: v.total,
      also() {
        ({ types } = v);
        pieces(
          byType,
          types.map((type) => [type.kind, type, () => tile(type)]),
        );
      },
    };
  });
  async function saved() {
    picked.clear();
    for (const box of list.node.querySelectorAll('input:checked')) box.checked = false;
    tell();
    await list.look();
  }
  tell();
  list.node.classList.add('whole');
  const foot = row(how, space(), next);
  foot.classList.add('foot');
  modal(
    'What to keep in ' + account.id,
    stack(
      muted('Choose for each type of chat, or only for some chats. It applies from now on.'),
      byType,
      el('h3', '', 'By chat, the largest first'),
      list.node,
      foot,
    ),
    { over: true, quiet: true },
  );
}
