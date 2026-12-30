import type { Reaction, ReactionChange, Reactor, RecordData } from '../core/model.ts';

// What people react with most. The first ones are at hand before the others.
export const usual = [
  ...['👍', '❤️', '😂', '😮', '😢', '🙏', '🔥', '🤣', '👏', '😁', '🎉', '💯', '😍', '🥰', '🤔', '👀'],
  ...['✅', '👌', '🤝', '💪', '🙌', '🤞', '👋', '👎', '😊', '😉', '😘', '😎', '🤩', '🥳', '😅', '😇'],
  ...['🤗', '🤪', '😋', '😬', '🙄', '😴', '😭', '😡', '🤯', '😱', '💔', '💙', '💚', '💛', '💜', '🤍'],
  ...['🌹', '⭐', '✨', '⚡', '🚀', '🏆', '⚽', '🎁', '🎂', '🍻', '☕', '🎵', '💡', '📌', '💩', '🤡'],
];
// Many keyboards leave out the mark that asks for color, and Telegram never writes it.
const plain = (emoji: string) => emoji.replaceAll('\ufe0f', '');
export const sameEmoji = (one: string, other: string) => plain(one) === plain(other);
// One emoji with its color, or nothing if the text is anything else.
export function asEmoji(text: string) {
  const typed = text.trim();
  const colored = plain(typed).replace(
    /(?!\p{Emoji_Presentation})\p{Extended_Pictographic}(?!\p{Emoji_Modifier})/gu,
    '$&\ufe0f',
  );
  return [typed, colored].find((emoji) => /^\p{RGI_Emoji}$/v.test(emoji));
}

const own = ({ id }: Reactor) => id === 'me';
type Single = Extract<ReactionChange, { type: 'actor' }>;
const time = (event: Single) => event.actor.at ?? event.observedAt;
const server = ({ id }: Reactor) => id.split('@')[1];

// Rebuild the current WhatsApp state in provider order. A late event may fill
// a gap in the timeline without replacing a more recent change by that actor.
function current(events: ReactionChange[]) {
  const active = new Map<string, { actor: Reactor; emoji: string }>();
  for (const e of events) {
    if (e.type !== 'actor') continue;
    if (e.emoji) active.set(e.actor.id, { actor: e.actor, emoji: e.emoji });
    else active.delete(e.actor.id);
  }
  const groups = new Map<string, Reaction>();
  for (const { actor, emoji } of active.values()) {
    const group: Reaction = groups.get(plain(emoji)) ?? { emoji, count: 0, actors: [] };
    group.count++;
    group.actors.push(actor);
    groups.set(plain(emoji), group);
  }
  return [...groups.values()];
}

// The two providers expose different evidence. In particular a list of recent
// Telegram actors is not a complete set of individual additions and removals.
export function applyReaction(m: RecordData, change: ReactionChange) {
  const history = m.reactionHistory ?? [];
  if (change.type === 'snapshot') {
    // A partial one is alike for everybody, so it never tells which reaction is the own one.
    if (change.partial)
      for (const { emoji, count, actors } of change.reactions) {
        const mine = m.reactions?.find((r) => r.emoji === emoji)?.actors.find(own);
        if (mine && actors.length < count && !actors.some(own)) actors.push(mine);
      }
    const last = history.at(-1);
    if (last && last.observedAt > change.observedAt) return false;
    if (!last && !change.reactions.length) return false;
    if (
      last?.type === 'snapshot' &&
      !!last.partial === !!change.partial &&
      JSON.stringify(last.reactions) === JSON.stringify(change.reactions)
    )
      return false;
    history.push(change);
    m.reactions = change.reactions;
  } else {
    const { actor, eventId, emoji } = change;
    // The same event may name a person by the other kind of address. Its ID proves nothing between two of the
    // same kind, because whoever sends it chooses it.
    const same = history.find(
      (e) =>
        e.type === 'actor' &&
        (e.actor.id === actor.id
          ? (eventId && e.eventId === eventId) || (actor.at && actor.at === e.actor.at && emoji === e.emoji)
          : eventId && e.eventId === eventId && server(e.actor) !== server(actor)),
    );
    if (same?.type === 'actor') {
      // The raw upsert can add a push name to an earlier socket event.
      if (same.actor.name || !actor.name || same.actor.id !== actor.id) return false;
      same.actor.name = actor.name;
    } else {
      const next = history.findIndex((e) => e.type === 'actor' && time(e) > time(change));
      const index = next < 0 ? history.length : next;
      const before = history.findLast((e, i) => i < index && e.type === 'actor' && e.actor.id === actor.id);
      if (before?.type === 'actor' && before.emoji === emoji && !actor.at) return false;
      history.splice(index, 0, change);
    }
    m.reactions = current(history);
  }
  m.reactionHistory = history;
  return true;
}

function label(a: Reactor) {
  return a.id === 'me' ? 'Me' : a.name || a.id;
}
export function reactionSummary(groups: Reaction[], partial = false) {
  return (
    groups
      .map(({ emoji, count, actors }) => {
        const names = actors.map(label).join(', ');
        if (count === 1 && names) return emoji + ' ' + names;
        return emoji + ' × ' + count + (names ? ' (' + names + ')' : '');
      })
      .join(' · ') || (partial ? 'None reported' : 'None active')
  );
}
export function reactionDetails(history: ReactionChange[]) {
  const previous = new Map<string, string>();
  return history.map((e) => {
    const observed = 'Observed ' + new Date(e.observedAt).toISOString();
    if (e.type === 'snapshot') {
      const dates = e.reactions.flatMap((g) =>
        g.actors
          .filter((a) => a.at)
          .map((a) => label(a) + ' ' + g.emoji + ' at ' + new Date(a.at!).toISOString()),
      );
      return (
        observed +
        (e.partial ? ' (partial)' : '') +
        ' · ' +
        reactionSummary(e.reactions, e.partial) +
        (dates.length ? ' · ' + dates.join(', ') : '')
      );
    }
    const { actor, emoji } = e;
    const date = actor.at ? new Date(actor.at).toISOString() : observed;
    const old = previous.get(actor.id);
    if (emoji) previous.set(actor.id, emoji);
    else previous.delete(actor.id);
    const action = !emoji
      ? 'removed ' + (old || 'a reaction')
      : old && old !== emoji
        ? 'changed ' + old + ' to ' + emoji
        : 'reacted ' + emoji;
    return date + ' · ' + label(actor) + ' ' + action;
  });
}
