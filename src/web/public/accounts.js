import {
  arrange,
  button,
  bytes,
  count,
  el,
  hint,
  icon,
  muted,
  pieces,
  plural,
  providerIcon,
  row,
  space,
  titleCase,
} from './ui.js';

// The files that come by themselves, without waiting for anything.
export const downloading = (a) => a.pending - a.waitingForSpace - a.waitingForPhone;
// What each state means for the person, and the button that gets out of it.
export function describe(a) {
  const signedOut = a.messages
    ? 'Signed out. New messages are not being saved.'
    : 'Not connected yet. Sign in to start.';
  const coming = downloading(a);
  const states = {
    connected: {
      tone: 'online',
      text: a.syncing
        ? 'Bringing earlier messages…'
        : coming
          ? 'Downloading ' + plural(coming, 'file') + '…'
          : a.waitingForPhone
            ? 'Waiting for the phone to send ' + plural(a.waitingForPhone, 'older file')
            : a.waitingForSpace
              ? 'Waiting for space for ' + plural(a.waitingForSpace, 'file')
              : a.issue
                ? 'Saving new messages'
                : 'Up to date',
    },
    connecting: { tone: 'idle', text: 'Connecting to ' + titleCase(a.provider) + '…' },
    retrying: { tone: 'idle', text: 'No connection. Trying again by itself.', act: 'retry' },
    'reconnect failed': { tone: 'idle', text: 'It did not connect again.', act: 'retry' },
    paused: { tone: 'idle', text: 'New messages wait until you resume.', act: 'resume' },
    'login required': { tone: 'bad', text: signedOut, act: 'login' },
    'login requested': { tone: 'bad', text: signedOut, act: 'login' },
    'folder missing': { tone: 'bad', text: 'New messages wait for the folder ' + a.folder, act: 'retry' },
    offline: { tone: '', text: 'Disconnected. Its messages stay here.', act: 'login' },
    'files only': {
      tone: '',
      text: 'Only its files are kept. Sign in to bring the messages back.',
      act: 'login',
    },
    disconnecting: { tone: 'idle', text: 'Disconnecting…' },
    'restart required': { tone: 'bad', text: 'Restart ChatMirror to finish.' },
  };
  return { label: titleCase(a.status), ...(states[a.status] ?? { tone: '', text: '' }) };
}
export const badge = (a) => {
  const { tone, label } = describe(a);
  return el('span', 'badge ' + tone, label);
};
export const saved = (a) =>
  plural(a.messages, 'message') + ' · ' + bytes(a.size) + (a.quota ? ' of ' + bytes(a.quota) : '');
export const acts = { retry: 'Try now', resume: 'Resume', login: 'Sign in' };

export function overview({ main, add, manage, open, act }) {
  const total = el('span', 'total'),
    summary = muted(''),
    grid = el('section', 'grid');
  main.className = 'overview';
  main.replaceChildren(
    el(
      'div',
      'heading',
      el('div', '', row(el('h1', '', 'Accounts'), total), summary),
      button('Add account', add, 'primary', 'plus'),
    ),
    grid,
  );
  const card = (a, old) => {
    const state = describe(a),
      node = old ?? el('article', 'account card');
    return pieces(node, [
      [
        'head',
        [a.id, a.status],
        () =>
          row(
            providerIcon(a.provider),
            el(
              'div',
              'identity',
              el('h2', 'alias', a.id),
              el('span', 'provider-name', titleCase(a.provider)),
            ),
            badge(a),
          ),
      ],
      ['state', state.text, () => el('p', 'state-text', a.syncing && icon('sync'), state.text)],
      ['issue', a.issue || undefined, () => hint(a.issue)],
      ['saved', saved(a), () => muted(saved(a))],
      ['space', 1, space],
      [
        'actions',
        [state.act, a.status !== 'files only'],
        () =>
          row(
            button('Manage', () => manage(a.key), 'secondary', 'filter'),
            space(),
            a.status !== 'files only' &&
              (state.act
                ? button('Open chats', () => open(a.key), 'secondary')
                : button('Open chats', () => open(a.key), 'accent', 'arrow')),
            state.act && button(acts[state.act], (here) => act(state.act, a.key, here), 'primary'),
          ),
      ],
    ]);
  };
  const welcome = el(
    'div',
    'card welcome',
    row(providerIcon('whatsapp'), providerIcon('telegram'), providerIcon('email')),
    el('h2', '', 'Your accounts will appear here'),
    muted('Add the first one to save its messages and read them on this page.'),
  );
  return {
    show(accounts) {
      total.textContent = accounts.length;
      total.hidden = !accounts.length;
      const connected = accounts.filter((a) => a.status === 'connected').length;
      summary.textContent = accounts.length
        ? connected +
          ' of ' +
          accounts.length +
          ' connected · ' +
          count(accounts.reduce((n, a) => n + a.messages, 0)) +
          ' saved messages'
        : 'Connect WhatsApp, Telegram or an email inbox to start.';
      if (accounts.length)
        pieces(
          grid,
          accounts.map((a) => [a.key, a, (old) => card(a, old)]),
        );
      else arrange(grid, [welcome]);
    },
  };
}
