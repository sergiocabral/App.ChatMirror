import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { chromium, type BrowserContextOptions, type Page, type Route } from 'playwright';
import { access } from '../src/core/access.ts';
import { observe } from '../src/modules/addresses.ts';
import { ImapServer } from './imap-fixture.ts';
import { fixture } from './web-fixture.ts';

async function open(t: TestContext, options: BrowserContextOptions = {}) {
  const service = await fixture(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1180, height: 760 }, ...options });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  const url = await service.start();
  await page.goto(url);
  const card = (id: string) =>
    page.locator('.account').filter({ has: page.locator('.alias').getByText(id, { exact: true }) });
  await card('studio').waitFor();
  const contact = (name: string) => page.locator('.contact').filter({ hasText: name }).first();
  return {
    ...service,
    page,
    url,
    errors,
    card,
    contact,
    click: (name: string) => page.getByRole('button', { name, exact: true }).first().click(),
    box: page.getByLabel('Message', { exact: true }),
    dialog: page.locator('dialog'),
    toast: page.locator('#toast'),
    chats: async (id: string, name?: string) => {
      await card(id).getByText('Open chats').click();
      if (name) await contact(name).click();
    },
    left: (text: string) => page.locator('.bubble.mine:not(.leaving, .stuck)').filter({ hasText: text }),
    attach: (name: string, buffer = Buffer.from('Notes')) =>
      page.locator('input[type=file]').setInputFiles({ name, mimeType: 'text/plain', buffer }),
  };
}
// What the page asks from the service passes through here, one operation at a time.
const intercept = (page: Page, op: string, act: (route: Route) => Promise<void>) =>
  page.route('**/api', (route) => (route.request().postDataJSON().op === op ? act(route) : route.fallback()));

