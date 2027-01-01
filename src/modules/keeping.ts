import { check, providerNames, type Account, type Provider } from '../core/model.ts';
import type { Store } from '../core/store.ts';
import { canonical, granted, linked, observe } from './addresses.ts';

// What a chat keeps from now on. Without files, their names and sizes stay, and a person may ask for each one.
export const keeps = ['everything', 'text', 'nothing'] as const;
export type Keep = (typeof keeps)[number];
export const keepNames: Record<Keep, string> = {
  everything: 'everything',
  text: 'text only',
  nothing: 'nothing',
};
export const kinds = ['direct', 'group', 'supergroup', 'channel'] as const;
export type Kind = (typeof kinds)[number];
export const typeNames: Record<Kind, [one: string, many: string]> = {
  direct: ['Direct', 'Direct chats'],
  group: ['Group', 'Groups'],
  supergroup: ['Supergroup', 'Supergroups'],
  channel: ['Channel', 'Channels'],
};
// An inbox is always copied whole.
export const offered: Record<Provider, Kind[]> = {
  whatsapp: ['direct', 'group', 'channel'],
  telegram: [...kinds],
  email: [],
};
// Some chats, or the ones of a type without a choice of their own, also in the future. Without a list of what
// this reader may see, everything counts.
export type Scope = { chats?: string[]; kind?: Kind; allowed?: string[] };
// Without a choice of its own, a chat follows its type, and a type keeps everything.
export type Choice = Keep | 'default';
type Move = { chat: string; from: Keep; to: Keep };
export type Plan = { chats?: string[]; scopes: string[]; choice: Choice; moves: Move[]; stops: boolean };
// Why a file that nobody asked for is not here.
export const leftOut = 'not downloaded';

export function kindOf(id: string, kind?: string | null): Kind {
  if (kind === 'channel' || id.endsWith('@newsletter')) return 'channel';
  if (kind === 'supergroup' || kind === 'gigagroup') return 'supergroup';
  if (kind === 'group' || id.endsWith('@g.us')) return 'group';
  return 'direct';
}
export const chosen = (s: Store, account: string) =>
  new Map(
    s
      .all<{ scope: string; keep: Keep }>('SELECT scope,keep FROM keeping WHERE account=?', account)
      .map(({ scope, keep }) => [scope, keep]),
  );
