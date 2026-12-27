// When this browser last showed each conversation. It stays here. The provider never knows.
function read() {
  try {
    return JSON.parse(localStorage.getItem('visits')) ?? {};
  } catch {
    return {};
  }
}
const write = (all) => localStorage.setItem('visits', JSON.stringify(all));
function known(account) {
  const all = read();
  // Whatever was here before the first visit is not news.
  if (!all[account]) write({ ...all, [account]: { first: Date.now(), chats: {} } });
  return all[account] ?? read()[account];
}
export function lastVisit(account, chat) {
  const { first, chats } = known(account);
  return Math.max(first, chats[chat] ?? 0);
}
export function visit(account, chat, at) {
  if (at <= lastVisit(account, chat)) return;
  const mine = known(account);
  const chats = Object.entries({ ...mine.chats, [chat]: at }).sort(([, a], [, b]) => b - a);
  // The oldest ones become part of the first visit.
  const first = Math.max(mine.first, ...chats.slice(300).map(([, time]) => time));
  write({ ...read(), [account]: { first, chats: Object.fromEntries(chats.slice(0, 300)) } });
}
