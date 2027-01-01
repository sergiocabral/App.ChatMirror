import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { chromium, type BrowserContextOptions, type Page, type Request, type Route } from 'playwright';
import { access, profiles, setProfile } from '../src/core/access.ts';
import { observe } from '../src/modules/addresses.ts';
import { ImapServer } from './imap-fixture.ts';
import { until } from './until.ts';
import { fixture } from './web-fixture.ts';

const phone = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true };
async function open(t: TestContext, options: BrowserContextOptions = {}) {
  const service = await fixture(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1180, height: 760 }, ...options });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error' && !msg.text().includes('Failed to load resource')) errors.push(msg.text());
  });
  const url = await service.start();
  await page.goto(url);
  const card = (id: string) =>
    page.locator('.account').filter({ has: page.locator('.alias').getByText(id, { exact: true }) });
  await card('studio').waitFor();
  const click = (name: string) => page.getByRole('button', { name, exact: true }).first().click();
  const contact = (name: string) => page.locator('.contact').filter({ hasText: name }).first();
  return {
    ...service,
    page,
    url,
    errors,
    click,
    card,
    contact,
    bubbles: page.locator('.feed .bubble'),
    box: page.getByLabel('Message', { exact: true }),
    dialog: page.locator('dialog'),
    toast: page.locator('#toast'),
    // The account whose chats are open.
    selected: page.getByLabel('Account', { exact: true }).locator('option:checked'),
    chats: async (id: string, name?: string) => {
      await card(id).getByText('Open chats').click();
      if (name) await contact(name).click();
    },
    attach: (name: string, buffer = Buffer.from('Notes')) =>
      page.locator('input[type=file]').setInputFiles({ name, mimeType: 'text/plain', buffer }),
    left: (text: string) => page.locator('.bubble.mine:not(.leaving, .stuck)').filter({ hasText: text }),
    fits: async () =>
      assert.ok(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth <= innerWidth &&
            document.body.scrollHeight <= innerHeight + 1,
        ),
      ),
  };
}
// What the page asks from the service passes through here, one operation at a time.
const intercept = (page: Page, op: string, act: (route: Route) => Promise<void>) =>
  page.route('**/api', (route) => (route.request().postDataJSON().op === op ? act(route) : route.fallback()));
// Keeps the next answer to this operation on its way, until the test lets it arrive, or loses it.
async function hold(page: Page, op: string, lost = false) {
  const { promise, resolve } = Promise.withResolvers<void>();
  let first = true;
  await intercept(page, op, async (route) => {
    if (!first) return route.fallback();
    first = false;
    const response = await route.fetch();
    await promise;
    await (lost ? route.abort() : route.fulfill({ response }));
  });
  return async () => {
    const mine = (r: Request) => r.postDataJSON()?.op === op;
    const over = lost ? page.waitForEvent('requestfailed', mine) : page.waitForEvent('requestfinished', mine);
    resolve();
    await over;
    await page.waitForTimeout(100);
  };
}
// Loses the next answers to these operations.
async function lose(page: Page, ...ops: string[]) {
  for (const op of ops) {
    let first = true;
    await intercept(page, op, (route) => {
      if (!first) return route.fallback();
      first = false;
      return route.abort();
    });
  }
}
// After this, the page knows what the service knew when it began. It asks when the person comes back to it.
async function round(page: Page) {
  const asked = page.waitForRequest((r) => r.postDataJSON()?.op === 'overview');
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await (await (await asked).response())!.finished();
  await page.waitForTimeout(100);
}
const minutes = (n: number) => Date.now() + n * 60000;
const incoming = (id: string, text: string, more: object = {}) => ({
  chat: { id: 'room-3', name: 'Maya Chen', kind: 'direct' },
  id,
  at: Date.now(),
  text,
  from: 'Maya',
  mine: false,
  ...more,
});

test('local owner can browse, manage and send from the selected account, including on mobile', async (t) => {
  const { page, click, card, contact, bubbles, box, dialog, toast, chats, left, fits, ...rest } =
    await open(t);
  const { store, sent, hooks, errors } = rest;
  await chats('studio', 'Maya Chen');
  await bubbles.nth(49).waitFor();
  await fits();
  assert.equal(await bubbles.filter({ hasText: 'onerror' }).locator('img').count(), 0);
  // Photos show by themselves, and open whole.
  await page.waitForFunction(() => document.querySelector<HTMLImageElement>('.photo')?.naturalWidth === 1);
  await click('Open preview.png');
  await page.waitForFunction(() => document.querySelector<HTMLImageElement>('.full')?.naturalWidth === 1);
  const download = page.waitForEvent('download');
  await click('Download');
  assert.equal((await download).suggestedFilename(), 'preview.png');
  await click('Close');
  await click('Message details');
  await dialog.getByText('Reaction history').waitFor();
  await click('Close');
  // A real click scrolls to the button first, and there the page may already load them by itself.
  await page.getByRole('button', { name: 'Load older messages' }).dispatchEvent('click');
  await bubbles.nth(54).waitFor();
  await bubbles.last().getByRole('button', { name: 'Reply' }).click();
  await box.fill('line one');
  await box.press('Shift+Enter');
  await box.pressSequentially('line two');
  await box.press('Enter');
  await left('line two').getByText('See you at 10 tomorrow!').waitFor();
  assert.equal(sent[0]?.text, 'line one\nline two');
  assert.equal(sent[0]?.reply?.id, 'm54');
  assert.equal(sent[0]?.account, 'studio');
  await page.getByLabel('Account', { exact: true }).selectOption('personal');
  await contact('Maya Chen').click();
  await page.locator('.thread-head').getByText('personal').waitFor();
  await bubbles.nth(49).waitFor();
  await page
    .locator('input[type=file]')
    .setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.alloc(350000, 65) });
  await box.fill('The notes');
  await click('Send');
  await left('The notes').waitFor();
  assert.equal(sent[1]?.attachment?.name, 'notes.txt');
  assert.equal(sent[1]?.account, 'personal');
  await click('New message');
  await dialog.getByLabel('To').fill('@example');
  await click('Continue');
  await page.locator('.thread-head').getByText('New contact').waitFor();
  await box.fill('Test only');
  await click('Send');
  await dialog.getByText('Send to a new recipient?').waitFor();
  assert.equal(sent.length, 2);
  await page.route('**/api', async (route) => {
    if (route.request().postDataJSON().op === 'messages.send') {
      await route.fetch();
      await route.abort();
      return;
    }
    await route.continue();
  });
  await click('Send message');
  await left('Test only').waitFor();
  await page.unrouteAll({ behavior: 'wait' });
  assert.equal(sent.length, 3);
  assert.equal(sent[2]?.chat.id, '@example');
  await box.fill('uncertain');
  await box.press('Enter');
  await page
    .locator('.stuck')
    .getByText(/Not confirmed/)
    .waitFor();
  assert.equal(sent.length, 4);
  // A reload finds the same conversation and what was not confirmed.
  await page.reload();
  await page.locator('.thread-head').getByText('New contact').waitFor();
  await page.getByText(/sent before this page was reloaded/).waitFor();
  assert.equal(await box.isDisabled(), false);
  await click('Dismiss');
  assert.equal(await page.locator('.stuck').count(), 0);
  await click('Back to accounts');
  await click('Toggle theme');
  await page.setViewportSize({ width: 390, height: 844 });
  await card('studio').getByText('Manage').click();
  await dialog.getByLabel('Space limit in GB').fill('1.5');
  await dialog.getByLabel('Space limit in GB').press('Enter');
  await toast.getByText('Limit saved.').waitFor();
  assert.equal(store.account('studio').quota, 1.5 * 1024 ** 3);
  await chats('studio');
  await fits();
  await contact('Maya Chen').click();
  await bubbles.nth(49).waitFor();
  await fits();
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
  await hooks.studio!.receive(incoming('fresh', 'New live message'));
  await bubbles.getByText('New live message').waitFor();
  await click('Back to chats');
  await click('Back to accounts');
  await click('Settings');
  await click('Turn off this page');
  await click('Turn off');
  await page.getByText('Web interface off').waitFor();
  assert.deepEqual(errors, []);
});

test('messages leave by themselves while the person moves on, and a refusal gives the text back', async (t) => {
  const { page, click, contact, box, dialog, toast, chats, left, sent } = await open(t);
  await chats('studio', 'Maya Chen');
  // The connection holds the upload, and drops once in the middle.
  const { promise: released, resolve: release } = Promise.withResolvers<void>();
  let pieces = 0;
  await page.route('**/api', async (route) => {
    if (route.request().postDataJSON().op === 'attachments.upload' && ++pieces === 2) {
      await released;
      return route.abort();
    }
    return route.continue();
  });
  const notes = Buffer.alloc(500000, 65);
  await page
    .locator('input[type=file]')
    .setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: notes });
  await box.fill('First');
  await box.press('Enter');
  await box.fill('Second');
  await box.press('Enter');
  await box.fill('Not finished');
  await page.getByText(/Uploading/).waitFor();
  await page.getByText('Waiting for the message before').waitFor();
  await contact('Sam Rivera').click();
  assert.equal(await box.inputValue(), '');
  await contact('Maya Chen').getByText('Draft: Not finished').waitFor();
  await box.fill('To Sam');
  await box.press('Enter');
  await left('To Sam').waitFor();
  release();
  await toast.getByText('Sent to Maya Chen.').waitFor();
  await contact('Maya Chen').click();
  await left('Second').waitFor();
  assert.equal(await box.inputValue(), 'Not finished');
  assert.deepEqual(
    sent.map((s) => s.text),
    ['To Sam', 'First', 'Second'],
  );
  await box.fill('refused');
  await box.press('Enter');
  await page.getByText('Not sent. This person does not accept messages.').waitFor();
  await click('Edit');
  assert.equal(await box.inputValue(), 'refused');
  assert.equal(await page.locator('.stuck').count(), 0);
  // A number is checked before the message is written, and opens the conversation that already exists.
  await click('New message');
  await dialog.getByLabel('To').fill('12025550100');
  await click('Continue');
  await dialog.getByText('Use an international phone number.').waitFor();
  await dialog.getByLabel('To').fill('+1 (202) 555-0100');
  await dialog.getByLabel('To').press('Enter');
  await page.locator('.thread-head').getByText('Sam Rivera').waitFor();
  await left('To Sam').waitFor();
  // Or a known person by name.
  await click('New message');
  await dialog.getByLabel('To').fill('alex');
  await dialog.locator('.contact').filter({ hasText: 'Alex Kim' }).click();
  await page.locator('.thread-head').getByText('Alex Kim').waitFor();
});

test('the first message to someone keeps everything written after it', async (t) => {
  const { page, click, chats, contact, box, dialog, toast, left, sent, sessions, store, hooks, errors } =
    await open(t);
  await chats('personal');
  const recipient = async (typed: string) => {
    await click('New message');
    await dialog.getByLabel('To').fill(typed);
    await click('Continue');
  };
  await recipient('+1 (202) 555-0150');
  await page.locator('.thread-head').getByText('New contact').waitFor();
  const held = Promise.withResolvers<void>();
  await intercept(page, 'messages.send', async (route) => {
    const response = await route.fetch();
    await held.promise;
    await route.fulfill({ response });
  });
  await box.fill('First');
  await box.press('Enter');
  await click('Send message');
  await box.fill('Second');
  await box.press('Enter');
  await box.fill('Not finished');
  held.resolve();
  // The answer tells the address. The next one goes there, in order, while the person writes.
  await left('Second').waitFor();
  assert.deepEqual(
    sent.map((s) => [s.chat.id, s.text]),
    [
      ['+12025550150', 'First'],
      ['room-nina', 'Second'],
    ],
  );
  assert.equal(await box.inputValue(), 'Not finished');
  assert.ok(await box.evaluate((node) => node === document.activeElement));
  assert.equal(await page.evaluate(() => history.state.chat.id), 'room-nina');
  assert.ok(await toast.isHidden());
  await page.locator('.thread-head').getByText('Nina Park').waitFor();
  assert.equal(await page.evaluate(() => history.state.chat.label), 'Nina Park');
  await page.getByTitle('Conversation details').click();
  await dialog.getByText('room-nina').waitFor();
  await click('Close');
  await contact('Alex Kim').click();
  await contact('Nina Park').click();
  assert.equal(await box.inputValue(), 'Not finished');
  await box.fill('temporary');
  await box.press('Enter');
  await toast.getByText('This conversation does not keep a copy here.').waitFor();

  // Who gives up on a recipient stays where they were.
  const looking = Promise.withResolvers<void>();
  await intercept(page, 'recipient.find', async (route) => {
    await looking.promise;
    await route.continue();
  });
  await recipient('@example');
  await click('Close');
  const answered = page.waitForResponse(
    (r) => r.url().endsWith('/api') && r.request().postDataJSON().op === 'recipient.find',
  );
  looking.resolve();
  await answered;
  await page.waitForTimeout(200);
  assert.equal(await page.evaluate(() => history.state.chat.id), 'room-nina');
  assert.ok(await dialog.isHidden());

  // Someone writes from another address of the same person while their conversation is open.
  await click('Back to accounts');
  const phone = '12025550177@s.whatsapp.net',
    lid = '900000000177@lid';
  hooks.studio!.contacts([{ id: phone, name: 'Dora Lane', phone: '12025550177', kind: 'user' }]);
  await chats('studio');
  await page.getByLabel('Search', { exact: true }).fill('dora');
  await contact('Dora Lane').click();
  await box.fill('Hello, Dora');
  const studio = store.account('studio');
  observe(store, studio, phone, lid);
  sessions.m.ingest(studio, {
    id: 'dora',
    chat: { id: lid, name: 'Dora Lane' },
    from: 'Dora',
    mine: false,
    at: Date.now(),
    text: 'Dora here',
  });
  await page.locator('.bubble').getByText('Dora here').waitFor();
  // Also after a reload.
  assert.equal(await page.evaluate(() => history.state.chat.id), lid);
  await page.getByLabel('Search', { exact: true }).fill('');
  await contact('Alex Kim').click();
  await contact('Dora Lane').click();
  assert.equal(await box.inputValue(), 'Hello, Dora');
  await box.press('Enter');
  await left('Hello, Dora').waitFor();
  assert.equal(sent.at(-1)!.chat.id, lid);
  assert.equal(await page.locator('#connection').innerText(), 'Live');
  assert.deepEqual(errors, []);
});

