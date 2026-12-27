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

test('Telegram code-only and two-step flows leave no credential in prompts or logs', async () => {
  const { telegramPrompts } = await import('../src/providers/telegram.ts');
  for (const two of [false, true]) {
    const output: string[] = [];
    const auth = telegramPrompts({
      async ask(text, hidden) {
        assert.equal(hidden, true);
        output.push(text);
        return 'hidden-input';
      },
      show(text) {
        output.push(text);
      },
    });
    await auth.code();
    if (two) await auth.password();
    assert.match(output[0], /One-time login code sent by Telegram/);
    if (two) assert.match(output[1], /password set in Telegram.*no authenticator/);
    assert.equal(output.length, two ? 2 : 1);
    assert.ok(!output.join(' ').includes('hidden-input'));
  }
});

test('WhatsApp menus, polls, places and contacts keep what a person reads', () => {
  const read = (message: proto.IMessage) =>
    whatsappMessage({
      key: { id: 'x', remoteJid: '12025550123@s.whatsapp.net' },
      messageTimestamp: 1,
      message,
    });
  const text = (value: string) => ({ extendedTextMessage: { text: value } });
  const reply = (displayText: string) => ({ quickReplyButton: { displayText } });
  const file = { mimetype: 'image/jpeg', mediaKey: Buffer.alloc(32) };
  const card = 'BEGIN:VCARD\nFN:Dr. Example\nitem1.TEL;waid=1:+1 202-555-0123\nEND:VCARD';
  const options = [{ optionName: 'Saturday' }, { optionName: 'Sunday' }];
  const cases: [proto.IMessage, string][] = [
    [
      {
        templateMessage: {
          hydratedTemplate: {
            hydratedContentText: 'See you on Friday.',
            hydratedButtons: [reply('Confirm')],
          },
        },
      },
      'See you on Friday.\n- Confirm',
    ],
    [
      {
        buttonsMessage: {
          contentText: 'Was it you?',
          footerText: 'Example Bank',
          buttons: [{ buttonText: { displayText: 'Yes' } }],
        },
      },
      'Was it you?\nExample Bank\n- Yes',
    ],
    [
      {
        listMessage: {
          title: 'Support',
          description: 'Choose a subject',
          sections: [{ rows: [{ title: 'Bills', description: 'Second copy' }] }],
        },
      },
      'Support\nChoose a subject\n- Bills: Second copy',
    ],
    [
      {
        viewOnceMessage: {
          message: {
            interactiveMessage: {
              body: { text: 'How can we help?' },
              nativeFlowMessage: { buttons: [{ buttonParamsJson: '{"display_text":"Talk to us"}' }] },
            },
          },
        },
      },
      'How can we help?\n- Talk to us',
    ],
    [{ buttonsResponseMessage: { selectedDisplayText: 'Yes' } }, 'Yes'],
    [{ listResponseMessage: { title: 'Bills' } }, 'Bills'],
    [{ pollCreationMessageV3: { name: 'Which day?', options } }, 'Poll: Which day?\n- Saturday\n- Sunday'],
    [
      { locationMessage: { degreesLatitude: 1.5, degreesLongitude: -2, name: 'Station' } },
      'Location: Station\n1.5, -2',
    ],
    [
      { contactMessage: { displayName: 'Dr. Example', vcard: card } },
      'Contact: Dr. Example, +1 202-555-0123',
    ],
    // Whoever has the code can enter the group.
    [
      { groupInviteMessage: { groupName: 'Neighbors', inviteCode: 'SECRET', caption: 'Join us' } },
      'Group invitation: Neighbors\nJoin us',
    ],
    [{ callLogMesssage: { callOutcome: 1 } }, 'Missed voice call'],
    [{ callLogMesssage: { isVideo: true, callOutcome: 0, durationSecs: 90 } }, 'Video call, 2 min'],
    [{ botInvokeMessage: { message: text('What is the capital?') } }, 'What is the capital?'],
    [{ placeholderMessage: { type: 0 } }, '[This message only opens on the phone]'],
  ];
  for (const [message, expected] of cases) assert.equal(read(message)?.text, expected);
  const banner = read({ templateMessage: { hydratedTemplate: { imageMessage: file } } });
  assert.equal(banner?.media?.mime, 'image/jpeg');
  // Votes and pins change another message, and temporary content never reaches the disk.
  for (const message of [
    { pollUpdateMessage: {} },
    { pinInChatMessage: {} },
    { ephemeralMessage: { message: text('Gone soon') } },
    { viewOnceMessageV2: { message: { imageMessage: file } } },
    { imageMessage: { ...file, viewOnce: true } },
  ])
    assert.equal(read(message), undefined);
});
