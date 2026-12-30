import { attempt, button, call, el, input, muted, pieces } from './ui.js';

// Telegram leaves out the mark that asks for color, and an emoji of its own only has a number.
export const face = (emoji) =>
  emoji.startsWith('custom:')
    ? 'Custom'
    : emoji
        .replace('paid:', '')
        .replace(
          /(?!\p{Emoji_Presentation})\p{Extended_Pictographic}(?!\p{Emoji_Modifier}|\ufe0f)/gu,
          '$&\ufe0f',
        );
export const isOwn = (reaction) => reaction.actors.some((actor) => actor.id === 'me');

// The emojis of one conversation, beside the message that a person reacts to. `find` gives a message as it is
// now, `anchor` its button, and `done` shows what the service kept.
export function reactionPicker({ account, chat, find, anchor, within, done }) {
  const box = el('div', 'reactions');
  box.popover = 'auto';
  box.role = 'dialog';
  box.ariaLabel = 'React';
  // What the conversation takes, the message in front and whether all of the emojis show.
  let taken, now, whole;
  const isOpen = () => box.matches(':popover-open');
  const own = () => {
    const reaction = find(now.id)?.reactions?.find(isOwn);
    return reaction && face(reaction.emoji);
  };

  const other = input('text', 'Another emoji');
  other.ariaLabel = 'Another emoji';
  const use = button('React', () => other.value.trim() && choose(other.value), 'primary');
  use.type = 'submit';
  const form = el('form', 'row', other, use);
  form.onsubmit = (e) => e.preventDefault();

  function option(emoji, on) {
    // The same one again takes it away.
    const b = button(emoji, () => choose(on ? 'none' : emoji), 'emoji symbol');
    b.ariaPressed = String(on);
    if (on) b.title = 'Remove your reaction';
    return b;
  }
  function draw() {
    const mine = own(),
      { emojis = [], any } = taken ?? {};
    let shown = whole ? emojis : emojis.slice(0, 6);
    if (mine && !shown.includes(mine)) shown = [mine, ...(whole ? shown : shown.slice(0, 5))];
    box.ariaBusy = String(!!now.busy);
    box.classList.toggle('whole', whole);
    pieces(box, [
      ['wait', !taken && 1, () => muted('Loading…')],
      ['none', taken && !shown.length && 1, () => muted('This chat takes no reactions.')],
      [
        'emojis',
        shown.length > 0 && [shown, mine],
        (old) =>
          pieces(
            old ?? el('div', 'emojis'),
            shown.map((emoji) => {
              const on = emoji === mine;
              return [emoji, [on], () => option(emoji, on)];
            }),
          ),
      ],
      ['more', !whole && emojis.length > 6 && 1, () => button('More', all, 'text-btn')],
      ['other', whole && any && 1, () => form],
    ]);
  }
  function all() {
    whole = true;
    draw();
    place();
    start();
  }
  // Tab stops once at the emojis. The arrows go from one to the next.
  const each = () => [...box.querySelectorAll('.emoji')];
  function start() {
    (box.querySelector('.emoji[aria-pressed=true]') ?? box.querySelector('.emoji'))?.focus();
  }
  box.addEventListener('focusin', ({ target }) => {
    if (target.matches('.emoji')) for (const b of each()) b.tabIndex = b === target ? 0 : -1;
  });
  box.onkeydown = (e) => {
    const list = each(),
      from = list.indexOf(document.activeElement);
    if (from < 0) return;
    const line = Math.max(
      0,
      list.findIndex((b) => b.offsetTop > list[0].offsetTop),
    );
    const steps = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: line, ArrowUp: -line };
    const to = { ...steps, Home: -from, End: list.length - 1 - from }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    list[from + to]?.focus();
  };

  // Beside the button, wherever the message is by now.
  function place() {
    if (!isOpen()) return;
    const spot = anchor(now.id)?.getBoundingClientRect(),
      view = within.getBoundingClientRect();
    // The keyboard of a phone may push away the message while the person types.
    const gone =
      spot && document.activeElement !== other && (spot.bottom < view.top || spot.top > view.bottom);
    if (!spot || gone) return box.hidePopover();
    const { offsetWidth: width, offsetHeight: height } = box;
    const below = spot.bottom + 6;
    const top = below + height + 8 <= innerHeight ? below : spot.top - height - 6;
    const left = Math.min(spot.left + (spot.width - width) / 2, innerWidth - width - 8);
    box.style.top = Math.max(8, top) + 'px';
    box.style.left = Math.max(8, left) + 'px';
  }
  box.ontoggle = (e) => {
    // The button that had the focus may have been made again.
    if (e.newState === 'closed' && document.activeElement === document.body)
      anchor(now?.id)?.focus({ preventScroll: true });
  };
  async function load() {
    const to = chat();
    try {
      const answer = await call('chats.reactions', { account, chat: to });
      if (to !== chat()) return;
      taken = answer;
    } catch (e) {
      if (to === chat()) box.hidePopover();
      throw e;
    }
    if (!isOpen()) return;
    draw();
    place();
    start();
  }
  async function choose(emoji) {
    const here = now;
    if (here.busy) return;
    here.busy = true;
    box.ariaBusy = 'true';
    try {
      await call('messages.react', { account, chat: chat(), message: here.id, emoji });
      if (now === here) box.hidePopover();
    } finally {
      here.busy = false;
      if (now === here) box.ariaBusy = 'false';
    }
    await done();
  }
  return {
    box,
    place,
    toggle(id, e) {
      // The browser would only open or close it.
      e.preventDefault();
      if (isOpen() && now.id === id) return box.hidePopover();
      now = { id };
      whole = false;
      other.value = '';
      draw();
      if (!isOpen()) box.showPopover();
      place();
      if (taken) start();
      else void attempt(load);
    },
    // The messages changed.
    update() {
      if (!isOpen()) return;
      draw();
      place();
    },
    // Another conversation takes other ones.
    reset() {
      taken = undefined;
      if (isOpen()) box.hidePopover();
    },
  };
}