test('a restart of the service or a broken line loses nothing that was written', async (t) => {
  const all = await open(t);
  const { page, url, click, chats, contact, card, box, dialog, left, attach, sent, web, sessions, store } =
    all;
  const restart = async () => {
    await web.control('web.stop', {});
    await web.control('web.start', { port: Number(new URL(url).port) });
  };
  let asked = 0;
  page.on('dialog', (d) => {
    asked++;
    void d.dismiss();
  });
  await chats('studio', 'Maya Chen');
  await box.pressSequentially('A long draft');
  await contact('Alex Kim').click();
  await box.pressSequentially('Written before the restart');
  await restart();
  await box.press('Enter');
  await left('Written before the restart').waitFor();
  assert.ok(await page.locator('#notice').isHidden());
  // Leaving would lose the draft of the other conversation.
  await page.evaluate(() => location.reload());
  await page.waitForTimeout(300);
  assert.equal(asked, 1);

  // The service restarts in the middle of a file, and then the answer to a piece gets lost.
  const content = Buffer.from(Array.from({ length: 500000 }, (_, i) => i % 251));
  const sizes: number[] = [];
  await intercept(page, 'attachments.upload', async (route) => {
    sizes.push(Buffer.from(route.request().postDataJSON().args.data, 'base64').length);
    const { files } = all.api.messenger;
    if (sizes.length === 2) for (const id of files.pending.keys()) files.remove(id);
    if (sizes.length !== 4) return route.continue();
    await route.fetch();
    return route.abort();
  });
  await attach('notes.txt', content);
  await box.fill('The notes');
  await box.press('Enter');
  await left('The notes').waitFor();
  assert.ok(sent.at(-1)!.content!.equals(content));
  // A fast line takes larger pieces, and a failure goes back to small ones.
  assert.deepEqual(sizes.slice(0, 5), [49152, 196608, 196608, 196608, 49152]);

  // The answer gets lost while the service still looks for the person. It leaves once.
  const client = sessions.client(store.account('studio')),
    { resolve } = client;
  const looking = Promise.withResolvers<void>();
  await click('New message');
  await dialog.getByLabel('To').fill('@example');
  await click('Continue');
  await page.locator('.thread-head').getByText('New contact').waitFor();
  client.resolve = async (target) => {
    await looking.promise;
    return resolve.call(client, target);
  };
  let first = true;
  await intercept(page, 'messages.send', async (route) => {
    if (!first) return route.continue();
    first = false;
    void route.fetch().catch(() => {});
    await page.waitForTimeout(300);
    await route.abort();
    setTimeout(looking.resolve, 500);
  });
  await attach('contract.txt');
  await box.fill('Please sign');
  await box.press('Enter');
  await click('Send message');
  await left('Please sign').waitFor();
  assert.equal(sent.filter((s) => s.text === 'Please sign').length, 1);
  assert.equal(await page.locator('.stuck').count(), 0);

  // The line is slow, and the person already writes to someone they know.
  const loading = Promise.withResolvers<void>();
  await intercept(page, 'messages.page', async (route) => {
    await loading.promise;
    await route.fallback();
  });
  await contact('Sam Rivera').click();
  await box.fill('refused');
  await box.press('Enter');
  await page.waitForTimeout(200);
  assert.ok(await dialog.isHidden());
  loading.resolve();
  await page.locator('.stuck').waitFor();

  // The alias changes, and what was written stays with the account.
  await click('Back to accounts');
  await card('studio').getByText('Manage').click();
  await click('Rename');
  await dialog.getByLabel('New name').fill('office');
  await click('Continue');
  await dialog.getByText('Rename account?').waitFor();
  await click('Rename');
  await chats('office', 'Sam Rivera');
  await page.locator('.stuck').filter({ hasText: 'refused' }).waitFor();
  await contact('Maya Chen').click();
  assert.equal(await box.inputValue(), 'A long draft');

  // This page does not know what changed in another version.
  await page.route(url + '/', async (route) => {
    const response = await route.fetch();
    const body = (await response.text()).replace(/content="[\d.]+ /, 'content="99.0.0 ');
    await route.fulfill({ response, body });
  });
  await restart();
  await page.locator('#notice').getByText('ChatMirror was updated. Reload this page to go on.').waitFor();
  assert.equal(await box.inputValue(), 'A long draft');
});

// The emojis to react with, and how a person reaches those of a message.
const reactions = (page: Page) => {
  const box = page.locator('.reactions');
  const emoji = (name: string) => box.getByRole('button', { name, exact: true });
  // One only counts after a moment in its place.
  const still = () => page.waitForTimeout(310);
  const sent: string[] = [];
  page.on('request', (r) => {
    const { op, args } = r.postDataJSON() ?? {};
    if (op === 'messages.react') sent.push(args.message + ' ' + args.emoji);
  });
  return {
    box,
    emoji,
    still,
    sent,
    pick: async (name: string, how: 'click' | 'tap' = 'click') => {
      await emoji(name).waitFor();
      await still();
      await emoji(name)[how]();
    },
    button: (text: string) =>
      page
        .locator('.feed .bubble')
        .filter({ hasText: text })
        .getByRole('button', { name: 'React', exact: true }),
    chips: (text: string) =>
      page.locator('.feed .bubble').filter({ hasText: text }).locator('.reaction span'),
    focused: () =>
      page.evaluate(() => document.activeElement?.ariaLabel ?? document.activeElement?.textContent),
  };
};
const last = 'See you at 10 tomorrow!';

test('a reaction is put, changed and taken away, also from the keyboard', async (t) => {
  const { page, errors, chats, contact, bubbles, dialog, toast, click, hooks } = await open(t);
  const { box, emoji, pick, still, sent, button, chips, focused } = reactions(page);
  const names = () => box.locator('.emoji').allTextContents();
  await chats('studio', 'Maya Chen');
  await button(last).click();
  await emoji('👍').waitFor();
  assert.deepEqual(await names(), ['👍', '❤️', '😂', '😮', '😢', '🙏']);
  await pick('😂');
  await box.waitFor({ state: 'hidden' });
  await chips(last).filter({ hasText: '😂 1' }).waitFor();
  assert.equal(await chips(last).getAttribute('class'), 'own');
  // One from another person stays beside the own one, and a click on them tells who reacted.
  await button('Could you bring').click();
  await pick('👍');
  await chips('Could you bring').filter({ hasText: '👍 2' }).waitFor();
  await page.getByRole('button', { name: 'Reactions: 👍 2 with yours' }).click();
  await dialog.getByText('Maya reacted 👍').waitFor();
  await dialog.getByText('You reacted 👍').waitFor();
  await click('Close');
  // The own one is marked and leaves with another press.
  await button(last).click();
  assert.deepEqual(await names(), ['👍', '❤️', '😂', '😮', '😢', '🙏']);
  assert.equal(await box.locator('[aria-pressed=true]').textContent(), '😂');
  assert.equal(await page.getByRole('button', { name: 'React', expanded: true }).count(), 1);
  await emoji('More').click();
  // The second press of two chooses nothing.
  await emoji('😮').dispatchEvent('click');
  await page.waitForTimeout(100);
  assert.deepEqual(await chips(last).allTextContents(), ['😂 1']);
  assert.equal(await box.locator('.emoji').count(), 64);
  await box.getByLabel('Another emoji').fill('ok');
  await box.getByLabel('Another emoji').press('Enter');
  await toast.getByText('Use one emoji').waitFor();
  await box.getByLabel('Another emoji').fill('🫡');
  await box.getByRole('button', { name: 'React', exact: true }).click();
  await chips(last).filter({ hasText: '🫡 1' }).waitFor();
  await button(last).click();
  assert.deepEqual(await names(), ['👍', '❤️', '😂', '😮', '😢', '🫡']);
  await pick('🫡');
  await chips(last).waitFor({ state: 'detached' });
  assert.equal(await box.isVisible(), false);
  // The keyboard opens it, goes from one to another and comes back to the same message.
  sent.length = 0;
  await button(last).focus();
  await page.keyboard.down('Enter');
  await emoji('👍').waitFor();
  // The key is still down, which chooses nothing.
  await still();
  await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  assert.equal(await focused(), '👍');
  // Neither do two presses in a row.
  await page.keyboard.press('Escape');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(100);
  assert.deepEqual([sent, await focused()], [[], '👍']);
  await page.keyboard.press('Shift+Tab');
  assert.equal(await focused(), 'React');
  await page.keyboard.press('Tab');
  assert.equal(await focused(), '👍');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowDown');
  assert.equal(await focused(), '👍');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Tab');
  assert.equal(await focused(), 'More');
  await page.keyboard.press('Shift+Tab');
  assert.equal(await focused(), '❤️');
  await still();
  await page.keyboard.down('Enter');
  await chips(last).filter({ hasText: '❤️ 1' }).waitFor();
  assert.equal(await focused(), 'React');
  // The key that chose it is still down, which does not open them again.
  await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  assert.equal(await box.isVisible(), false);
  await page.keyboard.press('Enter');
  await page.keyboard.press('End');
  assert.equal(await focused(), '🙏');
  await page.keyboard.press('Escape');
  assert.equal(await box.isVisible(), false);
  assert.equal(await focused(), 'React');
  await page.keyboard.press('Enter');
  await emoji('More').press('Enter');
  assert.equal(await focused(), '❤️');
  // The second of two slow presses would take the own one away.
  await page.waitForTimeout(350);
  await page.keyboard.press('Enter');
  await page.waitForTimeout(100);
  assert.deepEqual(sent, ['m54 ❤️']);
  await page.keyboard.press('ArrowDown');
  assert.equal(await focused(), '😁');
  await page.keyboard.press('Escape');
  // The same button closes it. The one of another message brings it there.
  await button(last).click();
  await button(last).click();
  assert.equal(await box.isVisible(), false);
  await button(last).click();
  await button('Here’s the preview').click();
  await emoji('More').click();
  // A screen reader presses without a pointer and without a key.
  await page.waitForTimeout(550);
  await emoji('🙏').dispatchEvent('click');
  await chips('Here’s the preview').filter({ hasText: '🙏 1' }).waitFor();
  // Nothing to react to in a deleted message, and some chats take no reactions.
  await button(last).focus();
  await page.keyboard.press('Enter');
  hooks.studio!.deleted('room-3', ['m54']);
  await round(page);
  await bubbles.filter({ hasText: 'Deleted by the sender' }).waitFor();
  assert.equal(await button(last).count(), 0);
  assert.equal(await page.evaluate(() => document.activeElement?.className), 'feed');
  await contact('Sam Rivera').click();
  await button('Archive needle').click();
  await box.getByRole('status').getByText('This chat takes no reactions from here.').waitFor();
  assert.deepEqual(errors, []);
});

test('the emojis are the ones that the chat takes, and fit on a phone beside their message', async (t) => {
  const { page, errors, chats, contact, hooks } = await open(t, phone);
  const { box, emoji, pick, still, sent, button, chips } = reactions(page);
  const asked: string[] = [];
  page.on('request', (r) => {
    const { op, args } = r.postDataJSON() ?? {};
    if (op === 'chats.reactions') asked.push(args.chat);
  });
  const inside = async () => {
    const b = (await box.boundingBox())!;
    assert.ok(b.x >= 0 && b.y >= 0 && b.x + b.width <= 390 && b.y + b.height <= 844, JSON.stringify(b));
    return b;
  };
  await chats('personal', 'Maya Chen');
  await button(last).tap();
  await emoji('🔥').waitFor();
  // Telegram writes this one without its color.
  assert.deepEqual(await box.locator('.emoji').allTextContents(), ['👍', '❤️', '🔥', '👎']);
  assert.equal(await emoji('More').count(), 0);
  // Below there is no room without hiding what the person writes with. Above, the message can still be read.
  const { y, height } = await inside();
  assert.ok(y + height <= (await page.locator('.feed .bubble').last().boundingBox())!.y);
  await pick('❤️', 'tap');
  await chips(last).filter({ hasText: '❤️ 1' }).waitFor();
  await button(last).tap();
  assert.equal(await emoji('❤️').getAttribute('aria-pressed'), 'true');
  // It follows its message, and closes when the message leaves the screen.
  await button('Could you bring').tap();
  assert.equal(await box.locator('[aria-pressed=true]').count(), 0);
  const before = await inside();
  const feed = page.locator('.feed');
  await feed.evaluate((n) => n.scrollBy(0, -50));
  await page.waitForTimeout(100);
  assert.ok(Math.abs((await inside()).y - before.y - 50) < 3);
  await feed.evaluate((n) => n.scrollBy(0, -900));
  await box.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: 'Back to chats' }).tap();
  await contact('Project team').tap();
  await button('Archive needle').tap();
  await emoji('🔥').waitFor();
  assert.deepEqual(await box.locator('.emoji').allTextContents(), ['👍', '🔥']);
  assert.deepEqual(asked, ['room-3', 'room-0']);
  // The whole list of WhatsApp fits too.
  await page.goto('about:blank');
  await page.goBack();
  await page.getByRole('button', { name: 'Accounts', exact: true }).tap();
  await chats('weekend', 'Maya Chen');
  // Beside an own message there is as much room.
  await button('Could you bring').tap();
  await emoji('👍').waitFor();
  const lines = await box
    .locator('.emoji')
    .evaluateAll((all) => all.map((b) => (b as HTMLElement).offsetTop));
  assert.equal(new Set(lines).size, 1);
  // Someone with Telegram Premium may have two on one message.
  const mine = [{ id: 'me' }];
  const both = (id: string) =>
    hooks.weekend!.react('room-3', id, {
      ...{ type: 'snapshot', observedAt: Date.now() },
      reactions: [
        { emoji: 'custom:12345', count: 2, actors: mine },
        { emoji: '❤', count: 1300, actors: mine },
        { emoji: 'paid:⭐', count: 5, actors: mine },
      ],
    });
  both('m54');
  both('m53');
  await round(page);
  await chips(last).nth(2).waitFor();
  assert.deepEqual(await chips(last).allTextContents(), ['Custom 2', '❤️ 1,300', '⭐ 5']);
  await button(last).tap();
  assert.deepEqual(await box.locator('[aria-pressed=true]').allTextContents(), ['❤️', 'Custom']);
  assert.ok(await emoji('Custom').evaluate((b) => b.scrollWidth <= b.clientWidth));
  // One leaves and the other stays, but a custom one cannot be sent again.
  assert.equal(await emoji('Custom').getAttribute('title'), 'Remove your reaction');
  await pick('Custom', 'tap');
  await box.waitFor({ state: 'hidden' });
  await button('Here’s the preview').tap();
  assert.equal(await emoji('❤️').getAttribute('title'), 'Remove your reactions');
  await pick('❤️', 'tap');
  await box.waitFor({ state: 'hidden' });
  assert.deepEqual(sent.slice(-2), ['m54 ❤️', 'm53 none']);
  await button('Here’s the preview').tap();
  await emoji('More').tap();
  await inside();
  // It also stays there while the person types and the message goes away.
  await box.getByLabel('Another emoji').focus();
  await feed.evaluate((n) => n.scrollBy(0, -900));
  await page.waitForTimeout(100);
  await inside();
  // A finger that was already down when its emoji changed chooses nothing.
  await page.keyboard.press('Escape');
  await feed.evaluate((n) => (n.scrollTop = n.scrollHeight));
  await button('Could you bring').tap();
  await emoji('🙏').waitFor();
  await still();
  const chosen = sent.length;
  const { x, y: top, width: side } = (await emoji('🙏').boundingBox())!;
  const finger = await page.context().newCDPSession(page);
  const down = [{ x: x + side / 2, y: top + side / 2 }];
  await finger.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: down });
  hooks.weekend!.react('room-3', 'm52', {
    ...{ type: 'actor', actor: { id: 'me', at: Date.now() }, emoji: '🎉', observedAt: Date.now() },
  });
  await emoji('🎉').waitFor();
  await still();
  await finger.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await page.waitForTimeout(100);
  assert.deepEqual([sent.length, await box.isVisible()], [chosen, true]);
  // The whole list has no room above this message, and does not cover it either.
  await emoji('More').tap();
  const smile = (await button('Could you bring').boundingBox())!;
  assert.ok((await inside()).y >= smile.y + smile.height);
  await page.keyboard.press('Escape');
  // An own one from outside of them hides none, also when there are only six.
  await page.getByRole('button', { name: 'Back to chats' }).tap();
  const emojis = ['👍', '❤️', '😂', '😮', '😢', '🙏'];
  await intercept(page, 'chats.reactions', (route) => route.fulfill({ json: { emojis, any: false } }));
  hooks.weekend!.react('room-1', 'm0', {
    ...{ type: 'snapshot', observedAt: Date.now() },
    reactions: [{ emoji: 'custom:12345', count: 1, actors: mine }],
  });
  await contact('Alex Kim').tap();
  await button('Archive needle').tap();
  await emoji('More').tap();
  assert.deepEqual(await box.locator('.emoji').allTextContents(), [...emojis, 'Custom']);
  // A phone that turns takes them along with their button.
  await button('Archive needle').tap();
  await box.waitFor({ state: 'hidden' });
  await button('Archive needle').tap();
  const beside = async () => {
    const [b, smile] = [(await box.boundingBox())!, (await button('Archive needle').boundingBox())!];
    return b.x + b.width / 2 - smile.x - smile.width / 2;
  };
  await page.setViewportSize({ width: 844, height: 390 });
  await page.waitForTimeout(100);
  assert.ok(Math.abs(await beside()) < 2);
  assert.deepEqual(errors, []);
});

