import type { proto } from '@whiskeysockets/baileys';

type Body = proto.IMessage;
type Line = string | null | undefined | false;
const lines = (...all: Line[]) => all.filter(Boolean).join('\n');
const option = (text: Line) => text && '- ' + text;
const quantity = (value: unknown, unit: number) => {
  const number = Number(value) / unit;
  return Number.isFinite(number) && number > 0 ? number.toFixed(2) : '';
};
const time = (value: unknown) => {
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0 && seconds < 8.64e12
    ? new Date(seconds * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' UTC'
    : '';
};
const spot = (m: { degreesLatitude?: number | null; degreesLongitude?: number | null }) =>
  m.degreesLatitude != null && m.degreesLongitude != null && m.degreesLatitude + ', ' + m.degreesLongitude;

function card(m: proto.Message.IContactMessage) {
  const phones = [...(m.vcard ?? '').matchAll(/^(?:\w+\.)?TEL[^:\r\n]*:(.+)$/gim)].map((r) => r[1].trim());
  return [m.displayName, ...phones].filter(Boolean).join(', ');
}
function interactive(m: proto.Message.IInteractiveMessage): Line[] {
  const label = (json?: string | null) => {
    try {
      const { display_text, title } = JSON.parse(json || '{}');
      return [display_text, title].find((v) => typeof v === 'string');
    } catch {
      return;
    }
  };
  return [
    m.header?.title,
    m.header?.subtitle,
    m.body?.text,
    m.footer?.text,
    ...(m.nativeFlowMessage?.buttons ?? []).map((b) => option(label(b.buttonParamsJson))),
    ...(m.carouselMessage?.cards ?? []).flatMap(interactive),
  ];
}
function call(m: proto.Message.ICallLogMessage) {
  const kind = (m.isVideo ? 'video' : 'voice') + ' call';
  const length = Number(m.durationSecs);
  // Missed, silenced or refused.
  if ([1, 3, 6, 7].includes(m.callOutcome ?? 0)) return 'Missed ' + kind;
  return kind[0].toUpperCase() + kind.slice(1) + (length > 0 ? ', ' + Math.ceil(length / 60) + ' min' : '');
}

// What a person reads in each kind of message. Undefined for the kinds that are not listed here.
export function messageText(b: Body): string | undefined {
  const plain =
    b.conversation ??
    b.extendedTextMessage?.text ??
    b.imageMessage?.caption ??
    b.videoMessage?.caption ??
    b.ptvMessage?.caption ??
    b.documentMessage?.caption;
  if (plain) return plain;
  if (b.templateMessage) {
    const t = b.templateMessage;
    const v = t.hydratedTemplate ?? t.hydratedFourRowTemplate;
    if (!v) return lines(...interactive(t.interactiveMessageTemplate ?? {}));
    return lines(
      v.hydratedTitleText,
      v.hydratedContentText,
      v.hydratedFooterText,
      ...(v.hydratedButtons ?? []).map((o) =>
        option((o.quickReplyButton ?? o.urlButton ?? o.callButton)?.displayText),
      ),
    );
  }
  if (b.buttonsMessage) {
    const v = b.buttonsMessage;
    return lines(
      v.text,
      v.contentText,
      v.footerText,
      ...(v.buttons ?? []).map((o) => option(o.buttonText?.displayText)),
    );
  }
  if (b.listMessage) {
    const v = b.listMessage;
    return lines(
      v.title,
      v.description,
      v.footerText,
      ...(v.sections ?? []).flatMap((s) =>
        (s.rows ?? []).map((o) => option([o.title, o.description].filter(Boolean).join(': '))),
      ),
    );
  }
  if (b.interactiveMessage) return lines(...interactive(b.interactiveMessage));
  if (b.productMessage) {
    const { product: v, body, footer } = b.productMessage;
    const price = quantity(v?.priceAmount1000, 1000);
    return lines(v?.title, v?.description, price && price + ' ' + (v?.currencyCode ?? ''), body, footer);
  }
  if (b.orderMessage) {
    const v = b.orderMessage;
    return lines('Order: ' + (v.orderTitle || ''), v.itemCount ? 'Items: ' + v.itemCount : '', v.message);
  }
  const answer =
    b.buttonsResponseMessage?.selectedDisplayText ??
    b.templateButtonReplyMessage?.selectedDisplayText ??
    b.interactiveResponseMessage?.body?.text ??
    b.listResponseMessage?.title;
  if (answer) return answer;
  const poll =
    b.pollCreationMessage ??
    b.pollCreationMessageV2 ??
    b.pollCreationMessageV3 ??
    b.pollCreationMessageV5 ??
    b.pollCreationMessageV6;
  if (poll)
    return lines('Poll: ' + (poll.name || ''), ...(poll.options ?? []).map((o) => option(o.optionName)));
  const result = b.pollResultSnapshotMessage ?? b.pollResultSnapshotMessageV3;
  if (result)
    return lines(
      'Poll results: ' + (result.name || ''),
      ...(result.pollVotes ?? []).map((o) => option(o.optionName + ': ' + Number(o.optionVoteCount ?? 0))),
    );
  if (b.locationMessage) {
    const v = b.locationMessage;
    return lines('Location: ' + [v.name, v.address].filter(Boolean).join(', '), spot(v), v.comment);
  }
  if (b.liveLocationMessage)
    return lines('Live location: ' + (b.liveLocationMessage.caption || ''), spot(b.liveLocationMessage));
  if (b.contactMessage) return 'Contact: ' + card(b.contactMessage);
  if (b.contactsArrayMessage)
    return lines('Contacts:', ...(b.contactsArrayMessage.contacts ?? []).map((c) => option(card(c))));
  // Without the code or the link, which let anyone in.
  if (b.groupInviteMessage)
    return lines('Group invitation: ' + (b.groupInviteMessage.groupName || ''), b.groupInviteMessage.caption);
  const channel = b.newsletterFollowerInviteMessageV2 ?? b.newsletterAdminInviteMessage;
  if (channel) return lines('Channel invitation: ' + (channel.newsletterName || ''), channel.caption);
  if (b.eventMessage) {
    const v = b.eventMessage;
    return lines(
      (v.isCanceled ? 'Canceled event: ' : 'Event: ') + (v.name || ''),
      time(v.startTime),
      v.location?.name,
      v.description,
    );
  }
  if (b.eventInviteMessage) {
    const v = b.eventInviteMessage;
    return lines('Event invitation: ' + (v.eventTitle || ''), time(v.startTime), v.locationName, v.caption);
  }
  if (b.callLogMesssage) return call(b.callLogMesssage);
  if (b.scheduledCallCreationMessage) {
    const v = b.scheduledCallCreationMessage;
    return lines('Scheduled call: ' + (v.title || ''), time(Number(v.scheduledTimestampMs) / 1000));
  }
  if (b.requestPaymentMessage) {
    const v = b.requestPaymentMessage;
    const amount = quantity(v.amount1000, 1000);
    return lines(
      'Payment request' + (amount && ': ' + amount + ' ' + (v.currencyCodeIso4217 ?? '')),
      v.noteMessage && messageText(v.noteMessage),
    );
  }
  if (b.sendPaymentMessage)
    return lines(
      'Payment',
      b.sendPaymentMessage.noteMessage && messageText(b.sendPaymentMessage.noteMessage),
    );
  if (b.stickerPackMessage)
    return lines('Sticker pack: ' + (b.stickerPackMessage.name || ''), b.stickerPackMessage.caption);
  if (b.richResponseMessage)
    return lines(...(b.richResponseMessage.submessages ?? []).map((s) => s.messageText));
  if (b.placeholderMessage) return '[This message only opens on the phone]';
  if (b.conditionalRevealMessage) return '[Scheduled message]';
}

const files = [
  'imageMessage',
  'videoMessage',
  'ptvMessage',
  'audioMessage',
  'documentMessage',
  'stickerMessage',
] as const;
// The file of a message, which companies often put inside a template, a menu or a product.
export function messageFile(b: Body) {
  const t = b.templateMessage;
  const holders: (Body | null | undefined)[] = [
    b,
    t?.hydratedTemplate ?? t?.hydratedFourRowTemplate ?? t?.interactiveMessageTemplate?.header,
    b.buttonsMessage,
    b.interactiveMessage?.header,
    { imageMessage: b.productMessage?.product?.productImage },
  ];
  for (const holder of holders)
    for (const type of files) {
      const file = holder?.[type];
      // A round video differs from the others only on the screen.
      if (file) return { type: type === 'ptvMessage' ? ('videoMessage' as const) : type, file };
    }
}
export const messageContext = (b: Body) =>
  Object.values(b)
    .map((v) => (v as { contextInfo?: proto.IContextInfo } | null)?.contextInfo)
    .find(Boolean);

// Containers around ordinary content.
const wrappers = [
  'documentWithCaptionMessage',
  'associatedChildMessage',
  'audioStickerMessage',
  'lottieStickerMessage',
  'pollCreationOptionImageMessage',
  'pollCreationMessageV4',
  'groupMentionedMessage',
  'botInvokeMessage',
  'botForwardedMessage',
  'questionMessage',
  'questionReplyMessage',
  'spoilerMessage',
] as const;
// Companies wrap their menus as if to be seen once, but every device keeps them.
const menus = ['interactiveMessage', 'buttonsMessage', 'listMessage', 'templateMessage'] as const;
// Temporary content, service notices and other people's status updates stay out.
export function messageBody(message: Body | null | undefined): Body | undefined {
  let b = message;
  for (let i = 0; b && i < 5; i++) {
    const once = (b.viewOnceMessage ?? b.viewOnceMessageV2 ?? b.viewOnceMessageV2Extension)?.message;
    if (once && menus.some((type) => once[type])) {
      b = once;
      continue;
    }
    if (
      once ||
      b.ephemeralMessage ||
      b.viewOnceMessage ||
      b.viewOnceMessageV2 ||
      b.viewOnceMessageV2Extension ||
      b.protocolMessage ||
      b.editedMessage ||
      b.groupStatusMessage ||
      b.groupStatusMessageV2
    )
      return;
    const wrapper = wrappers.find((type) => b![type]);
    if (!wrapper) return b;
    b = b[wrapper]!.message;
  }
}
// Votes, pins and other changes to a message that is already there.
export const silent = [
  'reactionMessage',
  'encReactionMessage',
  'pollUpdateMessage',
  'pollAddOptionMessage',
  'pinInChatMessage',
  'keepInChatMessage',
  'encEventResponseMessage',
  'secretEncryptedMessage',
  'albumMessage',
  'messageHistoryBundle',
  'messageHistoryNotice',
] as const;
