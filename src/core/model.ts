import { z } from 'zod';
import type { Readable } from 'node:stream';
import type { Arrival } from '../modules/arrivals.ts';
export const providers = ['whatsapp', 'telegram', 'email'] as const;
export type Provider = (typeof providers)[number];
export const providerNames: Record<Provider, string> = {
  whatsapp: 'WhatsApp',
  telegram: 'Telegram',
  email: 'Email',
};
// An inbox is expected whole. Chats start with a month.
export const initialDays: Record<Provider, number> = { whatsapp: 30, telegram: 30, email: 0 };
export type Account = {
  id: string;
  provider: Provider;
  identity: string;
  root: string;
  active: number;
  days: number;
  since: number;
  quota: number;
  paused: number;
  last: number;
  gap: string;
};
export type Chat = { id: string; name: string; phone?: string; kind?: string };
export type Attachment = {
  name: string;
  mime: string;
  size?: number;
  file?: string;
  error?: string;
  removed?: boolean;
};
export type Message = {
  chat: Chat;
  id: string;
  at: number;
  from: string;
  mine: boolean;
  senderId?: string;
  text: string;
  replyTo?: string;
  media?: Attachment;
  edited?: number;
  // When the content changed, also if the provider shows no mark for it.
  changed?: number;
  deleted?: number;
  pointer?: string;
};

// What people type to find something, without case, accents or typographic variants.
export const fold = (s: string) =>
  /^[\x20-\x7e]*$/.test(s) ? s.toLowerCase() : s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();

// Reject damaged metadata during reindex, before a later render tries to format it.
const date = z.number().int().min(0).max(8.64e15);
const actor = z.object({ id: z.string().min(1), name: z.string().optional(), at: date.optional() });
const emoji = z.string().min(1).max(128);
const groups = z.array(z.object({ emoji, count: z.number().int().positive(), actors: z.array(actor) }));
export const reactionData = z.object({
  reactions: groups,
  reactionHistory: z
    .array(
      z.discriminatedUnion('type', [
        z.object({
          type: z.literal('actor'),
          actor,
          emoji: emoji.nullable(),
          eventId: z.string().optional(),
          observedAt: date,
        }),
        z.object({
          type: z.literal('snapshot'),
          reactions: groups,
          partial: z.boolean().optional(),
          observedAt: date,
        }),
      ]),
    )
    .min(1),
});
export type Reactor = z.infer<typeof actor>;
export type Reaction = z.infer<typeof groups>[number];
export type ReactionChange = z.infer<typeof reactionData>['reactionHistory'][number];