test('a slow or refused reaction never touches what the person does next', async (t) => {
  const { page, errors, chats, contact, toast, hooks, box: words } = await open(t);
  const { box, emoji, pick, still, sent, button, chips, focused } = reactions(page);
  await chats('studio', 'Maya Chen');
  // What arrives meanwhile leaves the emojis open where they are, and the same one pressed.
  await button(last).click();
  await emoji('❤️').focus();
  const place = (await box.boundingBox())!;
  // A finger comes down at the very moment that they change or move, which chooses nothing.
  const press = async (when: object) => {
    await still();
    await box.evaluate((box, when) => {
      const press = () => box.querySelector<HTMLElement>('.emoji')!.click();
      const changes = new MutationObserver(() => (changes.disconnect(), press()));
      changes.observe(box, when);
    }, when);
  };
  await press({ childList: true, subtree: true });
  await hooks.studio!.receive(incoming('new', 'Bring the blue ones too'));
  const now = Date.now();
  const mine = { type: 'actor', actor: { id: 'me', at: now }, emoji: '😮', observedAt: now } as const;
  hooks.studio!.react('room-3', 'm54', mine);
  await round(page);
  await page.locator('.feed').getByText('Bring the blue ones too').waitFor();
  const kept = (await box.boundingBox())!;
  assert.ok(Math.abs(kept.y - place.y) < 3 && Math.abs(kept.x - place.x) < 1);
  assert.ok(await page.getByRole('button', { name: '1 new message ↓' }).isVisible());
  assert.equal(await page.getByRole('button', { name: 'React', expanded: true }).count(), 1);
  assert.equal(await emoji('😮').getAttribute('aria-pressed'), 'true');
  // Another one of the same person, from the phone, takes the last place. Nothing else moves.
  await press({ childList: true, subtree: true });
  const then = Date.now();
  hooks.studio!.react('room-3', 'm54', {
    ...mine,
    ...{ actor: { id: 'me', at: then }, emoji: '🎉', observedAt: then },
  });
  await round(page);
  assert.equal(await box.locator('.emoji').last().textContent(), '🎉');
  assert.deepEqual(sent, []);
  assert.ok(await emoji('❤️').evaluate((b) => b === document.activeElement));
  // The keyboard still goes back and forth between them and their message.
  await page.keyboard.press('Shift+Tab');
  assert.equal(await focused(), 'React');
  await page.keyboard.press('Tab');
  assert.equal(await focused(), '❤️');
  await press({ attributes: true, attributeFilter: ['style'] });
  await page.locator('.feed').evaluate((n) => n.scrollBy(0, 40));
  await page.waitForTimeout(200);
  assert.ok(Math.abs((await box.boundingBox())!.y - place.y + 40) < 3);
  assert.deepEqual(sent, []);
  // While one is on its way, no other leaves for the same message.
  const arrive = await hold(page, 'messages.react');
  await pick('❤️');
  await emoji('🙏').dispatchEvent('click');
  assert.equal(await box.getAttribute('aria-busy'), 'true');
  await page.waitForTimeout(100);
  assert.deepEqual(sent, ['m54 ❤️']);
  // The person closes it, and writes to someone else. The button was made again meanwhile.
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.activeElement?.ariaLabel === 'React');
  await contact('Alex Kim').click();
  await button('Archive needle').click();
  await arrive();
  assert.ok(await box.isVisible());
  assert.equal(await chips('Archive needle').count(), 0);
  await page.keyboard.press('Escape');
  await contact('Maya Chen').click();
  await chips(last).filter({ hasText: '❤️ 1' }).waitFor();
  // A refusal says why, and leaves everything as it was.
  await button(last).click();
  await emoji('More').click();
  await page.waitForTimeout(250);
  await pick('💩');
  await toast.getByText('This chat does not take this reaction.').waitFor();
  assert.ok(await box.isVisible());
  assert.equal(await box.getAttribute('aria-busy'), 'false');
  assert.deepEqual(await chips(last).allTextContents(), ['❤️ 1']);
  // One that comes late says whose message it was.
  const refuse = await hold(page, 'messages.react');
  await pick('💩');
  await contact('Alex Kim').click();
  await refuse();
  await toast.getByText('Not reacted to Maya Chen. This chat does not take this reaction.').waitFor();
  await contact('Maya Chen').click();
  // What was accepted is no failure, although the messages do not come.
  await toast.getByRole('button').click();
  await button(last).click();
  await still();
  await lose(page, 'messages.page');
  await emoji('🙏').click();
  await box.waitFor({ state: 'hidden' });
  await page.waitForTimeout(100);
  assert.ok(await toast.isHidden());
  await round(page);
  await chips(last).filter({ hasText: '🙏 1' }).waitFor();
  // What nobody confirmed came after all, and the same press again would take it away.
  let once = true;
  const error = 'Nobody confirmed this reaction. Try again.';
  await intercept(page, 'messages.react', async (route) => {
    if (!once) return route.fallback();
    once = false;
    await route.fulfill({ status: 400, json: { error } });
  });
  await button(last).click();
  await pick('👍');
  await toast.getByText(error).waitFor();
  assert.ok(await box.isVisible());
  const later = Date.now();
  hooks.studio!.react('room-3', 'm54', {
    ...mine,
    ...{ actor: { id: 'me', at: later }, emoji: '👍', observedAt: later },
  });
  await round(page);
  await box.waitFor({ state: 'hidden' });
  assert.deepEqual(await chips(last).allTextContents(), ['👍 1']);
  // A press outside only closes it.
  await button(last).click();
  await words.click();
  await box.waitFor({ state: 'hidden' });
  // Without the list, the next press asks for it again.
  await contact('Alex Kim').click();
  await lose(page, 'chats.reactions');
  await button('Archive needle').click();
  await toast.getByText('No answer from ChatMirror').waitFor();
  await box.waitFor({ state: 'hidden' });
  await toast.getByRole('button').click();
  await button('Archive needle').click();
  await pick('👍');
  await chips('Archive needle').filter({ hasText: '👍 1' }).waitFor();
  // A slow list leaves the keyboard where the person took it.
  await contact('Project team').click();
  const list = await hold(page, 'chats.reactions');
  await button('Archive needle').focus();
  await page.keyboard.press('Enter');
  await box.getByText('Loading…').waitFor();
  await page.keyboard.press('Tab');
  assert.equal(await focused(), 'Reply');
  await list();
  await emoji('👍').waitFor();
  assert.equal(await focused(), 'Reply');
  // Whoever closes them and comes back meanwhile asks twice. The answer that is left changes nothing anymore.
  const twice = async (name: string, lost: [boolean, boolean]) => {
    await contact(name).click();
    const second = await hold(page, 'chats.reactions', lost[1]);
    const first = await hold(page, 'chats.reactions', lost[0]);
    await button('Archive needle').focus();
    await page.keyboard.press('Enter');
    await box.getByText('Loading…').waitFor();
    assert.equal(await box.locator('.emoji').count(), 0);
    await page.keyboard.press('Escape');
    await box.waitFor({ state: 'hidden' });
    await page.keyboard.press('Enter');
    await box.getByText('Loading…').waitFor();
    return { first, second };
  };
  let both = await twice('Alex Kim', [false, false]);
  await both.second();
  await page.keyboard.press('ArrowRight');
  assert.equal(await focused(), '❤️');
  await both.first();
  assert.equal(await focused(), '❤️');
  both = await twice('Project team', [true, false]);
  await both.first();
  assert.ok(await box.getByText('Loading…').isVisible());
  await both.second();
  await emoji('👍').waitFor();
  both = await twice('Alex Kim', [false, true]);
  await both.first();
  await both.second();
  assert.ok(await emoji('👍').isVisible());
  assert.ok(await toast.isHidden());
  // Nor does the one of another chat.
  await contact('Project team').click();
  const strange = await hold(page, 'chats.reactions');
  await button('Archive needle').click();
  await contact('Sam Rivera').click();
  await strange();
  await button('Archive needle').click();
  await box.getByText('This chat takes no reactions from here.').waitFor();
  assert.deepEqual(errors, []);
});

test('a message that did not leave gives everything back', async (t) => {
  const { page, click, chats, box, toast, attach, sent, hooks, errors } = await open(t, {
    viewport: { width: 390, height: 844 },
  });
  await chats('studio', 'Alex Kim');
  const stuck = page.locator('.stuck');
  await attach('photos.txt', Buffer.alloc(300000, 65));
  await box.fill('refused');
  await box.press('Enter');
  await stuck.waitFor();
  // The buttons of a small screen stay apart.
  const places = await stuck.locator('.text-btn').evaluateAll((all) =>
    all.map((b) => {
      const { left, right, top, bottom } = b.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(b);
      return { left, right, top, bottom, text: range.getBoundingClientRect().right };
    }),
  );
  assert.equal(places.length, 3);
  for (const [i, a] of places.entries()) {
    assert.ok(a.text <= a.right, 'text inside its button');
    for (const b of places.slice(i + 1))
      assert.ok(a.right <= b.left || a.bottom <= b.top, 'buttons side by side');
  }
  // The field already has another file.
  await attach('other.txt');
  await click('Edit');
  await toast.getByText('Send or remove the file you chose first.').waitFor();
  assert.equal(await stuck.count(), 1);
  const focused = (selector: string) =>
    page.evaluate((selector) => document.activeElement!.matches(selector), selector);
  await click('Remove attachment');
  assert.ok(await focused('.composer textarea'));

  // The second click of a hurried person falls on Cancel, and is not for it.
  const uploading = Promise.withResolvers<void>();
  await intercept(page, 'attachments.upload', async (route) => {
    await uploading.promise;
    await route.continue();
  });
  const { x, y, width, height } = (await stuck.getByText('Try again').boundingBox())!;
  await page.mouse.dblclick(x + width / 2, y + height / 2, { delay: 40 });
  await page.getByText(/^Uploading/).waitFor();
  await page.waitForTimeout(100);
  assert.equal(await stuck.count(), 0);
  await click('Cancel');
  await stuck.getByText('Not sent. Canceled.').waitFor();
  uploading.resolve();
  await click('Edit');
  assert.equal(await box.inputValue(), 'refused');
  await page.locator('.context').getByText('photos.txt').waitFor();
  await click('Remove attachment');

  // Too late to cancel for sure. The page tells how it ended.
  let down = false;
  await page.route('**/api', async (route) => {
    if (down) return route.abort();
    if (route.request().postDataJSON().op !== 'messages.send') return route.fallback();
    down = true;
    await route.abort();
  });
  await box.fill('Do not send this');
  await box.press('Enter');
  await click('Cancel');
  await page.getByText('Canceled. Checking whether it already left…').waitFor();
  down = false;
  await stuck.getByText('Not sent. Canceled.').waitFor();
  await click('Discard');
  assert.equal(await stuck.count(), 0);
  // What had the focus is gone, and the keyboard goes on from the messages.
  assert.ok(await focused('.feed'));
  assert.deepEqual(
    sent.map((s) => s.text),
    ['refused'],
  );

  // The name of a file cannot pretend to be another type.
  await hooks.studio!.receive({
    id: 'turned',
    chat: { id: 'room-1', name: 'Alex Kim' },
    from: 'Alex Kim',
    mine: false,
    at: Date.now(),
    text: '',
    media: { name: 'invoice\u202efdp.exe', mime: 'application/octet-stream' },
    pointer: 'fake',
  });
  await page.locator('.filename').getByText('invoicefdp.exe', { exact: true }).waitFor({ timeout: 9000 });
  assert.deepEqual(errors, []);
});

test('an update leaves alone what the person is doing', async (t) => {
  const { page, contact, bubbles, box, chats, hooks, click } = await open(t);
  const { studio } = hooks;
  const update = page.waitForResponse.bind(page);
  await chats('studio', 'Maya Chen');
  await bubbles.nth(49).waitFor();
  const words = bubbles.getByText('How about Thursday morning?');
  await words.selectText();
  await page.evaluate(() => {
    for (const node of document.querySelectorAll('.photo, .contact')) node.setAttribute('data-same', '');
  });
  const feed = page.locator('.feed');
  await feed.evaluate((node) => (node.scrollTop -= 400));
  const place = async () => (await words.boundingBox())!.y;
  const before = await place();
  // One above grows, one below arrives, and what the person reads stays in the same place.
  studio!.react('room-3', 'm40', {
    type: 'actor',
    actor: { id: 'Maya' },
    emoji: '🎉',
    observedAt: Date.now(),
  });
  await studio!.receive(incoming('one', 'While you were reading'));
  await page.getByRole('button', { name: '1 new message ↓' }).waitFor();
  assert.equal(await page.evaluate(() => getSelection()!.toString()), 'How about Thursday morning?');
  assert.equal(await page.locator('.photo[data-same]').count(), 1);
  assert.equal(await page.locator('.contact[data-same]').count(), 3);
  assert.ok(Math.abs((await place()) - before) < 1);
  // The button never covers the field.
  const pill = (await page.locator('.pill').boundingBox())!;
  assert.ok(pill.y + pill.height <= (await page.locator('.composer').boundingBox())!.y);
  await click('1 new message ↓');
  await bubbles.getByText('While you were reading').waitFor();
  await page.locator('.pill').waitFor({ state: 'hidden' });
  // What arrives in front of the person is not from before the visit.
  assert.equal(await page.locator('.fresh').count(), 0);
  // A slow answer and an update in the middle of it do not undo each other.
  const { promise: slow, resolve: answer } = Promise.withResolvers<void>();
  const asking = page.waitForRequest((r) => r.postDataJSON()?.args.older === 'm5');
  await page.route('**/api', async (route) => {
    if (route.request().postDataJSON().args.older) await slow;
    return route.continue();
  });
  await click('Load older messages');
  await asking;
  await studio!.receive(incoming('two', 'In the middle of it'));
  await contact('Maya Chen').getByText('In the middle of it').waitFor();
  answer();
  await bubbles.getByText('Archive needle').waitFor();
  await bubbles.getByText('In the middle of it').waitFor();
  assert.equal(await bubbles.count(), 57);
  await page.unrouteAll({ behavior: 'wait' });
  await click('1 new message ↓');
  // Another conversation shows how many arrived, until it is opened.
  await contact('Sam Rivera').click();
  await box.fill('Half a sen');
  for (const n of [1, 2])
    await studio!.receive(
      incoming('more' + n, 'Number ' + n, { at: minutes(n), replyTo: n === 2 ? 'm53' : 'gone' }),
    );
  await contact('Maya Chen').locator('.news').getByText('2', { exact: true }).waitFor();
  assert.equal(await contact('Maya Chen').locator('p').textContent(), 'Number 2');
  assert.equal(await box.inputValue(), 'Half a sen');
  assert.ok(await box.evaluate((node) => node === document.activeElement));
  await contact('Maya Chen').click();
  await page.getByText('New since your last visit').waitFor();
  await bubbles.filter({ hasText: 'Number 2' }).locator('.quote').getByText('Of course.').waitFor();
  await contact('Maya Chen').locator('.news').waitFor({ state: 'detached' });
  // Without its author, a message of a group shows only its words.
  await studio!.receive({
    ...incoming('lost', 'Who said this?', { from: 'Unknown', at: minutes(3) }),
    chat: { id: 'room-0', name: 'Project team', kind: 'group' },
  });
  await contact('Project team').getByText('Who said this?').waitFor();
  assert.equal(await contact('Project team').locator('p').innerText(), 'Who said this?');
  // An idle page only asks whether something changed.
  const asked: string[] = [];
  page.on('request', (r) => r.url().endsWith('/api') && asked.push(r.postDataJSON().op));
  await update((r) => r.request().postDataJSON()?.op === 'overview');
  await update((r) => r.request().postDataJSON()?.op === 'overview');
  assert.deepEqual([...new Set(asked)], ['overview']);
});