export function keepOf(s: Store, a: Account, chat: string, kind?: string | null): Keep {
  kind ??= s.one<{ kind: string }>('SELECT kind FROM chats WHERE account=? AND chat=?', a.id, chat)?.kind;
  const type = kindOf(chat, kind);
  const found = s.one<{ keep: Keep }>(
    'SELECT keep FROM keeping WHERE account=? AND scope IN (?,?) ORDER BY scope=? LIMIT 1',
    a.id,
    chat,
    type,
    type,
  );
  return found?.keep ?? 'everything';
}
// A person may still have two conversations here, and one choice is for both. These are the other ones.
function twins(s: Store, a: Account, { chats = [], allowed }: Scope) {
  return [...linked(a, chats)]
    .filter(([one, other]) => canonical(s, a, one) !== canonical(s, a, other))
    .map(([, other]) => other)
    .filter((id) => !chats.includes(id) && (!allowed || allowed.includes(id)));
}
// Bind the addresses that the provider already knows. A problem here never holds a message back.
export function relate(s: Store, a: Account, ids: Iterable<string>) {
  const links = linked(a, ids);
  for (const [one, other] of links)
    try {
      observe(s, a, one, other);
      share(s, a, [one, other]);
    } catch {
      // Without a readable profile there is no telling who could see the result. Keep them apart.
    }
  return links;
}
// The provider may only tell later that two conversations are of one person. A choice for one of them then reaches
// the other where it keeps more. One that keeps less waits for a person: the number may have a new owner.
function share(s: Store, a: Account, ids: string[]) {
  const found = s.all<{ scope: string; keep: Keep }>(
    'SELECT scope,keep FROM keeping WHERE account=? AND scope IN (?,?)',
    a.id,
    ...ids,
  );
  if (found.length !== 1) return;
  const [{ scope, keep }] = found,
    other = ids.find((id) => id !== scope)!;
  const more = keeps.indexOf(keep) < keeps.indexOf(keepOf(s, a, other));
  if (!more || canonical(s, a, scope) === canonical(s, a, other) || granted(a, ids)) return;
  s.tx(() => {
    s.run('INSERT INTO keeping VALUES(?,?,?)', a.id, other, keep);
    align(s, a, [other]);
  });
}
// The known chats in this scope, or all of them.
export function within(s: Store, a: Account, { chats, kind }: Scope, others: string[] = []) {
  const wanted = chats && new Set([...chats, ...others]),
    known = chosen(s, a.id);
  const found = s
    .all<{ chat: string; kind: string | null }>('SELECT chat,kind FROM chats WHERE account=?', a.id)
    .map((r) => ({ chat: r.chat, type: kindOf(r.chat, r.kind) }))
    .filter((r) => (wanted ? wanted.has(r.chat) : !kind || (r.type === kind && !known.has(r.chat))));
  const here = new Set(found.map((r) => r.chat));
  check(!chats?.some((id) => !here.has(id)), 'Conversation not found.');
  return found;
}
export function plan(s: Store, a: Account, scope: Scope, choice: Choice): Plan {
  const { chats, kind } = scope;
  check(a.provider !== 'email', 'An inbox is always copied whole.');
  check(!chats?.length !== !kind, 'Choose some chats or one type of chat.');
  check(!kind || offered[a.provider].includes(kind), providerNames[a.provider] + ' has no such chats.');
  const known = chosen(s, a.id),
    others = twins(s, a, scope);
  const moves = within(s, a, scope, others).map(({ chat, type }) => ({
    chat,
    from: known.get(chat) ?? known.get(type) ?? 'everything',
    to: choice === 'default' ? ((chats && known.get(type)) ?? 'everything') : choice,
  }));
  const stops = choice === 'nothing' || moves.some((m) => m.to === 'nothing');
  return { chats, scopes: chats ? [...chats, ...others] : [kind!], choice, moves, stops };
}
// Also tells what is still here from chats that keep no files. Only the ones that the person named count.
export function choose(s: Store, a: Account, { chats, scopes, choice, moves }: Plan) {
  return s.tx(() => {
    for (const scope of scopes)
      if (choice === 'default') s.run('DELETE FROM keeping WHERE account=? AND scope=?', a.id, scope);
      else s.run('INSERT OR REPLACE INTO keeping VALUES(?,?,?)', a.id, scope, choice);
    const all = moves.map((m) => m.chat);
    const files = align(s, a, all);
    const without = (chats ?? all).filter((chat) => keepOf(s, a, chat) !== 'everything');
    const here = s.one<Files>(
      `SELECT count(*) files,coalesce(sum(bytes),0) bytes FROM messages
 WHERE account=? AND bytes>0 AND chat IN (SELECT value FROM json_each(?))`,
      a.id,
      JSON.stringify(without),
    )!;
    return { ...files, here };
  });
}
type Files = { files: number; bytes: number };
// Make the queue of these chats follow what they keep.
export function align(s: Store, a: Account, chats: string[]) {
  const all = chats.filter((chat) => keepOf(s, a, chat) === 'everything'),
    whole = new Set(all),
    others = chats.filter((chat) => !whole.has(chat));
  const files = {
    queued: change(s, a, all, "download='skipped'", 'pending', "json_remove(data,'$.media.error')"),
    leftOut: change(
      s,
      a,
      others,
      // The ones that a person asked for still come.
      `download IN ('pending','failed') AND NOT EXISTS (SELECT 1 FROM attempts t
 WHERE t.account=messages.account AND t.chat=messages.chat AND t.id=messages.id AND t.tries<0)`,
      'skipped',
      `json_set(data,'$.media.error','${leftOut}')`,
    ),
  };
  s.run(
    'DELETE FROM attempts WHERE account=? AND tries>=0 AND chat IN (SELECT value FROM json_each(?))',
    a.id,
    JSON.stringify(others),
  );
  return files;
}
// Something that ignores the choices, such as an earlier version, may have left files in the queue.
export function realign(s: Store, a: Account) {
  if (!chosen(s, a.id).size) return;
  const chats = within(s, a, {}).map((r) => r.chat);
  s.tx(() => align(s, a, chats));
}
function change(s: Store, a: Account, chats: string[], from: string, to: string, data: string) {
  const list = JSON.stringify(chats),
    where = 'account=? AND chat IN (SELECT value FROM json_each(?)) AND ' + from;
  const found = s.one<Files>(
    `SELECT count(*) files,coalesce(sum(json_extract(data,'$.media.size')),0) bytes FROM messages WHERE ${where}`,
    a.id,
    list,
  )!;
  if (!found.files) return found;
  s.run(
    `INSERT INTO pages(account,chat,day) SELECT DISTINCT account,chat,day FROM messages WHERE ${where}
 ON CONFLICT(account,chat,day) DO UPDATE SET dirty=1`,
    a.id,
    list,
  );
  s.run(`UPDATE messages SET download='${to}',revision=revision+1,data=${data} WHERE ${where}`, a.id, list);
  return found;
}
