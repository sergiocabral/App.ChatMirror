import {
  attempt,
  back,
  button,
  call,
  checkBox,
  confirmAction,
  el,
  field,
  input,
  modal,
  muted,
  others,
  pieces,
  row,
  space,
  stack,
} from './ui.js';

const primary = (text, fn) => button(text, fn, 'primary');
const rights = {
  read: 'Read messages',
  download: 'Download files',
  send: 'Send messages',
  sync: 'Pause and update accounts',
  manage: 'Add, rename and remove accounts',
  cleanup: 'Delete saved content',
};
// A list of chats found by name. Each one becomes what `make` returns. The chosen ones come first, also those
// that no longer exist.
function chatFinder(account, make, chosen = new Set()) {
  const search = input('search', 'Search by name or number'),
    list = el('div', 'chat-list');
  let turn = 0,
    timer;
  async function look() {
    const mine = ++turn,
      query = search.value.trim();
    const ids = query ? [] : [...chosen];
    const [first, { rows, total }] = await Promise.all([
      ids.length ? call('chats.names', { account, chats: ids }) : [],
      call('chats.browse', { account, view: 'all', limit: 50, ...(query && { query }) }),
    ]);
    if (mine !== turn) return;
    first.sort((a, b) => a.gone - b.gone || a.label.localeCompare(b.label));
    const all = [...first, ...rows.filter((r) => !ids.includes(r.id))];
    pieces(
      list,
      all.length
        ? [
            ...all.map((r) => [
              r.id,
              r.label,
              () => make({ ...r, label: r.label + (r.gone ? ' (gone)' : '') }),
            ]),
            others(rows.length, total),
          ]
        : [['none', 1, () => el('p', 'empty', 'Nobody with this name.')]],
    );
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
  return stack(field('Search', search), list);
}
// Choose one chat, or all of them.
export function pickChat(account, chosen) {
  const pick = (found) => {
    back();
    chosen(found);
  };
  modal(
    'Choose a chat',
    stack(
      chatFinder(account, (r) => button(r.label, () => pick(r), 'choice')),
      button('All chats', () => pick(), 'text-btn'),
    ),
    { over: true },
  );
}

export async function profiles({ accounts, done }, here) {
  const items = await call('profiles.list');
  if (!here()) return;
  modal(
    'Access for other programs',
    stack(
      muted('Each profile limits what one program can do through SSH. This page always has full access.'),
      ...items.map((p) => {
        const b = button('', () => edit(p), 'choice');
        b.append(
          el(
            'span',
            'identity',
            el('strong', '', p.name),
            el('span', 'muted', p.permissions.map((r) => rights[r]).join(' · ')),
          ),
        );
        return b;
      }),
      row(
        space(),
        primary('Add profile', () => edit()),
      ),
    ),
    { over: true },
  );
  function edit(old) {
    const name = input('text', 'e.g. laptop', old?.name);
    name.disabled = !!old;
    const may = Object.entries(rights).map(([right, label]) => {
      const [box, node] = checkBox(label, (old?.permissions ?? ['read']).includes(right));
      return { right, box, node };
    });
    const [every, everyNode] = checkBox('All accounts, also future ones', old?.accounts.includes('*'));
    // Names that the profile knows but no longer exist stay visible, to be removed.
    const existing = new Map(accounts().map((a) => [a.id, a.key]));
    const ids = [
      ...new Set([...existing.keys(), ...(old?.accounts ?? []), ...Object.keys(old?.chats ?? {})]),
    ].filter((id) => id !== '*');
    const lines = ids.map((id) => {
      const [box, node] = checkBox(id, !!old && (old.accounts.includes(id) || old.accounts.includes('*')));
      const chats = new Set(old?.chats[id]);
      const key = existing.get(id) ?? id;
      const scope = button('', () => limit(key, chats, draw), 'text-btn');
      return { id, key, box, node, chats, scope };
    });
    function draw() {
      for (const { id, box, chats, scope } of lines) {
        const included = every.checked && existing.has(id);
        if (included) box.checked = true;
        box.disabled = included;
        scope.hidden = !box.checked;
        scope.textContent = chats.size
          ? 'Only ' + chats.size + (chats.size > 1 ? ' chats' : ' chat')
          : 'All chats';
      }
    }
    every.onchange = () => {
      // Without it, what was chosen before comes back.
      for (const line of lines.filter((l) => existing.has(l.id)))
        if (every.checked) line.before = line.box.checked;
        else line.box.checked = line.before ?? line.box.checked;
      draw();
    };
    for (const { box } of lines) box.onchange = draw;
    draw();
    const read = () => {
      const picked = lines.filter((l) => l.box.checked);
      const data = {
        name: name.value.trim(),
        accounts: every.checked ? ['*'] : picked.map((l) => l.key),
        chats: Object.fromEntries(picked.filter((l) => l.chats.size).map((l) => [l.key, [...l.chats]])),
        permissions: may.filter((m) => m.box.checked).map((m) => m.right),
        revision: old?.revision ?? '',
      };
      if (!data.name) throw Error('Enter a name.');
      if (!data.accounts.length) throw Error('Choose at least one account.');
      if (!data.permissions.length) throw Error('Choose what this profile may do.');
      return data;
    };
    modal(
      old ? 'Edit profile' : 'New profile',
      stack(
        field('Name', name),
        el('h3', '', 'May do'),
        el('div', 'checks', ...may.map((m) => m.node)),
        el('h3', '', 'Accounts'),
        everyNode,
        ...lines.map((l) => row(l.node, space(), l.scope)),
        row(
          old &&
            button(
              'Delete',
              () =>
                confirmAction(
                  'Delete ' + old.name + '?',
                  muted('Programs that use it lose access. Remove its SSH key separately.'),
                  'Delete profile',
                  async (still) => {
                    await call('profiles.drop', old);
                    await done('Profile deleted.', still);
                  },
                ),
              'danger-outline',
            ),
          space(),
          primary('Save', async (here) => {
            await call('profiles.save', read());
            await done('Profile saved.', here);
          }),
        ),
      ),
      { over: true, quiet: !!old },
    );
  }
  // The chats of one account that a profile reaches.
  function limit(account, chats, changed) {
    const shown = el('p', 'muted');
    const tell = () => {
      shown.textContent = chats.size
        ? chats.size + ' chosen. The others stay out of reach.'
        : 'None chosen, so all chats are allowed.';
    };
    tell();
    modal(
      'Chats of ' + account,
      stack(
        shown,
        chatFinder(
          account,
          (r) => {
            const [box, node] = checkBox(r.label, chats.has(r.id));
            box.onchange = () => {
              if (box.checked) chats.add(r.id);
              else chats.delete(r.id);
              tell();
            };
            return node;
          },
          chats,
        ),
        row(
          button(
            'Allow all chats',
            () => {
              chats.clear();
              back();
            },
            'text-btn',
          ),
          space(),
          primary('Done', back),
        ),
      ),
      { over: true, onClose: changed },
    );
  }
}