test('a slow answer never touches what the person does next', async (t) => {
  const { page, click, card, chats, box, dialog, toast, left, sent, store, errors } = await open(t);
  await chats('studio', 'Alex Kim');
  // The dialog that asked is closed, and the person already writes.
  let arrive = await hold(page, 'accounts.rename');
  await click('Manage account');
  await click('Rename');
  await dialog.getByLabel('New name').fill('office');
  await click('Continue');
  await click('Close');
  await box.pressSequentially('See you on ');
  await arrive();
  await box.pressSequentially('Friday');
  await box.press('Enter');
  await left('See you on Friday').waitFor();
  assert.ok(await dialog.isHidden());
  assert.equal(store.account('studio').id, 'studio');
  // Or another one is open.
  arrive = await hold(page, 'accounts.configure');
  await click('Manage account');
  await dialog.getByLabel('Space limit in GB').fill('1,5');
  await click('Save');
  await click('Close');
  await click('New message');
  const to = dialog.getByLabel('To');
  await to.fill('+1 202');
  await arrive();
  await toast.getByText('Limit saved.').waitFor();
  assert.equal(await to.inputValue(), '+1 202');
  assert.equal(store.account('studio').quota, 1.5 * 1024 ** 3);
  // What failed is told outside the dialog that knows nothing about it.
  await click('Close');
  await intercept(page, 'sync.pause', async (route) => {
    await page.waitForTimeout(500);
    await route.fulfill({ status: 400, json: { error: 'Account is offline.' } });
  });
  await click('Manage account');
  await click('Pause');
  await click('Close');
  await click('New message');
  await toast.getByText('Account is offline.').waitFor();
  assert.ok(await dialog.locator('.error').isHidden());
  assert.ok(await toast.evaluate((node) => node.matches(':popover-open')), 'in front of the dialog');
  // It closes there too, and nothing behind it feels the press.
  await page.evaluate(() => addEventListener('click', () => document.body.setAttribute('data-pressed', '')));
  const { x, y, width, height } = (await toast.getByRole('button').boundingBox())!;
  await page.mouse.click(x + width / 2, y + height / 2);
  assert.ok(await toast.isHidden());
  assert.ok(await to.isVisible());
  assert.equal(await page.locator('body[data-pressed]').count(), 0);
  await click('Close');
  // One that came before a dialog stays in front of it.
  await click('Manage account');
  await click('Pause');
  await click('Close');
  await toast.getByText('Account is offline.').waitFor();
  await toast.evaluate((node) =>
    node.addEventListener('beforetoggle', (e) => {
      if ((e as ToggleEvent).newState === 'open') document.body.setAttribute('data-raised', '');
    }),
  );
  await click('New message');
  assert.equal(await page.locator('body[data-raised]').count(), 1);
  await click('Close');
  await click('Close this notice');
  await click('Accounts');
  // A pairing that nobody waits for ends.
  const settings = dialog.getByRole('heading', { name: 'This page' });
  arrive = await hold(page, 'accounts.add');
  await click('Add account');
  await dialog.getByText('Links like WhatsApp Web').click();
  await dialog.getByLabel('Name').fill('phone');
  await click('Continue');
  await click('Close');
  await click('Settings');
  await settings.waitFor();
  await arrive();
  await card('phone').getByText('Not connected yet.').waitFor();
  assert.ok(await settings.isVisible());
  await click('Close');
  arrive = await hold(page, 'pair.begin');
  await card('phone').getByRole('button', { name: 'Sign in' }).click();
  await click('Settings');
  await settings.waitFor();
  const canceled = page.waitForRequest((r) => r.postDataJSON()?.op === 'pair.cancel');
  await arrive();
  await canceled;
  assert.ok(await settings.isVisible());
  await click('Close');
  // Or the person went on to another screen.
  arrive = await hold(page, 'pair.begin');
  await card('phone').getByRole('button', { name: 'Sign in' }).click();
  await chats('studio', 'Alex Kim');
  await box.pressSequentially('In the mid');
  await arrive();
  await box.pressSequentially('dle of it');
  assert.equal(await box.inputValue(), 'In the middle of it');
  assert.ok(await dialog.isHidden());
  assert.equal(sent.length, 1);
  assert.deepEqual(errors, []);
});

test('someone from the list is written to at once, by name too', async (t) => {
  const { page, click, chats, contact, box, dialog, left, hooks, errors } = await open(t);
  await chats('studio', 'Maya Chen');
  await click('New message');
  const arrive = await hold(page, 'messages.page');
  await dialog.getByRole('button', { name: 'Alex Kim' }).click();
  await page.keyboard.type('Please do not pay before Friday');
  assert.equal(await box.inputValue(), 'Please do not pay before Friday');
  await arrive();
  await page.keyboard.press('Enter');
  await left('Please do not pay before Friday').waitFor();
  const by = async (name: string) => {
    await click('New message');
    await dialog.getByLabel('To').fill(name);
    await dialog.getByLabel('To').press('Enter');
  };
  await by('sám');
  await page.locator('.thread-head').getByText('Sam Rivera').waitFor();
  assert.ok(await box.evaluate((node) => node === document.activeElement));
  await by('a');
  await dialog.getByText('More than one has this name. Choose from the list.').waitFor();
  await click('Close');
  // Many others have this name and something else, and talked later.
  const { studio } = hooks;
  for (const [i, name] of ['Ana', ...Array.from({ length: 24 }, (_, n) => 'Ana Lima ' + n)].entries())
    await studio!.receive({ ...incoming('ana', 'Hi'), chat: { id: 'ana-' + i, name, kind: 'direct' } });
  await click('New message');
  await dialog.getByLabel('To').fill('ana');
  await dialog.getByText('20 of 25. Keep typing to find the others.').waitFor();
  assert.equal(await dialog.locator('.contact').first().locator('strong').innerText(), 'Ana');
  await dialog.getByLabel('To').press('Enter');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await page.locator('.thread-head .name').innerText(), 'Ana');
  await by('Nobody');
  await dialog.getByText('Nobody here has this name. Enter a number with + and the country code.').waitFor();
  await click('Close');
  // What did not leave stays in sight, also to someone who is in no list yet.
  await by('+1 202 555 0160');
  await page.locator('.thread-head').getByText('New contact').waitFor();
  await box.fill('refused');
  await box.press('Enter');
  await click('Send message');
  await page.locator('.stuck').waitFor();
  await contact('Alex Kim').click();
  await contact('New contact').getByText('Not sent').click();
  await click('Edit');
  await box.fill('Half an idea');
  await contact('Alex Kim').click();
  await contact('New contact').getByText('Draft: Half an idea').waitFor();
  const search = page.getByLabel('Search', { exact: true });
  await search.fill('sam');
  await contact('New contact').waitFor({ state: 'detached' });
  await search.fill('0160');
  await contact('New contact').click();
  assert.equal(await box.inputValue(), 'Half an idea');
  // With the keyboard, a conversation opens where the person writes.
  await search.fill('');
  await contact('Alex Kim').focus();
  await hooks.studio!.receive({
    ...incoming('alex', 'Are you there?'),
    chat: { id: 'room-1', name: 'Alex Kim', kind: 'direct' },
  });
  await contact('Alex Kim').getByText('Are you there?').waitFor();
  await page.keyboard.press('Enter');
  await page.keyboard.type('Hello');
  assert.equal(await box.inputValue(), 'Hello');
  // An earlier version only kept the place of a message without an answer.
  await page.evaluate(() => {
    const known = { account: 'studio', place: '+12025550170', label: 'Someone new', key: 'before' };
    sessionStorage.setItem('unconfirmed', JSON.stringify([known]));
  });
  page.once('dialog', (d) => void d.accept());
  await page.reload();
  await contact('Someone new').getByText('Not confirmed').click();
  await click('Dismiss');
  await contact('Someone new').waitFor({ state: 'detached' });
  assert.deepEqual(errors, []);
});

test('a lost answer is asked for again, although nothing changed', async (t) => {
  const { page, card, contact, bubbles, box, left, sent, hooks, errors } = await open(t);
  await lose(page, 'chats.browse', 'messages.page', 'media.ticket', 'media.ticket');
  let broken = 0;
  await page.route('**/media/*', (route) => (broken++ ? route.continue() : route.abort()));
  await card('studio').getByText('Open chats').click();
  await page.locator('.chat-list').getByText('Loading…').waitFor();
  await contact('Maya Chen').click();
  await page.getByText('Loading messages…').waitFor();
  await bubbles.getByText('See you at 10 tomorrow!').waitFor();
  assert.equal(await page.locator('#connection').innerText(), 'Live');
  await page.waitForFunction(() => document.querySelector<HTMLImageElement>('.photo')?.naturalWidth === 1);
  // It left, and only the page does not know yet.
  await lose(page, 'messages.page');
  await box.fill('Only once');
  await box.press('Enter');
  await left('Only once').waitFor();
  assert.equal(await bubbles.filter({ hasText: 'Only once' }).count(), 1);
  assert.equal(await page.locator('.leaving').count(), 0);
  assert.equal(sent.length, 1);
  assert.equal(broken, 2);
  // A refusal says why. It is an answer, so the connection is fine.
  let refuse = true;
  await intercept(page, 'messages.page', (route) =>
    refuse ? route.fulfill({ status: 400, json: { error: 'The archive is busy.' } }) : route.fallback(),
  );
  await hooks.studio!.receive(incoming('later', 'Later'));
  await round(page);
  await page.locator('#notice').getByText('The archive is busy.').waitFor();
  assert.equal(await page.locator('#connection').innerText(), 'Live');
  refuse = false;
  await bubbles.getByText('Later').waitFor();
  const lost = page.locator('#notice');
  await lost.waitFor({ state: 'hidden' });
  // One lost round moves nothing on the page. The next one tells, and only once.
  let rounds = 0;
  await intercept(page, 'overview', (route) => (rounds ? (rounds--, route.abort()) : route.fallback()));
  const without = async () => {
    const before = rounds;
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await until(() => rounds < before, 'a lost round');
    await page.waitForTimeout(100);
  };
  rounds = 1;
  await without();
  assert.ok(await lost.isHidden());
  await round(page);
  rounds = 4;
  await without();
  assert.ok(await lost.isHidden());
  await without();
  await lost.getByText('No answer from ChatMirror.').waitFor();
  assert.equal(await page.locator('#connection').innerText(), 'Offline');
  await page.evaluate(() => {
    const said: string[] = [];
    new MutationObserver((all) => said.push(...all.map((m) => m.type))).observe(document.body, {
      ...{ subtree: true, childList: true, characterData: true },
    });
    Object.assign(window, { said });
  });
  await without();
  await without();
  assert.deepEqual(await page.evaluate(() => (window as unknown as { said: string[] }).said), []);
  await lost.waitFor({ state: 'hidden' });
  assert.deepEqual(errors, []);
});

test('back closes a dialog on the first screen, and an account keeps its place under a new name', async (t) => {
  const { page, url, click, card, chats, contact, bubbles, box, dialog, sessions, store, errors } =
    await open(t);
  // Straight from the first screen to a conversation, and back in the same way.
  await chats('studio', 'Maya Chen');
  await click('New message');
  await dialog.getByLabel('To').waitFor();
  await page.goBack();
  await dialog.waitFor({ state: 'hidden' });
  await bubbles.getByText('See you at 10 tomorrow!').waitFor();
  await page.goBack();
  await card('studio').waitFor();
  await click('Add account');
  await dialog.getByText('Copies an inbox').click();
  await dialog.getByLabel('Messages to bring').waitFor();
  // One dialog at a time.
  await page.goBack();
  await dialog.getByText('Copies an inbox').waitFor();
  await page.goBack();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(page.url(), url + '/');
  // The first screen is already open, and asking for it loads nothing again.
  await page.evaluate(() => document.body.setAttribute('data-same', ''));
  await click('Accounts');
  await chats('studio', 'Maya Chen');
  assert.equal(await page.locator('body[data-same]').count(), 1);
  await box.fill('A draft');
  await click('Manage account');
  const limit = dialog.getByLabel('Space limit in GB');
  await limit.fill('-');
  await limit.press('Enter');
  await dialog.getByText('Enter a number of GB, such as 20 or 1.5, or leave it empty.').waitFor();
  await click('Rename');
  await dialog.getByLabel('New name').fill('office');
  await click('Continue');
  await dialog.getByText('Rename account?').waitFor();
  await click('Rename');
  await page.locator('.thread-head').getByText('office').waitFor();
  await bubbles.getByText('See you at 10 tomorrow!').waitFor();
  assert.equal(await box.inputValue(), 'A draft');
  // A step in the history still has the old name.
  await page.goBack();
  await card('office').waitFor();
  await page.goForward();
  await page.locator('.thread-head').getByText('office').waitFor();
  assert.equal(await box.inputValue(), 'A draft');
  page.once('dialog', (d) => void d.accept());
  await page.reload();
  await page.locator('.thread-head').getByText('office').waitFor();
  // Without its messages, an account has nothing to open. What was being asked about it ends too.
  await click('New message');
  await dialog.getByLabel('To').waitFor();
  await sessions.remove(store.account('office'), true);
  await round(page);
  await dialog.waitFor({ state: 'hidden' });
  await card('office').getByText('Only its files are kept.').waitFor();
  await click('Chats');
  await contact('Maya Chen').waitFor();
  assert.equal(await page.getByLabel('Account', { exact: true }).getByText('office').count(), 0);
  assert.deepEqual(errors, []);
});

test('a question takes no answer from what was still being pressed', async (t) => {
  const { page, click, card, chats, box, dialog, left, sent, errors } = await open(t);
  await chats('studio');
  await click('New message');
  await dialog.getByLabel('To').fill('+12025550177');
  await click('Continue');
  await box.fill('Hello');
  const question = dialog.getByText('Send to a new recipient?');
  // A key that is held, and one that is pressed twice.
  for (let n = 0; n < 18; n++) {
    await page.keyboard.down('Enter');
    await page.waitForTimeout(40);
  }
  await page.keyboard.up('Enter');
  await question.waitFor();
  await click('Cancel');
  await box.press('Enter');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(100);
  assert.ok(await question.isVisible());
  assert.equal(sent.length, 0);
  await click('Send message');
  await left('Hello').waitFor();
  assert.equal(sent.length, 1);
  // Esc goes back one at a time, and the page knows it also when the browser does not ask.
  const manage = dialog.getByText('Files and space');
  await click('Manage account');
  await click('Rename');
  await dialog.getByLabel('New name').waitFor();
  await page.keyboard.press('Escape');
  await manage.waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  await click('Accounts');
  await card('phone').waitFor({ state: 'detached' });
  await click('Add account');
  await dialog.getByText('Links like WhatsApp Web').click();
  await dialog.getByLabel('Name').fill('phone');
  await click('Continue');
  await dialog.getByRole('img', { name: 'QR code' }).waitFor();
  const canceled = page.waitForRequest((r) => r.postDataJSON()?.op === 'pair.cancel');
  await page.evaluate(() => document.querySelector('dialog')!.close());
  await canceled;
  await click('Settings');
  await dialog.getByText('This page').first().waitFor();
  assert.equal(await dialog.getByRole('button', { name: 'Back', exact: true }).count(), 0);
  assert.deepEqual(errors, []);
});

test('an account that gets another name elsewhere takes along what the person writes', async (t) => {
  const { page, click, chats, contact, box, dialog, selected, api, errors } = await open(t);
  const rename = async (account: string, newAlias: string) => {
    const args = { account, newAlias };
    const { confirmation } = (await api.call('owner', 'accounts.rename', args)) as { confirmation: string };
    await api.call('owner', 'accounts.rename', { ...args, confirmation });
    await round(page);
  };
  const name = page.locator('.thread-head .identity');
  // The arrows go from one account to the next.
  await chats('personal');
  const accounts = page.getByLabel('Account', { exact: true });
  await accounts.focus();
  await page.keyboard.press('ArrowDown');
  await selected.getByText('studio').waitFor({ state: 'attached' });
  await page.keyboard.press('ArrowDown');
  await selected.getByText('weekend').waitFor({ state: 'attached' });
  await accounts.selectOption('studio');
  await contact('Sam Rivera').waitFor();
  await click('New message');
  await dialog.getByLabel('To').fill('+12025550177');
  await click('Continue');
  await box.fill('Half an idea');
  await box.press('Enter');
  await dialog.getByText('Send to a new recipient?').waitFor();
  await rename('studio', 'office');
  // The question was about the name before.
  await dialog.waitFor({ state: 'hidden' });
  await name.getByText('office').waitFor();
  await name.getByText('New contact').waitFor();
  assert.equal(await box.inputValue(), 'Half an idea');
  assert.equal(await selected.textContent(), 'office');
  await click('Accounts');
  await page.locator('.account').filter({ hasText: 'office' }).getByText('Manage').click();
  await dialog.getByText('Files and space').waitFor();
  await rename('office', 'desk');
  await dialog.waitFor({ state: 'hidden' });
  await chats('desk');
  await contact('New contact').getByText('Draft: Half an idea').waitFor();
  assert.deepEqual(errors, []);
});