test('local owner can browse, manage and send from the selected account, including on mobile', async (t) => {
  const { start, store, sent, hooks } = await fixture(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1180, height: 760 }, colorScheme: 'light' });
  page.setDefaultTimeout(10000);
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error' && !msg.text().includes('Failed to load resource')) errors.push(msg.text());
  });
  const click = (name: string) => page.getByRole('button', { name, exact: true }).first().click();
  const box = page.getByLabel('Message', { exact: true });
  const dialog = page.locator('dialog');
  const maya = page.locator('.contact').filter({ hasText: 'Maya Chen' }).first();
  const archived = (text: string) =>
    page.locator('.bubble.mine:not(.leaving, .stuck)').filter({ hasText: text });
  const fits = async () =>
    assert.ok(
      await page.evaluate(
        () =>
          document.documentElement.scrollWidth <= innerWidth && document.body.scrollHeight <= innerHeight + 1,
      ),
    );
  await page.goto(await start());
  await page.locator('.account').nth(3).waitFor();
  await page.locator('.account').filter({ hasText: 'studio' }).getByText('Open chats').click();
  await maya.click();
  await page.locator('.bubble').nth(49).waitFor();
  await fits();
  assert.equal(await page.locator('.bubble').count(), 50);
  assert.equal(await page.locator('.bubble img').count(), 0);
  await click('View');
  await page.waitForFunction(() => document.querySelector<HTMLImageElement>('.preview')?.naturalWidth === 1);
  const download = page.waitForEvent('download');
  await click('Download preview.png');
  assert.equal((await download).suggestedFilename(), 'preview.png');
  await click('Message details');
  await dialog.getByText('Reaction history').waitFor();
  await click('Close');
  await click('Load older messages');
  await page.locator('.bubble').nth(54).waitFor();
  await click('Messages');
  await page.getByLabel('Search', { exact: true }).fill('Archive needle');
  await maya.click();
  await page.locator('.match').getByText('Archive needle').waitFor();
  await click('Recent');
  await maya.click();
  await page.locator('.bubble').last().getByText('See you at 10 tomorrow!').waitFor();
  await page.locator('.bubble').last().getByRole('button', { name: 'Reply' }).click();
  await box.fill('line one');
  await box.press('Shift+Enter');
  await box.pressSequentially('line two');
  await box.press('Enter');
  await archived('line two').waitFor();
  assert.equal(sent[0]?.text, 'line one\nline two');
  assert.equal(sent[0]?.reply?.id, 'm54');
  assert.equal(sent[0]?.account, 'studio');
  await page.getByLabel('Account', { exact: true }).selectOption('personal');
  await maya.click();
  await page
    .locator('.thread-head')
    .getByText(/personal/)
    .waitFor();
  await page.locator('.bubble').nth(49).waitFor();
  await page
    .locator('input[type=file]')
    .setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.alloc(350000, 65) });
  await box.fill('The notes');
  await click('Send');
  await archived('The notes').waitFor();
  assert.equal(sent[1]?.attachment?.name, 'notes.txt');
  assert.equal(sent[1]?.account, 'personal');
  await click('New message');
  await page.getByLabel('Recipient').fill('@example');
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
  await archived('Test only').waitFor();
  await page.unrouteAll({ behavior: 'wait' });
  assert.equal(sent.length, 3);
  assert.equal(sent[2]?.chat.id, '@example');
  await box.fill('uncertain');
  await box.press('Enter');
  await page.getByText(/Not confirmed/).waitFor();
  assert.equal(sent.length, 4);
  await page.reload();
  await page.locator('.account').filter({ hasText: 'personal' }).getByText('Open chats').click();
  await page.locator('.contact').filter({ hasText: 'New contact' }).click();
  await page.getByText(/sent before this page was reloaded/).waitFor();
  assert.equal(await box.isDisabled(), false);
  await click('Dismiss');
  assert.equal(await page.locator('.stuck').count(), 0);
  await click('Back to accounts');
  await click('Toggle theme');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('.account').filter({ hasText: 'studio' }).getByText('Manage').click();
  await dialog.getByLabel(/Quota in MiB/).fill('4');
  await click('Save quota');
  await page.getByText('Quota updated.').waitFor();
  assert.equal(store.account('studio').quota, 4 * 1024 * 1024);
  await page.locator('.account').filter({ hasText: 'studio' }).getByText('Open chats').click();
  await fits();
  await maya.click();
  await page.locator('.bubble').nth(49).waitFor();
  await fits();
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
  await hooks.studio!.receive({
    chat: { id: 'room-3', name: 'Maya Chen' },
    id: 'fresh',
    at: Date.now(),
    text: 'New live message',
    from: 'Maya',
    mine: false,
  });
  await page.getByText('New live message').waitFor({ timeout: 9000 });
  await click('Back to chats');
  await click('Back to accounts');
  await click('Add account');
  await dialog.getByLabel('Account alias').fill('new-qr');
  await click('Continue to pairing');
  await click('Start pairing');
  await page.locator('canvas.qr').waitFor();
  await click('Cancel');
  await click('Settings');
  await click('Turn off web interface');
  await click('Turn off');
  await page.getByText('Web interface off').waitFor();
  assert.deepEqual(errors, []);
});

