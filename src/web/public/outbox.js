import { call } from './ui.js';

// Messages on their way out. They outlive the conversation on the screen.
const entries = [];
const drafts = new Map();
// Messages to the same person leave in the order they were written.
const lanes = new Map();
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// A fast line takes the largest pieces. A slow one would never finish them.
const small = 48 * 1024,
  large = 192 * 1024;
let piece = small;

export const place = (chat) => chat.id || chat.target;
export const outgoing = (account, where) =>
  entries.filter((e) => e.account === account && e.place === where && e.state !== 'sent');
export const draft = {
  read: (account, chat) => drafts.get(account + '\n' + place(chat)) ?? { text: '' },
  save(account, chat, value) {
    const key = account + '\n' + place(chat);
    if (value.text.trim() || value.file || value.reply) drafts.set(key, { ...value, chat });
    else drafts.delete(key);
  },
};
// Every conversation of an account with something that did not leave. A new recipient is in no list yet.
export function unsent(account) {
  const found = new Map();
  for (const [key, { chat }] of drafts) if (key.startsWith(account + '\n')) found.set(place(chat), chat);
  for (const e of entries) {
    const { chat: id, target, label, kind } = e;
    if (e.account === account && e.state !== 'sent') found.set(e.place, { id, target, label, kind });
  }
  return found;
}

// Only the receipts of unconfirmed messages stay in the tab. Never their text.
const stored = 'unconfirmed';
function remember() {
  const open = entries.filter((x) => x.tried && ['sending', 'offline', 'unsure'].includes(x.state));
  sessionStorage.setItem(
    stored,
    JSON.stringify(
      open.map(({ account, place, chat, target, label, kind, key }) => ({
        ...{ account, place, chat, target },
        ...{ label, kind, key },
      })),
    ),
  );
}
function change(e, state, error) {
  e.state = state;
  // The page already says it in its own words.
  e.error = error?.replace(/ Nothing was sent\.$/, '');
  remember();
  document.dispatchEvent(new CustomEvent('outbox', { detail: e }));
}
export function discard(e) {
  const at = entries.indexOf(e);
  if (at >= 0) entries.splice(at, 1);
  change(e, 'gone');
}
// It stays there, to be edited or sent after all. What the service already has may have left.
export function cancel(e) {
  e.canceled = true;
  change(e, e.tried ? 'offline' : 'failed', 'Canceled.');
}
// What was written goes along with the current address of a conversation.
export function follow(account, from, to) {
  for (const e of entries)
    if (e.account === account && e.place === from) {
      e.place = to;
      // One that may have arrived is only recognized if it is repeated as it was.
      if (!e.tried) Object.assign(e, { chat: to, target: undefined });
    }
  for (const map of [drafts, lanes]) {
    const value = map.get(account + '\n' + from);
    if (!value) continue;
    map.delete(account + '\n' + from);
    map.set(account + '\n' + to, value);
    if (value.chat) value.chat = { ...value.chat, id: to, target: undefined };
  }
  remember();
  document.dispatchEvent(new CustomEvent('moved', { detail: { account, from, to } }));
}
// An earlier version kept the name of the account.
export function adopt({ id, key }) {
  for (const e of entries) if (e.account === id) e.account = key;
}