test('two accounts that exchange names keep what is theirs', async (t) => {
  const { page, click, card, chats, contact, box, dialog, selected, ...service } = await open(t);
  const { api, store, hooks, sent, left, errors } = service;
  const identity = (name: string) => store.account(name).identity;
  const mine = identity('studio');
  await chats('studio', 'Sam Rivera');
  await box.fill('For Sam');
  await contact('Maya Chen').click();
  await box.fill('Only from this number');
  // The page is hidden, so it does not know yet.
  await page.evaluate(() => Object.defineProperty(document, 'hidden', { configurable: true, value: true }));
  const exchange = async () => {
    for (const [account, newAlias] of [
      ['studio', 'other'],
      ['weekend', 'studio'],
      ['other', 'weekend'],
    ]) {
      const args = { account, newAlias };
      const { confirmation } = (await api.call('owner', 'accounts.rename', args)) as { confirmation: string };
      await api.call('owner', 'accounts.rename', { ...args, confirmation });
    }
  };
  await exchange();
  assert.equal(identity('weekend'), mine);
  await until(() => api.sessions.clients.has('weekend'), 'the connection');
  await box.press('Enter');
  await left('Only from this number').waitFor();
  assert.deepEqual([sent.length, identity(sent[0].account)], [1, mine]);
  // It goes on under the other name, with everything that was written.
  await page.evaluate(() => Object.defineProperty(document, 'hidden', { configurable: true, value: false }));
  await round(page);
  await page.locator('.thread-head').getByText('weekend').waitFor();
  await contact('Sam Rivera').getByText('Draft: For Sam').waitFor();
  await page.goBack();
  await card('weekend').waitFor();
  await page.goForward();
  await page.locator('.thread-head').getByText('weekend').waitFor();
  await page.goBack();
  await chats('studio');
  await contact('Sam Rivera').waitFor();
  assert.equal(await contact('Sam Rivera').getByText('Draft:').count(), 0);
  // The same on the first screen, where each card opens the account that it names.
  await click('Accounts');
  await card('studio').waitFor();
  await exchange();
  await round(page);
  await chats('studio');
  await contact('Sam Rivera').getByText('Draft: For Sam').waitFor();
  assert.equal(await selected.textContent(), 'studio');
  // A profile reaches the account that was chosen, by the name that it has when it is saved.
  const rosa = { chat: { id: 'room-9', name: 'Rosa Diaz', kind: 'direct' } };
  await hooks.studio!.receive(incoming('r1', 'Hello', rosa));
  await click('Accounts');
  await click('Settings');
  await click('Access for other programs');
  await click('Add profile');
  await dialog.getByLabel('Name', { exact: true }).fill('laptop');
  await dialog.getByLabel('studio').check();
  await exchange();
  await click('All chats');
  await dialog.getByLabel('Rosa Diaz').check();
  await click('Done');
  await click('Save');
  await until(() => profiles().includes('laptop'), 'the profile');
  const { accounts, chats: only } = access('laptop');
  assert.deepEqual([accounts, only], [['weekend'], { weekend: ['room-9'] }]);
  assert.deepEqual(errors, []);
});

test('what others write pretends nothing, and what is pasted arrives as it is', async (t) => {
  const { page, chats, contact, bubbles, box, toast, hooks, fits, errors } = await open(t);
  const site = 'https://example.org/';
  // The words, and the addresses that they lead to.
  const texts: [string, ...string[]][] = [
    [`Look at \u202e${site}ten.knab//:sptth`, `${site}ten.knab//:sptth`],
    [`(see ${site}a_(b), or ${site}c).`, `${site}a_(b)`, `${site}c`],
    [`${site}d\u202egpj.exe`, `${site}d`],
    [`other${site}e and ${site}f`, `${site}f`],
    [`_${site}one_ and ${site}two_, “${site}three”…`, `${site}one`, `${site}two_`, `${site}three`],
  ];
  for (const [i, [text]] of texts.entries()) await hooks.studio!.receive(incoming('link' + i, text));
  hooks.studio!.react('room-3', 'link0', {
    ...{ type: 'actor', actor: { id: 'Maya' }, emoji: 'a'.repeat(270), observedAt: Date.now() },
  });
  await chats('studio', 'Maya Chen');
  for (const [text, ...expected] of texts) {
    const links = bubbles.filter({ hasText: text }).locator('a');
    await links.nth(expected.length - 1).waitFor();
    assert.deepEqual(await links.evaluateAll((all) => all.map((a) => a.getAttribute('href'))), expected);
    assert.deepEqual(await links.allInnerTexts(), expected);
    for (const link of await links.all()) assert.equal(await link.getAttribute('dir'), 'ltr');
  }
  await fits();
  const feed = page.locator('.feed');
  assert.ok(await feed.evaluate((node) => node.scrollWidth <= node.clientWidth));
  assert.equal(await bubbles.last().getAttribute('aria-label'), 'Maya');
  // Copied cells carry a picture of themselves. A picture alone is a file.
  const paste = (cells: boolean) =>
    box.evaluate((node, cells) => {
      const clipboardData = new DataTransfer();
      if (cells) clipboardData.setData('text/plain', 'one\ttwo');
      if (cells) clipboardData.setData('text/html', '<table></table>');
      clipboardData.items.add(new File(['x'], 'image.png', { type: 'image/png' }));
      return node.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }),
      );
    }, cells);
  const attached = page.locator('.context');
  assert.equal(await paste(true), true);
  assert.equal(await attached.innerText(), '');
  assert.equal(await paste(false), false);
  await attached.getByText('image.png').waitFor();
  await page.locator('.thread').evaluate((node) => {
    const dataTransfer = new DataTransfer();
    for (const name of ['one.txt', 'two.txt']) dataTransfer.items.add(new File(['x'], name));
    node.dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }));
  });
  await attached.getByText('one.txt').waitFor();
  await toast.getByText('One file at a time. Only one.txt was attached.').waitFor();
  // The day turns while the page is open.
  await contact('Maya Chen').click();
  const day = page.locator('.day').last();
  assert.equal(await day.innerText(), 'Today');
  await round(page);
  await page.clock.install();
  await page.clock.setSystemTime(Date.now() + 86400000);
  await page.clock.runFor(4000);
  await day.getByText('Yesterday').waitFor();
  await contact('Maya Chen').locator('time').getByText('Yesterday').waitFor();
  assert.deepEqual(errors, []);
});

test('a long text opens in parts, without half of anything', async (t) => {
  const { chats, bubbles, hooks, errors } = await open(t);
  const site = 'https://example.org/' + 'a'.repeat(60);
  const texts = {
    // The first part would end inside the address.
    address: 'word '.repeat(318) + site + ' ' + 'more '.repeat(200) + 'the end',
    // These have no spaces to end at.
    symbols: 'x' + '😀'.repeat(1300),
    letters: 'Title\n' + '字'.repeat(2500),
    only: site + 'b'.repeat(2500),
  };
  for (const [id, text] of Object.entries(texts)) await hooks.studio!.receive(incoming(id, text));
  await chats('studio', 'Maya Chen');
  const part = (id: string) => bubbles.and(bubbles.page().locator(`[data-id="${id}"]`));
  const first = async (id: string) => (await part(id).locator('.copy').textContent())!;
  await part('only').waitFor();
  assert.ok((await first('address')).endsWith('word …'));
  assert.equal(await part('address').locator('a').count(), 0);
  assert.match(await first('symbols'), /^x(😀){799}…$/u);
  assert.match(await first('letters'), /^Title\n字{1594}…$/);
  assert.equal(await part('only').locator('a').getAttribute('href'), texts.only);
  assert.equal(await part('only').getByText('Read more').count(), 0);
  await part('address').getByText('Read more').click();
  assert.equal(await part('address').locator('a').getAttribute('href'), site);
  assert.equal(await first('address'), texts.address);
  assert.deepEqual(errors, []);
});

test('a long conversation stays light, and nothing in it gets old', async (t) => {
  const { page, chats, contact, bubbles, click, toast, hooks, store, sessions, errors } = await open(t);
  const { studio } = hooks;
  const start = Date.now() - 86400000;
  const many = (from: number, to: number, at = start) =>
    Promise.all(
      Array.from({ length: to - from }, (_, i) =>
        studio!.receive(
          incoming('n' + (from + i), 'Number ' + (from + i) + '.', { at: at + (from + i) * 1000 }),
        ),
      ),
    );
  await many(0, 330);
  await chats('studio', 'Maya Chen');
  await bubbles.getByText('Number 329.').waitFor();
  const feed = page.locator('.feed');
  const up = () => feed.evaluate((node) => (node.scrollTop = 0));
  const first = () => bubbles.first().innerText();
  // An update on its way does not undo what comes after it.
  const older: string[] = [];
  page.on('request', (r) => {
    const { args } = r.url().endsWith('/api') ? r.postDataJSON() : {};
    if (args?.older) older.push(args.older);
  });
  const arrive = await hold(page, 'messages.page');
  studio!.edit('room-3', 'n329', 'Number 329. Edited', Date.now());
  await round(page);
  await up();
  await page.waitForTimeout(300);
  await arrive();
  await bubbles.getByText('Number 329. Edited').waitFor();
  await bubbles.getByText('Number 230.').waitFor();
  assert.deepEqual(older, ['n280']);
  for (const n of [180, 130, 80]) {
    await up();
    await bubbles.getByText(`Number ${n}.`, { exact: true }).waitFor();
  }
  // The page holds a stretch of it, and goes on in both directions.
  assert.equal(await bubbles.count(), 200);
  assert.match(await first(), /Number 80\./);
  await page.getByRole('button', { name: 'Latest messages ↓' }).waitFor();
  // What arrives somewhere else brings nothing of it again.
  const stretch = () =>
    page
      .waitForResponse((r) => r.request().postDataJSON()?.op === 'messages.page')
      .then((r) => r.json() as Promise<{ rows?: unknown[]; mark: string }>);
  let answer = stretch();
  await hooks.personal!.receive(incoming('elsewhere', 'Somewhere else'));
  await round(page);
  assert.equal((await answer).rows?.length, 200);
  answer = stretch();
  await hooks.personal!.receive(incoming('again', 'And again'));
  await round(page);
  assert.deepEqual(Object.keys(await answer), ['mark']);
  // A change in it shows, also far from the end.
  studio!.edit('room-3', 'n100', 'Number one hundred', Date.now());
  await round(page);
  await bubbles.getByText('Number one hundred').waitFor();
  assert.equal(await bubbles.count(), 200);
  const down = () => feed.evaluate((node) => (node.scrollTop = node.scrollHeight));
  await down();
  await bubbles.getByText('Number 329.').waitFor();
  assert.equal(await bubbles.count(), 200);
  // So many at once that they do not reach what the person reads.
  await down();
  await feed.evaluate((node) => (node.scrollTop -= 600));
  const reading = await first();
  let away = true;
  await intercept(page, 'overview', (route) => (away ? route.abort() : route.fallback()));
  await many(400, 630, Date.now());
  away = false;
  await round(page);
  await page.getByRole('button', { name: 'Latest messages ↓' }).waitFor();
  assert.equal(await first(), reading);
  await click('Latest messages ↓');
  await bubbles.getByText('Number 629.').waitFor();
  // Only a few more, and the beginning that the person reads does not leave the page.
  for (const n of [530, 480, 430]) {
    await up();
    await bubbles.getByText(`Number ${n}.`, { exact: true }).waitFor();
  }
  assert.match(await first(), /Number 430\./);
  await many(630, 633, Date.now());
  await round(page);
  await page.getByRole('button', { name: 'Latest messages ↓' }).waitFor();
  assert.match(await first(), /Number 430\./);
  // A file that arrives later replaces the words in its place.
  const sql = (download: string, error: string) =>
    store.run(
      `UPDATE messages SET download=?,data=json_set(json_remove(data,'$.media.file'),'$.media.error',?)
 WHERE account='studio' AND id='m53'`,
      download,
      error,
    );
  await contact('Alex Kim').click();
  const search = page.getByLabel('Search', { exact: true });
  await search.fill('here’s the preview');
  await page.locator('.contact').filter({ hasText: 'Here’s the preview' }).click();
  await page.locator('.photo').waitFor();
  for (const [download, error, words] of [
    ['pending', 'waiting for the phone', 'Waiting for the phone, the only one that still has this file.'],
    ['pending', 'waiting for space', 'Waiting for free space.'],
    ['gone', 'no longer on the phone', 'Nobody has this file anymore.'],
    [
      'gone',
      'too old, it may still open on the phone',
      'Too old for WhatsApp. It may still open on the phone.',
    ],
    ['failed', 'the phone did not answer', 'This file could not be downloaded: the phone did not answer.'],
  ]) {
    sql(download, error);
    await round(page);
    await bubbles.getByText(words).waitFor();
    assert.equal(await bubbles.getByText('Try again').count(), download === 'failed' ? 1 : 0);
    assert.equal(await bubbles.getByText('Ask now').count(), error === 'waiting for the phone' ? 1 : 0);
    if (error !== 'waiting for the phone') continue;
    await click('Ask now');
    await toast.getByText('The phone is asked for this file first.').waitFor();
    assert.equal(store.one<{ tries: number }>("SELECT tries FROM attempts WHERE id='m53'")!.tries, -1);
  }
  await click('Try again');
  await toast.getByText('The file was asked for again.').waitFor();
  await sessions.m.fetchOne(store.account('studio'), sessions.client(store.account('studio')), () => true);
  await round(page);
  await page.locator('.photo').waitFor();
  // A film that the browser cannot show leaves everything around it in the same place.
  await studio!.receive(
    incoming('film', '', {
      ...{ at: minutes(20), pointer: 'fake' },
      media: { name: 'film.mp4', mime: 'video/mp4', size: 68 },
    }),
  );
  await sessions.m.fetchOne(store.account('studio'), sessions.client(store.account('studio')), () => true);
  await click('Latest messages ↓');
  await bubbles.filter({ hasText: 'film.mp4' }).scrollIntoViewIfNeeded();
  await bubbles.getByText('No preview. Download the file instead.').waitFor();
  const { height } = (await page.locator('.media').filter({ hasText: 'No preview' }).boundingBox())!;
  assert.ok(height > 230, 'the place of the player');
  assert.deepEqual(errors, []);
});

test('the end of a conversation is its end, also after what is new', async (t) => {
  const { page, chats, contact, bubbles, box, click, left, hooks, errors } = await open(t);
  const feed = page.locator('.feed');
  const distance = () => feed.evaluate((n) => n.scrollHeight - n.scrollTop - n.clientHeight);
  const pill = page.locator('.pill');
  await chats('studio', 'Maya Chen');
  await bubbles.nth(49).waitFor();
  await contact('Alex Kim').click();
  for (let n = 0; n < 40; n++)
    await hooks.studio!.receive(incoming('new' + n, 'News ' + n, { replyTo: n === 39 ? 'm0' : undefined }));
  await contact('Maya Chen').click();
  await page.locator('.fresh').waitFor();
  const follow = async () => {
    await feed.evaluate((node) => (node.scrollTop = node.scrollHeight));
    await bubbles.last().locator('.quote').click();
    await page.locator('.match').getByText('Archive needle').waitFor();
  };
  await follow();
  await click('Latest messages ↓');
  await bubbles.getByText('News 39').waitFor();
  assert.ok((await distance()) < 2, 'at the end');
  // What is sent from an older place is on the screen.
  await follow();
  await box.fill('On my way');
  await box.press('Enter');
  await left('On my way').waitFor();
  assert.ok((await distance()) < 2, 'the message that was sent');
  // Everything is on the screen, so nothing is left to go to.
  await contact('Alex Kim').click();
  const alex = { chat: { id: 'room-1', name: 'Alex Kim', kind: 'direct' }, from: 'Alex' };
  await hooks.studio!.receive(incoming('a1', 'About that', { ...alex, replyTo: 'm0' }));
  await bubbles.last().locator('.quote').click();
  await page.locator('.match').waitFor();
  // The list counts it before it is read, and forgets it with the reading.
  const arrive = await hold(page, 'messages.page');
  await hooks.studio!.receive(incoming('a2', 'In plain sight', alex));
  await contact('Alex Kim').getByText('In plain sight').waitFor();
  await arrive();
  await bubbles.getByText('In plain sight').waitFor();
  assert.ok(await pill.isHidden());
  const listed = await hold(page, 'chats.browse');
  await contact('Sam Rivera').click();
  assert.equal(await contact('Alex Kim').locator('.news').count(), 0);
  await listed();
  assert.deepEqual(errors, []);
});

