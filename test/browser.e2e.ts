import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { ImapServer } from './imap-fixture.ts';
import { fixture } from './web-fixture.ts';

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
  await page.getByText(/Accepted by provider/).waitFor();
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
  await click('Send');
  await page.getByText(/Accepted by provider/).waitFor();
  assert.equal(sent[1]?.attachment?.name, 'notes.txt');
  assert.equal(sent[1]?.account, 'personal');
  await click('New message');
  await page.getByLabel('Recipient').fill('@example');
  await click('Continue');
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
  await page.getByText(/Accepted by provider/).waitFor();
  await page.unrouteAll({ behavior: 'wait' });
  assert.equal(sent.length, 3);
  assert.equal(sent[2]?.chat.id, '@example');
  await box.fill('uncertain');
  await box.press('Enter');
  await page.getByText(/Send uncertain/).waitFor();
  await click('Check status');
  assert.equal(sent.length, 4);
  await page.reload();
  await page.locator('.account').filter({ hasText: 'personal' }).getByText('Open chats').click();
  await maya.click();
  await page.getByText(/unconfirmed send/).waitFor();
  assert.equal(await box.isDisabled(), true);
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

test('account changes and local cleanup require a reviewed preview', async (t) => {
  const { start, store } = await fixture(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  const dialog = page.locator('dialog');
  const click = (name: string) => page.getByRole('button', { name, exact: true }).first().click();
  const manage = (id: string) => page.locator('.account').filter({ hasText: id }).getByText('Manage').click();
  await page.goto(await start());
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
