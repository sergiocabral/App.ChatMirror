import { z } from 'zod';
import type { Readable } from 'node:stream';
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
  deleted?: number;
  pointer?: string;
};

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
};
export type FileInput = { path: string; name: string; mime: string };
export type Outgoing = { chat: Chat; text: string; attachment?: FileInput; reply?: Message };
export type Hooks = {
  ready: (identity: string) => void;
  anchors: (chat?: string) => Message[];
  get: (chat: string, id: string) => Message | undefined;
  // Email only. Compare the archive with every ID in the inbox and return the complete ones.
  inbox: (ids: Set<string>) => Set<string>;
  // Email only. Whether a local cleanup covers everything in an email, so there is no need to read it.
  cleaned: (chat: string, at: number, files: boolean) => boolean;
  status: (status: string) => void;
  gap: (message: string) => void;
  stopped: (loggedOut: boolean, reason?: string) => void;
  linked?: (one: string, other: string) => void;
  contacts: (chats: Chat[]) => void;
  receive: (message: Message, history?: boolean) => Promise<void>;
  react: (chat: string, id: string, change: ReactionChange, alternateChat?: string) => void;
  deleted: (chat: string | undefined, ids: string[]) => void;
  edit: (chat: string, id: string, text: string, now: number) => void;
};
export interface Client {
  start(pair?: Pair): Promise<void>;
  history(since: number): Promise<void>;
  resolve(target: string): Promise<Chat>;
  send(data: Outgoing): Promise<Message>;
  download(m: Message): Promise<Readable | AsyncIterable<Uint8Array>>;
  close(logout: boolean): Promise<void>;
}
export type Factory = (account: Account, dir: string, hooks: Hooks) => Promise<Client>;
export class PublicError extends Error {}
export function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new PublicError(message);
}
export function safeError(error: unknown) {
  if (error instanceof PublicError) return error.message;
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === 'ENOSPC'
    ? 'Disk full. Free space and resume.'
    : code === 'EACCES'
      ? 'Access denied. Check directory permissions.'
      : 'Operation failed. Check connection, permissions and inputs.';
}
export const GiB = 1024 ** 3;
export const dayMs = 86400000;
export const isoDay = (date: number) => new Date(date).toISOString().slice(0, 10);
export const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
export const clean = (value: string) =>
  value.replace(/[\x00-\x1F\x7F-\x9F\u2028-\u202e\u2066-\u2069]/gu, ' ');
export const validId = (s: string) => /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(s);