test('a search finds people and words, and a conversation goes on from there', async (t) => {
  const { page, contact, bubbles, chats, hooks, click } = await open(t);
  const search = page.getByLabel('Search', { exact: true });
  hooks.studio!.edit('room-2', 'm0', 'Reunião às três', Date.now());
  await chats('studio');
  await contact('Sam Rivera').waitFor();
  await search.fill('maya');
  await page.locator('.contact').nth(1).waitFor({ state: 'detached' });
  await search.fill('reuniao AS');
  await contact('Sam Rivera').getByText('Reunião às três').waitFor();
  const marked = (name: string) => page.evaluate((name) => [...CSS.highlights.get(name)!].map(String), name);
  assert.deepEqual(await marked('listed'), ['Reunião às']);
  await contact('Sam Rivera').click();
  await page.locator('.match').getByText('Reunião às três').waitFor();
  const found = () => marked('found');
  assert.deepEqual(await found(), ['Reunião às']);
  await search.fill('preview.png');
  await contact('Maya Chen').getByText('preview.png').waitFor();
  await search.fill('workshop · 6');
  await page.locator('.contact').filter({ hasText: 'workshop · 6' }).click();
  const match = page.locator('.match').getByText('Notes for the workshop · 6');
  await match.waitFor();
  // Only what is open is marked: the message here, and its conversation without the search.
  const current = page.locator('.contact[aria-current]');
  assert.deepEqual(await current.locator('p').allInnerTexts(), ['Notes for the workshop · 6']);
  assert.equal(await bubbles.getByText('See you at 10 tomorrow!').count(), 0);
  // From the middle, to newer messages step by step or straight to the end.
  await page.locator('.feed').evaluate((node) => (node.scrollTop = node.scrollHeight));
  await bubbles.getByText('See you at 10 tomorrow!').waitFor();
  await contact('Maya Chen').click();
  await match.waitFor();
  await click('Latest messages ↓');
  await bubbles.getByText('See you at 10 tomorrow!').waitFor();
  await hooks.studio!.receive(incoming('live', 'Still live'));
  await bubbles.getByText('Still live').waitFor();
  await search.fill('nothing like this');
  await page.getByText('Nothing found for “nothing like this”.').waitFor();
  // More than one part, each read only once.
  for (let n = 0; n < 35; n++) await hooks.studio!.receive(incoming('bill' + n, 'Invoice ' + n + '.'));
  const asked: number[] = [];
  page.on('request', (r) => {
    const { op, args } = r.url().endsWith('/api') ? r.postDataJSON() : {};
    if (op === 'messages.search') asked.push(args.offset);
  });
  const results = page.locator('.chat-list .contact').filter({ hasText: /Invoice \d+\./ });
  await search.fill('invoice');
  await results.nth(29).waitFor();
  assert.equal(await results.count(), 30);
  await click('Load more');
  await results.nth(34).waitFor();
  await hooks.studio!.receive(incoming('live again', 'Something else'));
  await round(page);
  assert.equal(await results.count(), 35);
  assert.deepEqual(asked, [0, 30]);
  // One that is found keeps its place while others arrive. The words are on the screen, also in a tall one.
  // In a chat, "Subject:" is only something that a person wrote.
  const long = 'Subject: Terms\n\n' + 'A line of the contract.\n'.repeat(120) + 'Signature';
  await hooks.studio!.receive(incoming('contract', long, { at: Date.now() - 86400000 }));
  await search.fill('of the contract');
  // The place in the list begins shortly before the words.
  await contact('Maya Chen')
    .getByText(/^…Terms A line of the contract/)
    .waitFor();
  await search.fill('');
  await page.locator('.list-title').first().waitFor({ state: 'detached' });
  assert.deepEqual(await current.locator('strong').allInnerTexts(), ['Maya Chen']);
  await search.fill('signature');
  await contact('Maya Chen')
    .getByText(/^…(the )?contract\. Signature$/)
    .waitFor();
  await contact('Maya Chen').getByText('Signature').waitFor();
  await contact('Maya Chen').locator('.news').waitFor({ state: 'detached' });
  await contact('Maya Chen').first().waitFor();
  const arrive = await hold(page, 'messages.page');
  await results.first().waitFor({ state: 'detached' });
  await page.locator('.contact').filter({ hasText: 'Signature' }).click();
  await hooks.studio!.receive(incoming('meanwhile', 'Meanwhile'));
  await round(page);
  await arrive();
  await page.locator('.match').getByText('Subject: Terms').waitFor();
  const feed = page.locator('.feed');
  // How far the words are from the top of the screen.
  const depth = () =>
    feed.evaluate((node) => {
      const [first] = CSS.highlights.get('found')! as unknown as Range[];
      return first!.getBoundingClientRect().top - node.getBoundingClientRect().top;
    });
  assert.deepEqual(await found(), ['Signature']);
  const height = (await feed.boundingBox())!.height;
  assert.ok((await depth()) > 0 && (await depth()) < height, 'the words are on the screen');
  assert.equal(await bubbles.getByText('Meanwhile').count(), 0);
  await search.fill('terms');
  await page.locator('.contact').filter({ hasText: 'Terms' }).click();
  await page.waitForFunction(() => String([...CSS.highlights.get('found')!][0]) === 'Terms');
  assert.ok((await depth()) > 0 && (await depth()) < 120, 'the beginning is on the screen');
  await click('Latest messages ↓');
  await bubbles.getByText('Meanwhile').waitFor();
  assert.deepEqual(await found(), []);
  // The words are in sight in any language, and marked across a link. An old date has its year.
  const long2 = '… … … … … … … … … … … … 오늘 저녁에 회의를 하고 나서 식사합시다';
  await hooks.studio!.receive(incoming('ko', long2, { at: Date.UTC(2023, 7, 2, 12) }));
  await search.fill('식사');
  const korean = page.locator('.contact').filter({ hasText: '식사합시다' });
  await korean.waitFor();
  assert.match(await korean.locator('time').innerText(), /2023/);
  assert.deepEqual(await marked('listed'), ['식사']);
  await hooks.studio!.receive(incoming('plan', 'See https://example.org/plan before Monday'));
  await search.fill('plan before');
  await page.locator('.contact').filter({ hasText: 'before Monday' }).click();
  await page.locator('.match a').waitFor();
  assert.deepEqual(await found(), ['plan before']);
  // The conversation and one of its messages, both found. Only the message is open.
  await hooks.studio!.receive(incoming('thanks', 'Thank you, Maya'));
  await search.fill('maya');
  await page.locator('.contact').filter({ hasText: 'Thank you, Maya' }).nth(1).click();
  await page.locator('.match').getByText('Thank you, Maya').waitFor();
  assert.equal(await current.count(), 1);
  await search.fill('kim alex');
  await contact('Alex Kim').waitFor();
  await page.locator('.contact').nth(1).waitFor({ state: 'detached' });
  assert.deepEqual(await marked('listed'), ['Kim', 'Alex']);
  // What a message said before says why it was found.
  hooks.studio!.edit('room-1', 'm0', 'Nothing to see', Date.now());
  await search.fill('archive needle');
  await contact('Alex Kim').getByText('Before: Archive needle').waitFor();
});

test('back goes to the screen before, a reload stays, and Return on a phone breaks the line', async (t) => {
  const { page, contact, bubbles, box, chats, card, click, dialog, selected, sent, errors, fits } =
    await open(t, phone);
  const list = contact('Sam Rivera');
  await chats('studio', 'Maya Chen');
  await bubbles.nth(49).waitFor();
  await page.reload();
  await bubbles.nth(49).waitFor();
  await page.getByTitle('Conversation details').click();
  await dialog.getByText('Direct · studio').waitFor();
  await page.goBack();
  await dialog.waitFor({ state: 'hidden' });
  assert.ok(await box.isVisible());
  // That took no step from the screens.
  await page.goBack();
  await list.waitFor();
  await page.goForward();
  await bubbles.nth(49).waitFor();
  await box.fill('one');
  await box.press('Enter');
  await box.pressSequentially('two');
  assert.equal(await box.inputValue(), 'one\ntwo');
  assert.equal(sent.length, 0);
  await click('Chats');
  await list.waitFor();
  await list.click();
  await page.locator('.thread-head').getByText('Sam Rivera').waitFor();
  await page.goBack();
  await list.waitFor();
  await fits();
  await list.focus();
  await page.goBack();
  await card('work').waitFor();
  // What had the focus is gone. The keyboard goes on from this screen.
  assert.ok(await page.evaluate(() => document.activeElement !== document.body));
  // The last account opens again by itself.
  await click('Chats');
  await list.waitFor();
  assert.equal(await selected.textContent(), 'studio');
  await click('Accounts');
  await card('work').waitFor();
  // Every control has room for a finger, also on the smallest screens.
  await page.setViewportSize({ width: 320, height: 640 });
  await chats('studio', 'Maya Chen');
  await bubbles.nth(49).waitFor();
  const small = await page.getByRole('button').evaluateAll((all) =>
    all
      .filter((b) => {
        const { width, height } = b.getBoundingClientRect();
        return b.checkVisibility() && Math.min(width, height) < 36;
      })
      .map((b) => b.outerHTML.slice(0, 200)),
  );
  assert.deepEqual(small, []);
  // Some phones zoom in on a field with small letters.
  const letters = () =>
    page
      .locator('input, select, textarea')
      .evaluateAll((all) => all.map((node) => parseFloat(getComputedStyle(node).fontSize)));
  assert.ok((await letters()).every((size) => size >= 16));
  await click('Accounts');
  await card('studio').getByText('Manage').click();
  await dialog.getByLabel('Bring older messages').waitFor();
  assert.ok((await letters()).every((size) => size >= 16));
  assert.deepEqual(errors, []);
});

test('every state of an account says what happens and offers the way out', async (t) => {
  const { page, card, click, dialog, toast, hooks, store, sessions, api } = await open(t);
  hooks.work!.stopped(true, 'The phone disconnected this device.');
  await card('work').getByText('Signed out. New messages are not being saved.').waitFor();
  await card('work').getByText('The phone disconnected this device.').waitFor();
  await card('work').getByText('Sign in').click();
  await dialog.getByLabel('API ID').waitFor();
  await click('Close');
  await card('studio').getByText('Manage').click();
  await click('Pause');
  await card('studio').getByText('New messages wait until you resume.').waitFor();
  await card('studio').getByRole('button', { name: 'Resume' }).click();
  await card('studio').getByText('Up to date').waitFor();
  store.run(
    "UPDATE messages SET download='failed',data=json_remove(data,'$.media.file') WHERE account='studio' AND id='m53'",
  );
  await round(page);
  await card('studio').getByText('Manage').click();
  await click('Try the failed files again');
  await toast.getByText('1 file asked for again.').waitFor();
  const { download } = store.one<{ download: string }>(
    "SELECT download FROM messages WHERE account='studio' AND id='m53'",
  )!;
  assert.equal(download, 'pending');
  await card('studio').getByText('Downloading 1 file…').waitFor();
  const waits = (error: string) =>
    store.run(
      "UPDATE messages SET data=json_set(data,'$.media.error',?) WHERE account='studio' AND id='m53'",
      error,
    );
  waits('waiting for space');
  await round(page);
  await card('studio').getByText('Waiting for space for 1 file').waitFor();
  waits('waiting for the phone');
  await round(page);
  await card('studio').getByText('Waiting for the phone to send 1 older file').waitFor();
  await card('studio').getByText('Manage').click();
  await dialog.getByText('The ones that wait for the phone come a few per minute').waitFor();
  waits('too old, it may still open on the phone');
  store.run("UPDATE messages SET download='gone' WHERE account='studio' AND id='m53'");
  await round(page);
  await dialog.getByText('The ones that are no longer available may still open on the phone.').waitFor();
  await dialog.getByText('No longer available', { exact: true }).waitFor();
  // The dialog goes on telling what happens, and keeps what is being typed.
  await dialog.getByLabel('Space limit in GB').fill('7');
  await dialog.getByText(/^58 messages/).waitFor();
  await hooks.studio!.receive(incoming('one more', 'One more'));
  await dialog.getByText(/^59 messages/).waitFor();
  await api.call('owner', 'sync.pause', { account: 'studio' });
  await dialog.getByText('New messages wait until you resume.').waitFor();
  assert.equal(await dialog.getByRole('button', { name: 'Pause' }).count(), 0);
  assert.equal(await dialog.getByLabel('Space limit in GB').inputValue(), '7');
  await dialog.getByRole('button', { name: 'Resume' }).click();
  await dialog.waitFor({ state: 'hidden' });
  // The keyboard stays where it was while the cards change.
  const manage = card('personal').getByText('Manage');
  await manage.focus();
  sessions.tick();
  await card('studio').getByText('Up to date').waitFor();
  assert.ok(await manage.evaluate((node) => node === document.activeElement));
  await page.keyboard.press('Enter');
  await dialog.getByText('Files and space').waitFor();
  await page.keyboard.press('Escape');
  assert.ok(await manage.evaluate((node) => node === document.activeElement));
  hooks.personal!.stopped(true, 'The phone disconnected this device.');
  await round(page);
  await card('personal').getByRole('button', { name: 'Sign in' }).waitFor();
  assert.ok(await manage.evaluate((node) => node === document.activeElement));
});

test('an account is added by a code on the phone or by answering questions', async (t) => {
  const { page, click, card, chats, dialog, toast, selected, hooks, errors } = await open(t);
  const next = (label: string, value: string) => dialog.getByLabel(label, { exact: true }).fill(value);
  await click('Add account');
  await dialog.getByText('Links like WhatsApp Web').click();
  // The suggested name is ready to be typed over.
  assert.equal(await page.evaluate(() => getSelection()!.toString()), 'whatsapp');
  await page.keyboard.type('studio');
  await page.keyboard.press('Enter');
  await dialog.getByText('Another account already has this name.').waitFor();
  await next('Name', 'phone');
  await page.keyboard.press('Enter');
  await dialog.getByRole('img', { name: 'QR code' }).waitFor();
  await click('Close');
  await chats('phone');
  await click('Manage account');
  await dialog.getByRole('button', { name: 'Sign in' }).click();
  await dialog.getByRole('img', { name: 'QR code' }).waitFor();
  await click('Use the phone number instead');
  await next('Phone number', '555');
  await click('Get a code');
  await dialog.getByText('Enter the phone number with + and country code.').waitFor();
  await next('Phone number', '+1 (202) 555-0111');
  await page.keyboard.press('Enter');
  await dialog.getByText('ABCD-EFGH').waitFor();
  hooks.phone!.ready('phone-id');
  await toast.getByText('Connected. Earlier messages come in the background.').waitFor();
  // The screen that asked for the login stays.
  await page.getByText('Select a conversation').waitFor();
  assert.equal(await selected.textContent(), 'phone');
  await click('Accounts');
  await card('phone').getByText('Up to date').waitFor();
  await click('Add account');
  await dialog.getByText('Needs your own Telegram API').click();
  await click('Continue');
  await next('API ID', '12345');
  await next('API hash', 'a'.repeat(32));
  await next('Phone number', '+12025550112');
  // The code arrives, and its answer does not.
  let lost = 0;
  await intercept(page, 'pair.answer', async (route) => {
    if (lost++) return route.continue();
    await route.fetch();
    await route.abort();
  });
  await click('Continue');
  await next('Login code', '11111');
  await page.keyboard.press('Enter');
  await dialog.getByText('Telegram did not accept this code. Try again.').waitFor();
  await next('Two-step verification', 'secret');
  await page.keyboard.press('Enter');
  await card('telegram').getByText('Up to date').waitFor();
  assert.deepEqual(errors, []);
});