export type RecordData = Omit<Message, 'pointer'> & {
  versions: { at: number; text: string }[];
  trimmed?: boolean;
  reactions?: Reaction[];
  reactionHistory?: ReactionChange[];
};
export type Pair = {
  phone?: string;
  apiId?: number;
  apiHash?: string;
  server?: string;
  user?: string;
  password?: string;
  ask: (prompt: string, secret?: boolean) => Promise<string>;
  show: (text: string) => void;
  qr?: (challenge: string) => void;
  // Set when the person gives up.
  signal?: AbortSignal;
};
export type FileInput = { path: string; name: string; mime: string };
export type Outgoing = { chat: Chat; text: string; attachment?: FileInput; reply?: Message };
export type Hooks = {
  ready: (identity: string) => void;
  // Where to go on in every chat whose past was not read back to this date yet.
  anchors: (since: number) => Message[];
  // A recent message that is not the first of its chat, so the phone must have something before it.
  recent: () => Message | undefined;
  // What the archive already has from the past of a chat. The end is now unless the provider says otherwise.
  past: (chat: string) => { since: number; until: number } | undefined;
  covered: (chat: string, since: number, until?: number) => void;
  // False for a chat of which the person keeps nothing, so there is no need to read it.
  wanted: (chat: string) => boolean;
  get: (chat: string, id: string) => RecordData | undefined;
  // Email only. Compare the archive with every ID in the inbox and return the complete ones.
  inbox: (ids: Set<string>) => Set<string>;
  // Email only. Whether a local cleanup covers everything in an email, so there is no need to read it.
  cleaned: (chat: string, at: number, files: boolean) => boolean;
  status: (status: string) => void;
  // Something may be missing, so the history is read again soon. The text stays as a warning until then.
  gap: (warning?: string) => void;
  // With a reason and a login that is still good, ChatMirror waits longer before it connects again.
  stopped: (loggedOut: boolean, reason?: string) => void;
  // WhatsApp only. It never sends these again, so they go to disk at once, even before the account is ready.
  arrive: (identity: string, items: Arrival[]) => void;
  // Wait until everything that arrived is in the archive.
  archived: () => Promise<void>;
  contacts: (chats: Chat[]) => void;
  receive: (message: Message, history?: boolean) => Promise<void>;
  react: (chat: string, id: string, change: ReactionChange) => void;
  deleted: (chat: string | undefined, ids: string[]) => void;
  edit: (chat: string, id: string, text: string, now: number) => void;
  // The provider answered late about a message sent from here. A reason means that it was refused.
  outcome: (id: string, reason?: string) => void;
};
export interface Client {
  start(pair?: Pair): Promise<void>;
  // Resolves only after a complete pass, with a warning if something is gone that no other pass can bring.
  history(since: number): Promise<string | void>;
  resolve(target: string): Promise<Chat>;
  // Throws Refused if nobody will receive it and Uncertain if the provider did not confirm it.
  send(data: Outgoing): Promise<Sent>;
  // Also with the tries so far, or -1 for a file that a person asked for. The fewer, the sooner it goes.
  download(m: Message, tries?: number): Promise<Readable | AsyncIterable<Uint8Array>>;
  // A person wants the files that were given up.
  askAgain?(): void;
  // The emojis that a chat takes as a reaction. Undefined means any emoji.
  reactions?(chat: Chat): Promise<string[] | undefined>;
  // Take the own reaction away, or put this one in its place. Once accepted, it also comes through the hook.
  react?(m: Message, emoji: string | null): Promise<void>;
  close(logout: boolean): Promise<void>;
}
export type Factory = (account: Account, dir: string, hooks: Hooks) => Promise<Client>;
// A chat with disappearing messages receives it, but it stays out of the archive.
export type Sent = Message & { temporary?: boolean };
export class PublicError extends Error {}
// The provider refused the saved login, or there is none. Only a person can continue.
export class LoginRequired extends PublicError {
  reason?: string;
  constructor(reason?: string) {
    super(reason ?? 'Reconnect in the local menu.');
    this.reason = reason;
  }
}
// A problem that may pass by itself, like one of the connection.
export class Temporary extends PublicError {}
export class Refused extends PublicError {}
// A file on its way in that is no longer here. It has to come again from the beginning.
export class Lost extends PublicError {}
// No other try would bring this file. It may also end the wait of the others.
export class Gone extends PublicError {
  others: boolean;
  constructor(message: string, others = false) {
    super(message);
    this.others = others;
  }
}
export class Uncertain extends PublicError {
  sent?: Sent;
  constructor(sent?: Sent) {
    super('Delivery uncertain. Check the chat and operation status before sending anything again.');
    this.sent = sent;
  }
}
// It stopped halfway, so nobody can say that nothing was done.
export class Partly extends PublicError {}
// For what comes after the point of no return.
export async function partly<T>(act: () => T | Promise<T>) {
  try {
    return await act();
  } catch (error) {
    throw new Partly(safeError(error));
  }
}
// Who has a file did not answer. This counts as a try, and there is something to say until the next one.
export class NoAnswer extends Error {
  meanwhile: string;
  constructor(message: string, meanwhile: string) {
    super(message);
    this.meanwhile = meanwhile;
  }
}
// Not a failure. Worth another try after this time, for the whole account or for one file with its reason.
export class Later extends Error {
  ms: number;
  reason?: string;
  constructor(ms: number, reason?: string) {
    super('Try again later.');
    this.ms = ms;
    this.reason = reason;
  }
}
export function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new PublicError(message);
}
export function safeError(
  error: unknown,
  other = 'Operation failed. Check connection, permissions and inputs.',
) {
  if (error instanceof PublicError) return error.message;
  const { code, errcode } = (error ?? {}) as { code?: string; errcode?: number };
  // SQLite has its own number for a full disk.
  if (code === 'ENOSPC' || errcode === 13) return 'Disk full. Free space and resume.';
  return code === 'EACCES' ? 'Access denied. Check directory permissions.' : other;
}
export const GiB = 1024 ** 3;
export function bytes(n: number) {
  let i = 0;
  for (; n >= 1024 && i < 4; i++) n /= 1024;
  return Number(n.toFixed(n < 10 ? 1 : 0)) + ' ' + ['B', 'KB', 'MB', 'GB', 'TB'][i];
}
export const dayMs = 86400000;
export const isoDay = (date: number) => new Date(date).toISOString().slice(0, 10);
export const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
export async function inTime<T>(work: Promise<T>, ms: number) {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Time limit reached')), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
// Spaces, dots, dashes and parentheses are only decoration in a phone number.
export const target = (value: string) => {
  const text = value.trim();
  return /^\+[\d\s().-]+$/.test(text) ? '+' + text.replace(/\D/g, '') : text;
};
export const clean = (value: string) =>
  value.replace(/[\x00-\x1F\x7F-\x9F\u2028-\u202e\u2066-\u2069]/gu, ' ');
export const validId = (s: string) => /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(s);