async function upload(e) {
  let id,
    offset = 0;
  while (offset < e.file.size && !e.canceled) {
    let buf;
    try {
      buf = new Uint8Array(await e.file.slice(offset, offset + piece).arrayBuffer());
    } catch {
      throw Object.assign(Error('Could not read this file. Choose it again.'), { rejected: true });
    }
    let raw = '';
    for (let i = 0; i < buf.length; i += 8192) raw += String.fromCharCode(...buf.subarray(i, i + 8192));
    const args = { account: e.account, name: e.file.name, size: e.file.size, offset, upload: id };
    const began = Date.now();
    try {
      ({ upload: id, offset } = await call('attachments.upload', { ...args, data: btoa(raw) }));
      piece = Date.now() - began < 3000 ? large : small;
    } catch (error) {
      if (e.canceled) return;
      // The piece arrived before, and only its answer was lost.
      const next = /next offset is (\d+)/.exec(error.message);
      if (next) offset = Number(next[1]);
      else if (error.rejected) throw error;
      else {
        piece = small;
        change(e, 'offline');
        await pause(2000);
        continue;
      }
    }
    if (e.canceled) return;
    e.progress = offset / e.file.size;
    change(e, 'uploading');
  }
  return id;
}
// Undefined if the service never heard of this message.
async function outcome(e) {
  for (;;)
    try {
      const receipt = await call('messages.status', { account: e.account, key: e.key });
      if (receipt.status !== 'pending or unknown') return receipt;
      change(e, 'sending');
      await pause(3000);
    } catch (error) {
      if (error.message === 'Operation not found.') return;
      if (error.rejected) throw error;
      change(e, 'offline');
      await pause(2000);
    }
}
function settle(e, receipt) {
  if (receipt.status === 'accepted') {
    e.result = receipt;
    // The first message tells the address of a new conversation.
    if (e.target || receipt.chat !== e.place) follow(e.account, e.place, receipt.chat);
    change(e, 'sent');
    entries.splice(entries.indexOf(e), 1);
  } else if (receipt.status === 'refused') change(e, 'failed', receipt.error);
  else {
    change(e, 'unsure');
    void confirm(e);
  }
}
// The provider sometimes confirms much later.
async function confirm(e) {
  while (entries.includes(e)) {
    await pause(10000);
    try {
      const receipt = await call('messages.status', { account: e.account, key: e.key });
      if (entries.includes(e) && ['accepted', 'refused'].includes(receipt.status)) return settle(e, receipt);
    } catch {
      /* A lost response is not a reason to send again. */
    }
  }
}
async function deliver(e) {
  // After a lost answer, the first request may still be at work.
  let lost = false;
  // The service never repeats a message with the same key, so a lost answer may be asked again.
  while (!e.canceled) {
    let failure = {};
    try {
      if (e.file && !e.upload) {
        change(e, 'uploading');
        e.upload = await upload(e);
        if (e.canceled) return;
      }
      e.tried = true;
      change(e, 'sending');
      const { account, chat, target, text, key, upload: file, reply } = e;
      const args = { account, chat, target, text, key, upload: file, ...(reply && { message: reply.id }) };
      const receipt = await call(reply ? 'messages.reply' : 'messages.send', args);
      if (receipt.status !== 'pending or unknown') return settle(e, receipt);
    } catch (error) {
      if (error.uncertain) return settle(e, { status: 'unknown' });
      failure = error;
    }
    const { rejected, message } = failure;
    // A restart of the service takes the uploads with it.
    const again = message === 'Upload unavailable.';
    if (rejected && !lost && !again && !/already in progress/.test(message))
      return change(e, 'failed', message);
    const receipt = await outcome(e).catch(() => ({ status: 'unknown' }));
    if (receipt) return settle(e, receipt);
    // Nothing left. The service never heard of this message.
    e.tried = false;
    if (e.canceled) return change(e, 'failed', 'Canceled.');
    if (again) e.upload = undefined;
    else if (rejected) return change(e, 'failed', message);
    lost ||= !rejected;
  }
}
export function send(message) {
  const e = { ...message, key: crypto.randomUUID(), state: 'queued', progress: 0 };
  const lane = e.account + '\n' + e.place;
  entries.push(e);
  const work = (lanes.get(lane) ?? Promise.resolve()).then(() => entries.includes(e) && deliver(e));
  lanes.set(lane, work);
  change(e, 'queued');
}
export function retry(e) {
  discard(e);
  const { account, chat, target, place, label, kind, text, file, reply } = e;
  send({ account, chat, target, place, label, kind, text, file, reply });
}

for (const e of JSON.parse(sessionStorage.getItem(stored) || '[]')) {
  // An earlier version only kept the place.
  const chat = e.target ? undefined : e.place;
  entries.push({ ...e, chat, state: 'unsure', tried: true, text: '', progress: 0 });
  void confirm(entries.at(-1));
}
addEventListener('beforeunload', (event) => {
  if (drafts.size || entries.some((e) => e.state !== 'unsure')) event.preventDefault();
});