test('account changes and local cleanup require a reviewed preview', async (t) => {
  const { page, card, click, chats, box, dialog, toast, store } = await open(t);
  const manage = (id: string) => card(id).getByText('Manage').click();
  const doubt = page.getByText(/Not confirmed. It may have been sent/);
  await chats('studio', 'Alex Kim');
  await box.fill('uncertain');
  await box.press('Enter');
  await doubt.waitFor();
  await page.reload();
  await doubt.waitFor();
  await click('Accounts');
  await click('Settings');
  await click('Access for other programs');
  await click('Add profile');
  await click('Save');
  await dialog.getByText('Enter a name.').waitFor();
  const name = dialog.getByLabel('Name', { exact: true });
  await name.fill('../editor');
  await dialog.getByLabel('Send messages').check();
  await dialog.getByLabel('studio').check();
  await click('All chats');
  await dialog.getByLabel('Search').fill('maya');
  // Enter only looks for the name.
  await dialog.getByLabel('Search').press('Enter');
  await dialog.getByLabel('Sam Rivera').waitFor({ state: 'detached' });
  await dialog.getByLabel('Maya Chen').check();
  await click('Done');
  await dialog.getByText('Only 1 chat').waitFor();
  // Who tries all accounts and gives up has only the ones chosen before.
  const every = dialog.getByLabel('All accounts, also future ones');
  await every.check();
  assert.equal(await dialog.getByLabel('weekend').isChecked(), true);
  await every.uncheck();
  assert.equal(await dialog.getByLabel('weekend').isChecked(), false);
  assert.equal(await dialog.getByLabel('studio').isChecked(), true);
  // A refusal of the service keeps everything typed.
  await click('Save');
  await dialog.locator('.error').waitFor();
  assert.equal(await dialog.getByLabel('Send messages').isChecked(), true);
  await name.fill('editor');
  await name.press('Enter');
  await toast.getByText('Profile saved.').waitFor();
  assert.deepEqual(access('editor').chats, { studio: ['room-3'] });
  await click('Settings');
  await click('Access for other programs');
  await dialog.getByText('Read messages · Send messages').click();
  await dialog.getByText('Only 1 chat').waitFor();
  assert.equal(await page.evaluate(() => document.activeElement!.textContent), 'Edit profile');
  await dialog.getByLabel('All accounts, also future ones').check();
  assert.equal(await dialog.getByLabel('weekend').isDisabled(), true);
  await click('Save');
  await toast.getByText('Profile saved.').waitFor();
  const saved = access('editor');
  assert.deepEqual([saved.accounts, saved.chats], [['*'], { studio: ['room-3'] }]);
  // The limits of an account that no longer exists can be left out.
  setProfile('editor', { ...saved, chats: { studio: ['room-3'], gone: ['room-0'] } });
  await click('Settings');
  await click('Access for other programs');
  await dialog.getByText('Read messages · Send messages').click();
  await click('Save');
  await dialog.getByText('There is no account gone. Leave it out of this profile.').waitFor();
  await every.uncheck();
  await every.check();
  await dialog.getByLabel('gone').uncheck();
  // Trying other choices does not bring it back.
  await every.uncheck();
  assert.equal(await dialog.getByLabel('gone').isChecked(), false);
  await every.check();
  await click('Save');
  await toast.getByText('Profile saved.').waitFor();
  assert.deepEqual(access('editor').chats, { studio: ['room-3'] });
  // What a profile reaches comes first, also what is no longer here, and Enter only searches.
  setProfile('editor', { ...saved, accounts: ['studio'], chats: { studio: ['room-0', 'left'] } });
  await click('Settings');
  await click('Access for other programs');
  await dialog.getByText('Read messages · Send messages').click();
  await dialog.getByLabel('Download files').check();
  await click('Only 2 chats');
  const boxes = dialog.locator('.chat-list label');
  await boxes.nth(4).waitFor();
  assert.deepEqual((await boxes.allInnerTexts()).slice(0, 2), ['Project team', 'left (gone)']);
  assert.equal(await dialog.locator('.chat-list input:checked').count(), 2);
  await dialog.getByLabel('Search').fill('sam');
  await dialog.getByLabel('Search').press('Enter');
  await dialog.getByLabel('Maya Chen').waitFor({ state: 'detached' });
  await dialog.getByLabel('Sam Rivera').check();
  await dialog.getByLabel('Search').fill('');
  await dialog.getByLabel('left (gone)').uncheck();
  await click('Done');
  // Who only thinks about deleting it loses nothing.
  await click('Delete');
  await dialog.getByText('Delete editor?').waitFor();
  await click('Cancel');
  assert.equal(await dialog.getByLabel('Download files').isChecked(), true);
  await click('Save');
  await toast.getByText('Profile saved.').waitFor();
  assert.deepEqual(access('editor').chats, { studio: ['room-0', 'room-2'] });
  await manage('studio');
  await click('Rename');
  await dialog.getByLabel('New name').fill('studio-two');
  await click('Continue');
  await dialog.getByText('Rename account?').waitFor();
  assert.equal(store.account('studio').id, 'studio');
  await click('Rename');
  await card('studio-two').waitFor();
  // The doubt about a message goes along, and stays after the page is loaded again.
  await page.reload();
  await chats('studio-two', 'Alex Kim');
  await doubt.waitFor();
  await click('Accounts');
  await manage('studio-two');
  await click('Delete old messages or files');
  await dialog.getByLabel('Older than').selectOption('date');
  await dialog.getByLabel('Before this date (UTC)').fill(new Date().toISOString().slice(0, 10));
  await click('Continue');
  await dialog.getByText('Delete from this archive?').waitFor();
  await dialog.getByText('This cannot be undone.').waitFor();
  // Enter is only for safe answers.
  await page.keyboard.press('Enter');
  await dialog.getByLabel('Older than').waitFor();
  assert.equal(store.usage('studio-two').messages, 58);
  await click('Back');
  await click('Remove account');
  const confirm = dialog.getByLabel('Type studio-two to confirm');
  // A phone would begin it with a capital.
  assert.equal(await confirm.getAttribute('autocapitalize'), 'none');
  await confirm.fill('studio-two');
  await dialog.getByRole('button', { name: 'Remove account', exact: true }).click();
  await card('studio-two').getByText('Disconnected. Its messages stay here.').waitFor();
  assert.equal(store.usage('studio-two').messages, 58);
});