test('messages leave by themselves while the person moves on, and a refusal gives the text back', async (t) => {
  const { start, sent } = await fixture(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  const click = (name: string) => page.getByRole('button', { name, exact: true }).first().click();
  const chat = (name: string) => page.locator('.contact').filter({ hasText: name }).first().click();
  const box = page.getByLabel('Message', { exact: true });
  const dialog = page.locator('dialog');
  const toast = page.locator('#toast');
  await page.goto(await start());
  await page.locator('.account').filter({ hasText: 'studio' }).getByText('Open chats').click();
  await chat('Maya Chen');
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
  await chat('Sam Rivera');
  assert.equal(await box.inputValue(), '');
  await box.fill('To Sam');
  await box.press('Enter');
  await page.locator('.bubble.mine:not(.leaving)').filter({ hasText: 'To Sam' }).waitFor();
  release();
  await toast.getByText('Sent to Maya Chen.').waitFor();
  await chat('Maya Chen');
  await page.locator('.bubble.mine:not(.leaving)').filter({ hasText: 'Second' }).waitFor();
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
  await dialog.getByLabel('Recipient').fill('12025550100');
  await click('Continue');
  await dialog.getByText('Use an international phone number.').waitFor();
  await dialog.getByLabel('Recipient').fill('+1 (202) 555-0100');
  await click('Continue');
  await page.locator('.thread-head').getByText('Sam Rivera').waitFor();
  await page.locator('.bubble').filter({ hasText: 'To Sam' }).waitFor();
});

test('the first message to someone keeps everything written after it', async (t) => {
  const { page, click, chats, contact, box, dialog, toast, left, sent, sessions, store, hooks, errors } =
    await open(t);
  await chats('personal');
  const recipient = async (typed: string) => {
    await click('New message');
    await dialog.getByLabel('Recipient').fill(typed);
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
  assert.ok(await toast.isHidden());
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
  assert.match(await page.locator('.thread-head').innerText(), /room-nina/);
  assert.ok(await dialog.isHidden());

  // Someone writes from another address of the same person while their conversation is open.
  await click('Back to accounts');
  const phone = '12025550177@s.whatsapp.net',
    lid = '900000000177@lid';
  hooks.studio!.contacts([{ id: phone, name: 'Dora Lane', phone: '12025550177', kind: 'user' }]);
  await chats('studio');
  await click('Contacts');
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
  await click('Recent');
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
  await dialog.getByLabel('Recipient').fill('@example');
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
  await intercept(page, 'messages.list', async (route) => {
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
  await click('Rename alias');
  await dialog.getByPlaceholder('New alias').fill('office');
  await click('Preview rename');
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

test('a message that did not leave gives everything back', async (t) => {
  const { page, click, chats, box, toast, attach, sent, hooks, sessions, store, errors } = await open(t, {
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
  await click('Remove attachment');

  // The second click of a hurried person falls on Cancel. The message stays.
  const uploading = Promise.withResolvers<void>();
  await intercept(page, 'attachments.upload', async (route) => {
    await uploading.promise;
    await route.continue();
  });
  const { x, y, width, height } = (await stuck.getByText('Try again').boundingBox())!;
  await page.mouse.dblclick(x + width / 2, y + height / 2, { delay: 40 });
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
  const studio = store.account('studio');
  await sessions.m.fetchOne(studio, sessions.client(studio), () => true);
  await page.locator('.filename').getByText('invoicefdp.exe', { exact: true }).waitFor({ timeout: 9000 });
  assert.deepEqual(errors, []);
});

test('a slip or a lost answer does not close what is being typed', async (t) => {
  const { page, click, dialog, errors } = await open(t);
  await click('Settings');
  await click('Access profiles');
  await click('Add profile');
  const accounts = dialog.getByPlaceholder('account-a, account-b');
  await dialog.getByPlaceholder('Profile name').fill('editor');
  await dialog.getByLabel('Send').check();
  await accounts.fill('studoi');
  await click('Review access');
  await click('Save profile');
  await dialog.getByText('Review account aliases.').waitFor();
  await click('Cancel');
  assert.equal(await accounts.inputValue(), 'studoi');
  await accounts.fill('studio');
  await click('Review access');
  await click('Save profile');
  await page.getByText('Profile saved.').waitFor();
  assert.deepEqual(access('editor').permissions, ['read', 'send']);
  await click('Settings');
  await click('Access profiles');
  await click('editor · read, send');
  await accounts.fill('studio, weekend');
  await click('Revoke');
  await click('Cancel');
  assert.equal(await accounts.inputValue(), 'studio, weekend');
  await click('Close');

  // The code arrives, and its answer does not.
  let lost = 0;
  await intercept(page, 'pair.answer', async (route) => {
    if (lost++) return route.continue();
    await route.fetch();
    await route.abort();
  });
  await click('Add account');
  await dialog.getByLabel('Provider').selectOption('telegram');
  await dialog.getByLabel('Account alias').fill('travel');
  await click('Continue to pairing');
  await dialog.getByLabel('API ID').fill('123');
  await dialog.getByLabel('API hash').fill('a'.repeat(32));
  await dialog.getByLabel('Phone number').fill('+12025550100');
  await click('Start pairing');
  await dialog.getByLabel('Login code').fill('12345');
  await click('Continue');
  await dialog.getByText('Telegram did not accept this code. Try again.').waitFor();
  await dialog.getByLabel('Two-step verification').fill('secret');
  await click('Continue');
  await page.getByText('Connected. History will sync in the background.').waitFor();
  assert.deepEqual(errors, []);
});

test('account changes and local cleanup require a reviewed preview', async (t) => {
  const { start, store } = await fixture(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  const dialog = page.locator('dialog');
  const click = (name: string) => page.getByRole('button', { name, exact: true }).first().click();
  const manage = (id: string) => page.locator('.account').filter({ hasText: id }).getByText('Manage').click();
  const open = async (id: string) => {
    await page.locator('.account').filter({ hasText: id }).getByText('Open chats').click();
    await page.locator('.contact').filter({ hasText: 'Alex Kim' }).click();
  };
  const doubt = page.getByText(/Not confirmed. It may have been sent/);
  await page.goto(await start());
  await open('studio');
  await page.getByLabel('Message', { exact: true }).fill('uncertain');
  await page.getByLabel('Message', { exact: true }).press('Enter');
  await doubt.waitFor();
  await click('Back to accounts');
  await click('Settings');
  await click('Access profiles');
  await click('Add profile');
  await dialog.getByPlaceholder('Profile name').fill('editor');
  await dialog.getByPlaceholder('account-a, account-b').fill('studio');
  await click('Review access');
  await click('Save profile');
  await page.getByText('Profile saved.').waitFor();
  await manage('studio');
  await click('Rename alias');
  await dialog.getByPlaceholder('New alias').fill('studio-two');
  await click('Preview rename');
  await dialog.getByText('Rename account?').waitFor();
  assert.equal(store.account('studio').id, 'studio');
  await click('Rename');
  await page.locator('.alias').getByText('studio-two', { exact: true }).waitFor();
  // The doubt about a message goes along, and stays after the page is loaded again.
  await page.reload();
  await open('studio-two');
  await doubt.waitFor();
  await click('Back to accounts');
  await manage('studio-two');
  await click('Clean archive');
  await dialog.getByLabel('Older than (UTC)').fill('1d');
  await click('Preview cleanup');
  await dialog.getByText('Delete local content?').waitFor();
  await click('Cancel');
  assert.equal(store.usage('studio-two').messages, 58);
  await manage('studio-two');
  await click('Pause');
  await click('Continue');
  await page.locator('.account').filter({ hasText: 'studio-two' }).getByText('Paused').waitFor();
  await manage('studio-two');
  await click('Remove account');
  await dialog.getByLabel('Type the alias to confirm').fill('studio-two');
  await dialog.getByRole('button', { name: 'Remove account', exact: true }).click();
  await page
    .locator('.account')
    .filter({ hasText: 'studio-two' })
    .getByText('Offline', { exact: true })
    .waitFor();
  assert.equal(store.usage('studio-two').messages, 58);
});

test('an inbox is added, read and cleaned without any way to send', async (t) => {
  const { start } = await fixture(t);
  const mail = await new ImapServer().listen(t);
  const shop = { name: 'Example shop', from: 'shop@example.org' };
  mail.deliver({ ...shop, subject: 'Invoice for January', at: Date.now() - 60000 });
  mail.deliver({ ...shop, subject: 'Removed elsewhere' });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1180, height: 760 } });
  page.setDefaultTimeout(10000);
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  const dialog = page.locator('dialog');
  const click = (name: string) => page.getByRole('button', { name, exact: true }).first().click();
  await page.goto(await start());
  await click('Add account');
  await dialog.getByLabel('Provider').selectOption('email');
  assert.equal(await dialog.getByLabel('History in days').inputValue(), '0');
  await dialog.getByLabel('Account alias').fill('receipts');
  await click('Continue to pairing');
  await dialog.getByLabel('IMAP server').fill(mail.address);
  await dialog.getByLabel('User').fill(mail.user);
  await dialog.getByLabel('Password').fill(mail.password);
  await click('Connect');
  await page.locator('.account').filter({ hasText: 'receipts' }).getByText('Open chats').click();
  await page.locator('.contact').filter({ hasText: 'Example shop <shop@example.org>' }).click();
  await page.getByText('Invoice for January').waitFor();
  for (const name of ['New message', 'Send', 'Attach file', 'Reply'])
    assert.equal(await page.getByRole('button', { name, exact: true }).count(), 0);
  mail.expunge(2);
  await page.getByText('No longer in the inbox.').waitFor();
  assert.ok(await page.getByText('Removed elsewhere').isVisible());
  await page.locator('.bubble').first().getByRole('button', { name: 'Delete email' }).click();
  await dialog.getByText('Subject: Invoice for January').waitFor();
  assert.equal(mail.trash.length, 0);
  await dialog.getByRole('button', { name: 'Delete email', exact: true }).click();
  await page.getByText('Email deleted.').waitFor();
  assert.equal(await page.getByText('Invoice for January').count(), 0);
  assert.equal(mail.trash.length, 1);
  assert.deepEqual(errors, []);
});
