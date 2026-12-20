import { test } from 'node:test';
import assert from 'node:assert/strict';
import { telegramMessage } from '../src/providers/telegram.ts';
import { whatsappMessage, whatsappBrowser, pairingFailure } from '../src/providers/whatsapp.ts';
import { proto, useSqliteAuthState } from '@whiskeysockets/baileys';
import { TelegramClient, type Message } from '@mtcute/node';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('real provider SQLite drivers initialize offline', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-providers-'));
  t.after(() => fs.rmSync(root, { recursive: true }));
  const wa = await useSqliteAuthState({ driver: 'node:sqlite', dbPath: path.join(root, 'auth.sqlite') });
  await wa.saveCreds();
  wa.close();
  const tg = new TelegramClient({
    apiId: 12345,
    apiHash: 'a'.repeat(32),
    storage: path.join(root, 'session'),
    logLevel: 0,
  });
  await tg.destroy();
});
test('WhatsApp private caption and original keys stay out of public media', () => {
  const key = { id: 'example', remoteJid: '123@g.us', participant: 'test' };
  const m = {
    key,
    messageTimestamp: 123456,
    message: {
      documentMessage: {
        caption: 'secret',
        fileName: 'doc.pdf',
        mimetype: 'application/pdf',
        mediaKey: Buffer.from('private'),
      },
    },
  };
  const decoded = whatsappMessage(m)!;
  assert.equal(decoded.text, 'secret');
  assert.equal(decoded.media?.name, 'doc.pdf');
  assert.equal(
    proto.WebMessageInfo.decode(Buffer.from(decoded.pointer!, 'base64')).message?.documentMessage?.caption,
    null,
  );
  assert.equal(whatsappMessage({ ...m, message: { ephemeralMessage: { message: m.message } } }), undefined);
  assert.equal(whatsappMessage({ ...m, message: { viewOnceMessage: { message: m.message } } }), undefined);
  assert.equal(
    whatsappMessage({
      ...m,
      message: { extendedTextMessage: { text: 'a', contextInfo: { expiration: 1 } } },
    }),
    undefined,
  );
});
test('Telegram ignores protected and temporary content', () => {
  const normal = {
    text: 'Hi',
    date: new Date(),
    chat: { id: 1, displayName: 'C' },
    sender: { id: 1, displayName: 'C' },
    isOutgoing: false,
    id: 1,
    raw: {},
  };
  assert.equal(telegramMessage(normal as unknown as Message)?.text, 'Hi');
  for (const property of [
    { isContentProtected: true },
    { ttlPeriod: 10 },
    { raw: { media: { ttlSeconds: 1 } } },
  ]) {
    assert.equal(telegramMessage({ ...normal, ...property } as unknown as Message), undefined);
  }
});

test('normal document wrappers preserve captions and never reveal nested view-once media', () => {
  const outer = { key: { id: 'doc', remoteJid: 'chat@g.us' }, messageTimestamp: 123456 };
  const content = { documentMessage: { caption: 'Report', fileName: 'a.pdf' } };
  assert.equal(
    whatsappMessage({ ...outer, message: { documentWithCaptionMessage: { message: content } } })?.text,
    'Report',
  );
  assert.equal(
    whatsappMessage({
      ...outer,
      message: { documentWithCaptionMessage: { message: { viewOnceMessage: { message: content } } } },
    }),
    undefined,
  );
});

test('phone pairing uses a web client and failures never print provider input', () => {
  assert.deepEqual(whatsappBrowser(true, true).slice(0, 2), ['Ubuntu', 'Chrome']);
  assert.deepEqual(whatsappBrowser(false, true).slice(0, 2), ['Ubuntu', 'Chrome']);
  assert.deepEqual(whatsappBrowser(true, false).slice(0, 2), ['Mac OS', 'Desktop']);
  assert.match(pairingFailure({ message: 'rate-overlimit' }), /rate limit/);
  assert.match(pairingFailure({ output: { statusCode: 400 } }), /declined/);
  assert.doesNotMatch(pairingFailure({ message: 'private details', data: 'secret' }), /private|secret/);
});