test('a person chooses what chats keep, and what is here only leaves when they say so', async (t) => {
  const { page, card, click, contact, bubbles, box, dialog, toast, chats, hooks, sessions, store, errors } =
    await open(t);
  const files = (id: string) => ({
    media: { name: id + '.png', mime: 'image/png', size: 68 },
    pointer: 'fake',
  });
  const team = { id: 'room-0', name: 'Project team', kind: 'group' };
  const states = () =>
    Object.fromEntries(
      store
        .all<{ id: string; download: string }>(
          "SELECT id,download FROM messages WHERE account='personal' AND id LIKE 'photo%'",
        )
        .map((r) => [r.id, r.download]),
    );
  const fetch = () => {
    const a = store.account('personal');
    return sessions.m.fetchOne(a, sessions.client(a), () => true);
  };
  await hooks.personal!.receive(incoming('photo-1', '', { ...files('one'), chat: team }));
  await fetch();
  assert.deepEqual(states(), { 'photo-1': '' });
  const option = (name: string) => dialog.getByRole('button', { name: new RegExp('^' + name) });
  const line = (name: string) => dialog.locator('.mark').filter({ hasText: name });
  const manage = async (id: string) => {
    await card(id).getByText('Manage').click();
    await click('What to keep');
    await line('Maya Chen').waitFor();
  };
  await manage('personal');
  // The largest first, also when nothing of it is here.
  assert.match(
    (await dialog.locator('.mark').first().innerText()).replace(/\n/g, ' '),
    /^(Maya Chen|Project team)/,
  );
  await option('Groups').click();
  assert.equal(await option('Everything').getAttribute('aria-current'), 'true');
  // Files that a chat keeps are not offered for deletion.
  assert.equal(await dialog.getByText('Delete the files that are here').count(), 0);
  await option('Text only').click();
  await dialog.getByText('1 file · 68 B').waitFor();
  assert.equal(await page.evaluate(() => document.activeElement!.textContent), 'Keep them');
  await click('Keep them');
  await option('Groups Text only').waitFor();
  await line('Project team').getByText('Group · Text only').waitFor();
  assert.deepEqual(states(), { 'photo-1': '' });
  // Several at once. Giving up changes nothing, and what was marked stays.
  assert.equal(await dialog.getByRole('button', { name: 'Choose', exact: true }).isDisabled(), true);
  await line('Alex Kim').getByRole('checkbox').check();
  await line('Sam Rivera').getByRole('checkbox').check();
  await click('Choose for 2 chats');
  assert.equal(await option('Like its type').getAttribute('aria-current'), 'true');
  await option('Nothing').click();
  await dialog.getByText(/will not be saved.*looks for them on Telegram/).waitFor();
  // Enter is only for safe answers.
  await page.keyboard.press('Enter');
  await option('Like its type').waitFor();
  assert.equal(store.all('SELECT * FROM keeping').length, 1);
  await click('Back');
  assert.equal(await line('Alex Kim').getByRole('checkbox').isChecked(), true);
  await click('Choose for 2 chats');
  await option('Nothing').click();
  await page.waitForTimeout(600);
  await click('Stop saving');
  await line('Alex Kim').getByText('Direct chat · Nothing, chosen for this chat').waitFor();
  assert.equal(await dialog.getByRole('checkbox', { checked: true }).count(), 0);
  // The same once more, which changes no line.
  await line('Alex Kim').getByRole('checkbox').check();
  await click('Choose for 1 chat');
  await option('Nothing').click();
  await page.waitForTimeout(600);
  await click('Stop saving');
  await dialog.getByText('Mark one or more chats.').waitFor();
  assert.equal(await dialog.getByRole('checkbox', { checked: true }).count(), 0);
  // A search finds also who never wrote.
  await dialog.getByLabel('Search').fill('sam');
  await line('Maya Chen').waitFor({ state: 'detached' });
  await dialog.getByLabel('Search').press('Enter');
  await line('Sam Rivera').waitFor();
  await click('Close');

  // In the conversation, a file comes when a person asks for it.
  await hooks.personal!.receive(incoming('photo-2', '', { ...files('two'), chat: team }));
  await chats('personal', 'Project team');
  const second = bubbles.filter({ hasText: 'two.png' });
  await second.getByText('Not downloaded, as chosen.').waitFor();
  await second.getByRole('button', { name: 'Download', exact: true }).click();
  await toast.getByText('The file is on its way.').waitFor();
  assert.equal(states()['photo-2'], 'pending');
  await fetch();
  await page.waitForFunction(
    () => document.querySelectorAll<HTMLImageElement>('.photo')[1]?.naturalWidth === 1,
  );
  // The conversation follows a choice while it is open.
  await hooks.personal!.receive(incoming('photo-3', '', { ...files('three'), chat: team }));
  const third = bubbles.filter({ hasText: 'three.png' });
  await third.getByText('Not downloaded, as chosen.').waitFor();
  await page.locator('.recipient').click();
  await click('Text only');
  await option('Everything').click();
  await toast.getByText('Saved. 1 file (68 B) will be downloaded.').waitFor();
  await dialog.getByRole('button', { name: 'Everything', exact: true }).waitFor();
  await round(page);
  assert.ok(await dialog.locator('.error').isHidden());
  await click('Close');
  await third.getByText('Waiting to download.').waitFor();
  await page.locator('.recipient').click();
  await click('Everything');
  await option('Like its type').click();
  await dialog.getByText('Delete the files that are here?').waitFor();
  await click('Keep them');
  await click('Close');
  await third.getByText('Not downloaded, as chosen.').waitFor();
  // One that keeps nothing says so, and its details bring it back.
  await contact('Alex Kim').click();
  const notice = page.getByText('New messages are not saved, as chosen for this chat.');
  await notice.waitFor();
  await hooks.personal!.receive(
    incoming('lost', 'Never here', { chat: { id: 'room-1', name: 'Alex Kim', kind: 'direct' } }),
  );
  await box.fill('Hello');
  await box.press('Enter');
  await toast.getByText('Sent. This conversation does not keep a copy here.').waitFor();
  // After a reload it says so before the list comes.
  const list = await hold(page, 'chats.browse');
  await page.reload();
  await notice.waitFor();
  await list();
  assert.equal(await bubbles.filter({ hasText: 'Never here' }).count(), 0);
  await page.locator('.recipient').click();
  await click('Nothing');
  await option('Like its type').click();
  await dialog.getByRole('button', { name: 'Everything', exact: true }).waitFor();
  assert.ok(await notice.isHidden());
  await click('Close');
  await hooks.personal!.receive(
    incoming('found', 'Here again', { chat: { id: 'room-1', name: 'Alex Kim', kind: 'direct' } }),
  );
  await bubbles.filter({ hasText: 'Here again' }).waitFor();

  // What leaves from Telegram may come back. From WhatsApp it does not.
  await click('Accounts');
  await manage('personal');
  await option('Groups').click();
  await click('Delete the files that are here');
  await dialog.getByText('2 files · 136 B').waitFor();
  await dialog.getByText(/again while Telegram keeps it/).waitFor();
  await page.waitForTimeout(600);
  await click('Delete files');
  await toast.getByText('2 files deleted.').waitFor();
  const left = { 'photo-1': 'skipped', 'photo-2': 'skipped', 'photo-3': 'skipped' };
  assert.deepEqual(states(), left);
  await click('Close');
  await card('personal').getByText('Manage').click();
  await dialog.getByText('Left out by choice').waitFor();
  await click('Close');
  await manage('studio');
  assert.equal(await option('Supergroups').count(), 0);
  await line('Maya Chen').getByRole('checkbox').check();
  await click('Choose for 1 chat');
  await option('Text only').click();
  await dialog.getByText(/WhatsApp does not send these files again/).waitFor();
  await page.waitForTimeout(600);
  await click('Delete files');
  await toast.getByText('1 file deleted.').waitFor();
  await click('Close');
  await chats('studio', 'Maya Chen');
  await bubbles.getByText('Removed from this archive.').waitFor();
  assert.deepEqual(errors, []);
});
test('a choice names whom it reaches, and what is not here says why', async (t) => {
  const { page, card, click, bubbles, box, dialog, toast, chats, hooks, sessions, store, api, errors } =
    await open(t);
  const keep = async (args: object) => {
    const all = { account: 'personal', ...args };
    const { confirmation } = (await api.call('owner', 'chats.keep', all)) as { confirmation: string | null };
    if (confirmation) await api.call('owner', 'chats.keep', { ...all, confirmation });
  };
  const option = (name: string) => dialog.getByRole('button', { name: new RegExp('^' + name) });
  const line = (name: string) => dialog.locator('.mark').filter({ hasText: name });
  // Every file of the direct chats is with Maya, who keeps them.
  await keep({ chat: 'room-3', keep: 'everything' });
  await keep({ kind: 'direct', keep: 'text' });
  await card('personal').getByText('Manage').click();
  await click('What to keep');
  await option('Direct chats').click();
  await dialog.getByText('Chats with a choice of their own keep it.').waitFor();
  assert.equal(await dialog.getByText('Delete the files that are here').count(), 0);
  await click('Back');
  // A search may hide a mark, and the choice still reaches it.
  await line('Alex Kim').getByRole('checkbox').check();
  await dialog.getByLabel('Search').fill('maya');
  await line('Alex Kim').waitFor({ state: 'detached' });
  await line('Maya Chen').getByRole('checkbox').check();
  await click('Choose for 2 chats');
  const both = dialog.getByText('Alex Kim, Maya Chen');
  await both.waitFor();
  await option('Nothing').click();
  await dialog.getByText('Stop saving new messages?').waitFor();
  await both.waitFor();
  await click('Close');
  // Without any chat, nobody searched for a name yet.
  await sessions.connect(store.add('empty', 'telegram', undefined, 30, 0));
  await card('empty').getByText('Manage').click();
  await click('What to keep');
  await dialog.getByText('No conversations yet.').waitFor();
  await dialog.getByLabel('Search').fill('maya');
  await dialog.getByText('Nobody with this name.').waitFor();
  await click('Close');

  await keep({ kind: 'group', keep: 'text' });
  const chat = { id: 'room-0', name: 'Project team', kind: 'group' };
  const media = { name: 'trailer.mp4', mime: 'video/mp4', size: 68 };
  await hooks.personal!.receive(incoming('trailer', '', { chat, media, pointer: 'fake' }));
  await chats('personal', 'Project team');
  const trailer = bubbles.filter({ hasText: 'trailer.mp4' });
  await trailer.getByText('Not downloaded, as chosen.').waitFor();
  // Even if only the phone had it, nobody can ask for it anymore.
  store.run(
    "UPDATE messages SET data=json_set(data,'$.media.error','waiting for the phone') WHERE id='trailer'",
  );
  hooks.personal!.deleted('room-0', ['trailer']);
  await trailer.getByText('Not downloaded before the message was deleted.').waitFor();
  assert.equal(await trailer.getByRole('button', { name: /Download|Ask now/ }).count(), 0);
  // Somebody of whom nothing was ever saved also has a choice.
  await keep({ kind: 'direct', keep: 'nothing' });
  await click('New message');
  await dialog.getByLabel('To').fill('@example');
  await click('Continue');
  await page.locator('.thread-head').getByText('New contact').waitFor();
  await box.fill('Hello');
  await click('Send');
  await click('Send message');
  await toast.getByText('Sent. This conversation does not keep a copy here.').waitFor();
  await page.locator('.recipient').click();
  await dialog.getByRole('button', { name: 'Nothing', exact: true }).click();
  await option('Everything').click();
  await dialog.getByRole('button', { name: 'Everything', exact: true }).waitFor();
  const own =
    "SELECT keep FROM keeping WHERE account='personal' AND scope NOT IN ('direct','group','room-3')";
  assert.deepEqual(
    store.all<{ keep: string }>(own).map((r) => r.keep),
    ['everything'],
  );
  assert.deepEqual(errors, []);
});
test('a slow answer about what to keep never opens anything over what the person does next', async (t) => {
  const { page, card, click, dialog, toast, hooks, sessions, store, api, fits, contact } = await open(
    t,
    phone,
  );
  const team = { id: 'room-0', name: 'Project team', kind: 'group' };
  await hooks.personal!.receive(
    incoming('photo', '', {
      chat: team,
      media: { name: 'one.png', mime: 'image/png', size: 68 },
      pointer: 'fake',
    }),
  );
  const a = store.account('personal');
  await sessions.m.fetchOne(a, sessions.client(a), () => true);
  const option = (name: string) => dialog.getByRole('button', { name: new RegExp('^' + name) });
  const groups = async () => {
    await card('personal').getByText('Manage').click();
    await click('What to keep');
    await option('Groups').click();
  };
  await groups();
  await click('Back');
  // Nothing is wider than the screen of a phone.
  assert.ok(await dialog.evaluate((n) => n.scrollWidth <= n.clientWidth));
  await option('Groups').click();
  let release = await hold(page, 'chats.keep');
  await option('Text only').click();
  await click('Close');
  await card('studio').getByText('Manage').click();
  await dialog.getByText('Files and space').waitFor();
  await release();
  await toast.getByText('Saved.').waitFor();
  assert.equal(await dialog.locator('h2').innerText(), 'studio');
  await click('Close');
  // The choice was saved. The question about the files waits for the person to come back.
  await groups();
  assert.equal(await option('Text only').getAttribute('aria-current'), 'true');
  release = await hold(page, 'attachments.release');
  await option('Text only').click();
  await option('Groups').waitFor();
  await click('Back');
  await release();
  await dialog.getByText('Files and space').waitFor();
  assert.equal(await dialog.getByText('Delete the files that are here?').count(), 0);
  await click('Close');
  // The person confirmed, and went on.
  await groups();
  await click('Delete the files that are here');
  await page.waitForTimeout(600);
  release = await hold(page, 'attachments.release');
  await click('Delete files');
  await click('Close');
  await card('studio').getByText('Manage').click();
  await click('What to keep');
  await release();
  await toast.getByText('1 file deleted.').waitFor();
  assert.equal(await dialog.locator('h2').innerText(), 'What to keep in studio');
  await click('Close');
  // An older answer never takes the place of a newer one.
  await card('personal').getByText('Manage').click();
  await click('What to keep');
  const lines = dialog.locator('.mark');
  await lines.nth(3).waitFor();
  release = await hold(page, 'chats.usage');
  await dialog.getByLabel('Search').fill('sam');
  await page.waitForTimeout(500);
  const args = { account: 'personal', kind: 'channel', keep: 'text' };
  await api.call('owner', 'chats.keep', args);
  await dialog.getByLabel('Search').fill('maya');
  await option('Channels Text only').waitFor();
  await release();
  await option('Channels Text only').waitFor({ timeout: 1000 });
  assert.match(await lines.first().innerText(), /^Maya Chen/);
  await click('Close');
  // The choice for one conversation says nothing about the one that is open now.
  await card('personal').getByText('Open chats').click();
  await contact('Alex Kim').click();
  await page.locator('.recipient').click();
  release = await hold(page, 'chats.keep');
  await click('Everything');
  await option('Nothing').click();
  await click('Close');
  await release();
  assert.ok(await dialog.isHidden());
  await page.locator('.recipient').click();
  await click('Everything');
  await option('Nothing').click();
  await page.waitForTimeout(600);
  release = await hold(page, 'chats.usage');
  await click('Stop saving');
  await click('Close');
  await click('Back to chats');
  await contact('Sam Rivera').click();
  // The list would put it right a moment later.
  const list = await hold(page, 'chats.browse');
  await release();
  assert.ok(await page.getByText('New messages are not saved').isHidden());
  await list();
  await click('Back to chats');
  await contact('Project team').waitFor();
  await fits();
});
test('an inbox is added, read and cleaned without any way to send', async (t) => {
  const { page, card, click, contact, bubbles, dialog, toast, errors } = await open(t);
  const mail = await new ImapServer().listen(t);
  const shop = { name: 'Example shop', from: 'shop@example.org' };
  mail.deliver({ ...shop, subject: 'Invoice for January', at: Date.now() - 60000 });
  mail.deliver({ ...shop, subject: 'Removed elsewhere' });
  await click('Add account');
  await dialog.getByText('Copies an inbox').click();
  assert.equal(await dialog.getByLabel('Messages to bring').inputValue(), '0');
  assert.equal(await dialog.getByLabel('Name').inputValue(), 'email');
  await dialog.getByLabel('Name').fill('receipts');
  await dialog.getByLabel('Name').press('Enter');
  await dialog.getByLabel('IMAP server').fill(mail.address);
  await dialog.getByLabel('User').fill(mail.user);
  await dialog.getByLabel('Password').fill('wrong');
  await click('Connect');
  await dialog.getByText('The server refused this user or password.').waitFor();
  await click('Try again');
  assert.equal(await dialog.getByLabel('User').inputValue(), mail.user);
  await dialog.getByLabel('Password').fill(mail.password);
  await dialog.getByLabel('Password').press('Enter');
  await card('receipts').getByText('Up to date').waitFor();
  await card('receipts').getByText('Open chats').click();
  await contact('Example shop <shop@example.org>').click();
  await bubbles.getByText('Invoice for January').waitFor();
  // An inbox is always copied whole.
  await page.locator('.recipient').click();
  await dialog.getByText('Address for the terminal and other programs').waitFor();
  assert.equal(await dialog.getByText('What to keep').count(), 0);
  await click('Close');
  for (const name of ['New message', 'Send', 'Attach file', 'Reply'])
    assert.equal(await page.getByRole('button', { name, exact: true }).count(), 0);
  mail.expunge(2);
  await page.getByText('No longer in the inbox.').waitFor();
  assert.ok(await bubbles.getByText('Removed elsewhere').isVisible());
  await bubbles.first().getByRole('button', { name: 'Delete email' }).click();
  await dialog.getByText('Subject: Invoice for January').waitFor();
  assert.equal(mail.trash.length, 0);
  await dialog.getByRole('button', { name: 'Delete email', exact: true }).click();
  await toast.getByText('Email deleted.').waitFor();
  assert.equal(await bubbles.getByText('Invoice for January').count(), 0);
  assert.equal(mail.trash.length, 1);
  // The only email of someone leaves an empty conversation, and nothing broken.
  mail.deliver({ name: 'Once', from: 'once@example.org', subject: 'Only one' });
  await contact('Once <once@example.org>')
    .getByText(/^Only one/)
    .waitFor();
  // A question that comes late is not about the sender who is open now.
  const arrive = await hold(page, 'messages.delete');
  await click('Delete email');
  await contact('Once <once@example.org>').click();
  await bubbles.locator('.subject').getByText('Only one').waitFor();
  await arrive();
  assert.ok(await dialog.isHidden());
  await contact('Once <once@example.org>').focus();
  await page.keyboard.press('Enter');
  await bubbles.getByText('Only one').waitFor();
  assert.ok(await page.locator('.feed').evaluate((node) => node === document.activeElement));
  await click('Delete email');
  await dialog.getByRole('button', { name: 'Delete email', exact: true }).click();
  await page.getByText('No saved messages.').waitFor();
  await round(page);
  await round(page);
  assert.equal(await page.locator('#connection').innerText(), 'Live');
  assert.ok(await page.locator('#notice').isHidden());
  // The mailbox moves to another server.
  const other = await new ImapServer().listen(t);
  mail.refusal = '[UNAVAILABLE] Busy';
  for (const { socket } of mail.sessions) socket.destroy();
  await click('Accounts');
  await card('receipts').getByText('No connection. Trying again by itself.').waitFor();
  await card('receipts').getByText('Manage').click();
  assert.equal(await dialog.getByText('What to keep').count(), 0);
  await click('Change the server or the password');
  await dialog.getByLabel('IMAP server').fill(other.address);
  await dialog.getByLabel('User').fill(other.user);
  await dialog.getByLabel('Password').fill(other.password);
  await click('Connect');
  await toast.getByText('Connected.').waitFor();
  assert.deepEqual(errors, []);
});
test('the activity log tells people from AIs, and a line opens its conversation', async (t) => {
  const { page, click, chats, card, bubbles, box, left, dialog, store, api, errors } = await open(t);
  const lines = dialog.locator('.log > .use, .log summary'),
    head = page.locator('.thread-head'),
    who = dialog.getByLabel('Who'),
    what = dialog.getByLabel('What');
  // Without the times, which are checked below.
  const said = async () =>
    (await lines.allInnerTexts()).map((text) =>
      text
        .split('\n')
        .slice(1)
        .join(' · ')
        .replace(/ · since [^·]+/, ''),
    );
  const command = (op: string, args: object) => api.call('owner', op, { account: 'studio', ...args });
  await click('Activity');
  await dialog.getByText('Nobody did anything since this log began.').waitFor();
  await click('Close');
  for (const chat of ['room-0', 'room-1', 'room-2', 'room-3']) await command('messages.list', { chat });
  await chats('studio', 'Maya Chen');
  await bubbles.nth(49).waitFor();
  await box.fill('On my way');
  await box.press('Enter');
  await left('On my way').waitFor();
  await assert.rejects(command('messages.send', { chat: 'room-1', text: 'refused', key: 'refused' }));
  await click('Activity');
  await lines.nth(3).waitFor();
  const refused =
    'AI · Did not send a message · Alex Kim · studio · This person does not accept messages · command';
  const mine = ['Sent a message', 'Read a conversation'].map(
    (did) => `Person · ${did} · Maya Chen · studio · page`,
  );
  const series = 'AI · Read 4 conversations · Maya Chen, Sam Rivera, Alex Kim and 1 more · studio · command';
  assert.deepEqual(await said(), [refused, ...mine, series]);

  // Another choice moves nothing but the lines.
  const places = () =>
    page.locator('dialog, dialog h2, dialog select, .log, .log h3, .log .use >> nth=0').evaluateAll((all) =>
      all.map((node) => {
        const { x, y, width, height } = node.getBoundingClientRect();
        return [x, y, width, height];
      }),
    );
  const before = await places();
  await who.selectOption('person');
  await lines.nth(2).waitFor({ state: 'hidden' });
  assert.deepEqual(await said(), mine);
  assert.deepEqual(await places(), before);
  await what.selectOption('actions');
  await lines.nth(1).waitFor({ state: 'hidden' });
  assert.deepEqual(await said(), mine.slice(0, 1));
  // An answer that is lost changes neither the lines nor what is chosen.
  await lose(page, 'activity.list');
  await who.selectOption('ai');
  await dialog.getByText('No answer from ChatMirror').waitFor();
  assert.equal(await who.inputValue(), 'person');
  assert.deepEqual(await said(), mine.slice(0, 1));
  // A slow one does not take the place of what was chosen after it.
  const release = await hold(page, 'activity.list');
  await who.selectOption('ai');
  await who.selectOption('');
  await lines.nth(1).waitFor();
  await release();
  assert.deepEqual(await said(), [refused, mine[0]]);

  // The keyboard opens a series and one of its conversations.
  await what.selectOption('');
  await lines.nth(3).focus();
  await page.keyboard.press('Enter');
  const inside = dialog.locator('details > .use:not(summary)');
  await inside.nth(3).waitFor();
  await inside.filter({ hasText: 'Sam Rivera' }).focus();
  await page.keyboard.press('Enter');
  await dialog.waitFor({ state: 'hidden' });
  await head.getByText('Sam Rivera').waitFor();
  assert.ok(await page.evaluate(() => document.activeElement !== document.body));
  await click('Accounts');
  await card('work').waitFor();
  await click('Activity');
  await lines.filter({ hasText: 'Did not send' }).click();
  await head.getByText('Alex Kim').waitFor();
  await page.goBack();
  await card('work').waitFor();

  // The lines go on to the first one, each of them once. What is gone opens nothing.
  const now = Date.now();
  const add = (minutes: number, span: number, times: number, op: string, more: string[]) =>
    store.run(
      `INSERT INTO activity(since,at,times,op,account,chat,via,profile,client,request,outcome,detail)
 VALUES(?,?,?,?,?,?,'command','owner','','','done',?)`,
      ...[now - (minutes + span) * 60000, now - minutes * 60000, times, op, ...more],
    );
  for (let n = 1; n <= 70; n++) add(n, 0, 1, 'messages.send', ['studio', 'room-1', '']);
  for (let n = 100; n < 500; n++) add(n, 0, 1, 'messages.list', ['studio', 'room-' + (n % 4), '']);
  add(3 * 1440, 47, 1200, 'messages.list', ['former', 'nobody', '']);
  await click('Activity');
  await who.selectOption('ai');
  await dialog.getByText('Person', { exact: true }).first().waitFor({ state: 'hidden' });
  const more = dialog.getByRole('button', { name: 'Show more' });
  while (await more.isVisible()) {
    const seen = await lines.count();
    await more.click();
    await lines.nth(seen).waitFor();
  }
  const last = lines.last();
  assert.match(
    await last.innerText(),
    /\nRead a conversation · 1,200 times since [\d:]+( [AP]M)?\nNot in the archive · former · command$/,
  );
  assert.equal(await last.evaluate((node) => node.tagName), 'DIV');
  const sent = (await said()).filter((line) => line === 'AI · Sent a message · Alex Kim · studio · command');
  assert.equal(sent.length, 70);
  const all = await dialog
    .locator('.log .use:not(summary)')
    .filter({ hasText: 'Read a conversation' })
    .count();
  assert.equal(all, 4 + 400 + 1);
  assert.deepEqual(errors, []);
});
test('the activity log fits on a phone, and an open page does nothing by itself', async (t) => {
  const { page, chats, click, bubbles, contact, dialog, hooks, store, api, errors } = await open(t, phone);
  const name = 'שיחה עם שם ארוך מאוד ' + 'longword'.repeat(9);
  hooks.studio!.contacts([{ id: 'long', name }]);
  await hooks.studio!.receive(incoming('first', 'Hello', { chat: { id: 'long', name, kind: 'direct' } }));
  const door = { via: 'mcp', client: 'an assistant with a long name to fit' } as const;
  for (const chat of ['long', 'room-0', 'room-1', 'room-2'])
    await api.call('owner', 'messages.list', { account: 'studio', chat }, door);
  await chats('studio', 'Maya Chen');
  await bubbles.nth(49).waitFor();
  const lines = dialog.locator('.log > .use, .log summary');
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 700 });
    await click('Activity');
    await lines.nth(1).click();
    await dialog.locator('details > button').nth(3).waitFor();
    const wide = await page
      .locator('#topbar, .bar, dialog, .log, .log *')
      .evaluateAll((all) =>
        all
          .filter((n) => n.scrollWidth > n.clientWidth && getComputedStyle(n).display !== 'inline')
          .map((n) => n.outerHTML.slice(0, 200)),
      );
    assert.deepEqual(wide, []);
    const small = await page
      .locator('#topbar button, dialog button, dialog select, summary')
      .evaluateAll((all) =>
        all
          .filter((b) => b.checkVisibility() && b.getBoundingClientRect().height < 44)
          .map((b) => b.outerHTML.slice(0, 200)),
      );
    assert.deepEqual(small, []);
    await click('Close');
  }
  await click('Activity');
  await lines.nth(1).click();
  await dialog.locator('details > button').filter({ hasText: 'Alex Kim' }).click();
  await page.locator('.thread-head').getByText('Alex Kim').waitFor();
  await page.goBack();
  await contact('Maya Chen').click();
  await bubbles.nth(49).waitFor();

  // What an AI reads is no news for a page that is open, which asks for nothing else and leaves no line.
  await round(page);
  const asked: string[] = [];
  page.on('request', (r) => asked.push(r.postDataJSON()?.op));
  const count = () => store.one<{ n: number }>('SELECT count(*) AS n FROM activity')!.n;
  const before = count();
  for (const chat of ['room-0', 'room-1', 'room-2', 'room-3'])
    await api.call('owner', 'messages.list', { account: 'weekend', chat });
  await round(page);
  await round(page);
  assert.deepEqual([...new Set(asked)], ['overview']);
  assert.equal(count(), before + 4);
  // A message that arrives in the open conversation was not asked for either.
  await hooks.studio!.receive(incoming('new', 'Are you there?'));
  await bubbles.getByText('Are you there?').waitFor();
  assert.equal(count(), before + 4);
  // Nor after a person looked at the older ones, which is a part of the same reading.
  const log = () => store.all('SELECT * FROM activity');
  await page.getByRole('button', { name: 'Load older messages' }).click();
  await bubbles.getByText('Archive needle').waitFor();
  await round(page);
  const read = log();
  assert.equal(read.length, before + 4);
  await hooks.studio!.receive(incoming('newer', 'Still there?'));
  await bubbles.getByText('Still there?').waitFor();
  assert.deepEqual(log(), read);
  assert.deepEqual(errors, []);
});
