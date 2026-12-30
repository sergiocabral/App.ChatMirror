import { attempt, button, call, el, input, muted, pieces, tell } from './ui.js';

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
// now, `anchor` its button, `label` the name of the conversation, and `done` shows what the service kept.
export function reactionPicker({ account, chat, label, find, anchor, within, done }) {
  const box = el('div', 'reactions'),
    note = muted('');
  box.popover = 'auto';
  box.role = 'dialog';
  box.ariaLabel = 'React';
  // The focus waits here for the emojis.
  box.tabIndex = -1;
  note.role = 'status';
  // What the conversation takes, the message in front and whether all of the emojis show.
  let taken, now, whole;
  // Where they are, since when, and when the press under way began.
  let spot, since, down;
  const isOpen = () => box.matches(':popover-open');
  // Telegram Premium allows more than one. A star that was paid for cannot be taken back.
  const own = () =>
    (find(now.id)?.reactions ?? [])
      .filter((r) => isOwn(r) && !r.emoji.startsWith('paid:'))
      .map((r) => face(r.emoji));

  const other = input('text', 'Another emoji');
  other.ariaLabel = 'Another emoji';
  const use = button('React', () => other.value.trim() && choose(other.value.trim()), 'primary');
  use.type = 'submit';
  const form = el('form', 'row', other, use);
  form.onsubmit = (e) => e.preventDefault();

  // What stays when an own one leaves. Only one can be sent from here, so more than that leave together.
  function without(emoji) {
    const others = own().filter((one) => one !== emoji);
    return others.length === 1 && taken.emojis.includes(others[0]) ? others[0] : 'none';
  }
  function press(emoji) {
    // It may have come just now under a finger, or a key, that was meant for something else.
    if ((down ?? performance.now()) - since < 250) return;
    return choose(own().includes(emoji) ? without(emoji) : emoji);
  }
  function option(emoji, title) {
    const b = button(emoji, () => press(emoji), 'emoji symbol');
    b.classList.toggle('word', emoji === 'Custom');
    b.ariaPressed = String(!!title);
    b.title = title;
    return b;
  }
  function draw() {
    const mine = taken ? own() : [],
      { emojis = [], any } = taken ?? {},
      most = emojis.slice(0, whole ? undefined : 6);
    // The own ones are always there, and the others stay in their places.
    const more = mine.filter((emoji) => !most.includes(emoji));
    const shown = [...(whole ? most : most.slice(0, 6 - more.length)), ...more];
    const text = !taken ? 'Loading…' : !shown.length && 'This chat takes no reactions from here.';
    if (text) tell(note, text);
    box.ariaBusy = String(!!now.busy);
    box.classList.toggle('whole', whole);
    pieces(box, [
      ['note', !!text && 1, () => note],
      [
        'emojis',
        shown.length > 0 && [shown, mine],
        (old) => {
          since = performance.now();
          return pieces(
            old ?? el('div', 'emojis'),
            shown.map((emoji) => {
              const several = mine.length > 1 && without(emoji) === 'none';
              const title = mine.includes(emoji) ? 'Remove your reaction' + (several ? 's' : '') : '';
              return [emoji, [title], () => option(emoji, title)];
            }),
          );
        },
      ],
      [
        'more',
        !whole && emojis.some((emoji) => !shown.includes(emoji)) && 1,
        () => button('More', all, 'text-btn'),
      ],
      ['other', whole && any && 1, () => form],
    ]);
  }
  function all() {
    whole = true;
    draw();
    place();
    // The second press of two may take half a second.
    since = performance.now() + 250;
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
  // A slow finger was there before it lifts. A key and a screen reader only have the click.
  box.onpointerdown = () => {
    down = performance.now();
  };
  box.onclick = () => {
    down = undefined;
  };
  box.onkeydown = (e) => {
    // The key that opened them may still be down.
    if (e.repeat && e.key === 'Enter') return e.preventDefault();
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
    const b = anchor(now.id),
      smile = b?.getBoundingClientRect(),
      view = within.getBoundingClientRect();
    // The keyboard of a phone may push away the message while the person types.
    const gone =
      smile && document.activeElement !== other && (smile.bottom < view.top || smile.top > view.bottom);
    if (!smile || gone) return box.hidePopover();
    const { offsetWidth: width, offsetHeight: height } = box,
      bubble = b.closest('article').getBoundingClientRect();
    // A new reaction pushes the button aside and makes the message taller, and the emojis stay.
    if (now.wide !== innerWidth)
      Object.assign(now, { wide: innerWidth, x: smile.left + smile.width / 2, tall: bubble.height });
    const below = smile.bottom + 6,
      above = bubble.bottom - now.tall - height - 6;
    // Above, the message can still be read, unless it is a long one. What the person writes with stays free,
    // but the whole list may cover it when there is no room above.
    const end = whole && above < 8 ? innerHeight : view.bottom;
    const top = below + height + 8 <= end ? below : above >= 8 ? above : smile.top - height - 6;
    const left = Math.min(now.x - width / 2, innerWidth - width - 8);
    box.style.top = Math.max(8, Math.min(top, innerHeight - height - 8)) + 'px';
    box.style.left = Math.max(8, left) + 'px';
    if (spot !== box.style.cssText) since = performance.now();
    spot = box.style.cssText;
  }
  // The browser would say of the button of every message that it is open.
  const expand = (on) => {
    const b = anchor(now.id);
    if (b) b.ariaExpanded = String(on);
  };
  box.onbeforetoggle = (e) => expand(e.newState === 'open');
  box.ontoggle = (e) => {
    const { activeElement } = document;
    // The button that had the focus may have been made again, or have left.
    if (e.newState === 'closed' && (activeElement === document.body || box.contains(activeElement)))
      (anchor(now.id) ?? within).focus({ preventScroll: true });
  };
  async function load() {
    const here = now,
      to = chat();
    try {
      const answer = await call('chats.reactions', { account, chat: to });
      // Whoever closes them and comes back meanwhile asks twice.
      if (to !== chat() || taken) return;
      taken = answer;
    } catch (e) {
      // Nobody waits for this one anymore.
      if (now !== here || taken || !isOpen()) return;
      box.hidePopover();
      throw e;
    }
    if (!isOpen()) return;
    draw();
    place();
    if (box.contains(document.activeElement)) start();
  }
  async function choose(emoji) {
    const here = now,
      to = chat(),
      name = label();
    if (here.busy) return;
    here.busy = true;
    box.ariaBusy = 'true';
    try {
      await call('messages.react', { account, chat: to, message: here.id, emoji });
      if (now === here) box.hidePopover();
    } catch (e) {
      here.tried = emoji;
      // The person may be somewhere else by now.
      throw to === chat() && box.isConnected ? e : Error('Not reacted to ' + name + '. ' + e.message);
    } finally {
      here.busy = false;
      if (now === here) box.ariaBusy = 'false';
    }
    // It was accepted, whatever happens here.
    await done().catch(() => {});
  }
  return {
    box,
    place,
    // The message in front, while the emojis are open.
    get message() {
      return isOpen() ? now.id : undefined;
    },
    toggle(id, e) {
      // The browser would only open or close it.
      e.preventDefault();
      const again = isOpen() && now.id === id;
      if (isOpen()) box.hidePopover();
      if (again) return;
      now = { id };
      whole = false;
      other.value = '';
      draw();
      // The keyboard goes back and forth between them and this button.
      box.showPopover({ source: anchor(id) });
      place();
      since = performance.now();
      box.focus();
      if (taken) start();
      else void attempt(load);
    },
    // The messages changed.
    update() {
      if (!isOpen()) return;
      // What nobody confirmed is there after all, and another try would take it away again.
      if (now.tried && face(now.tried) === (own().join() || 'none')) return box.hidePopover();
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
